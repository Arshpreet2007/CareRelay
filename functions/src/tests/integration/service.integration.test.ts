import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { getApps, initializeApp } from "firebase-admin/app";
import { Timestamp, getFirestore } from "firebase-admin/firestore";
import { CareRelayService } from "../../service.js";
import { setPolicy } from "../../policy.js";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("Integration tests must run through firebase emulators:exec.");
}
if (getApps().length === 0) initializeApp({ projectId: "care-relay-demo" });
const db = getFirestore();
const service = new CareRelayService(db);
const actors = {
  coordinator: { uid: "coordinator" },
  officerOne: { uid: "officer-1" },
  officerTwo: { uid: "officer-2" },
  academicOfficer: { uid: "officer-academic" },
  student: { uid: "student" },
  supervisor: { uid: "supervisor" },
};
const baseTime = "2026-01-15T09:00:00.000Z";

async function clear(collection: string): Promise<void> {
  const snapshots = await db.collection(collection).get();
  const batch = db.batch();
  snapshots.docs.forEach((snap) => batch.delete(snap.ref));
  if (!snapshots.empty) await batch.commit();
}

async function seedProfiles(): Promise<void> {
  const users: Array<[string, Record<string, unknown>]> = [
    ["coordinator", { role: "coordinator", displayName: "Coord", active: true }],
    ["officer-1", { role: "officer", departmentId: "counselling", displayName: "Officer 1", active: true }],
    ["officer-2", { role: "officer", departmentId: "counselling", displayName: "Officer 2", active: true }],
    ["officer-academic", { role: "officer", departmentId: "academic", displayName: "Academic", active: true }],
    ["student", { role: "student", displayName: "Student", active: true }],
    ["supervisor", { role: "supervisor", displayName: "Supervisor", active: true }],
  ];
  const batch = db.batch();
  users.forEach(([id, data]) => batch.set(db.collection("users").doc(id), data));
  batch.set(db.doc("system/clock"), { controlledNow: Timestamp.fromDate(new Date(baseTime)) });
  await batch.commit();
}

function input(proposedOwnerId = "officer-1") {
  return {
    studentId: "student",
    title: "Synthetic support case",
    summary: "Synthetic private summary",
    commitments: [{
      proposedOwnerId,
      targetDepartmentId: "counselling",
      supportInstructions: "Arrange counselling support.",
      responseDueAt: "2026-01-16T09:00:00.000Z",
      deliveryDueAt: "2026-01-20T09:00:00.000Z",
    }],
  };
}

beforeEach(async () => {
  for (const collection of ["users", "cases", "commitments", "publicCases", "audits", "notifications", "system", "idempotency", "systemAudits"]) await clear(collection);
  await seedProfiles();
});

afterEach(async () => {
  for (const collection of ["users", "cases", "commitments", "publicCases", "audits", "notifications", "system", "idempotency", "systemAudits"]) await clear(collection);
});

test("concurrent case creation retries use one idempotency record and conflicting payloads fail", async () => {
  const [first, retried] = await Promise.all([
    service.createCase(actors.coordinator, input(), "safe-retry-key"),
    service.createCase(actors.coordinator, input(), "safe-retry-key"),
  ]);
  assert.deepEqual(first, retried);
  assert.equal((await db.collection("cases").get()).size, 1);
  assert.equal((await db.collection("commitments").get()).size, 1);
  assert.equal((await db.collection("notifications").get()).size, 1);
  assert.equal((await db.collection("audits").get()).size, 2);
  await assert.rejects(() => service.createCase(actors.coordinator, { ...input(), title: "Different case" }, "safe-retry-key"), /different request/);
});

test("case creation rejects oversized requests before writing any records", async () => {
  const body = input();
  body.commitments = Array.from({ length: 51 }, () => ({ ...body.commitments[0] }));
  await assert.rejects(() => service.createCase(actors.coordinator, body, "oversized"), /at most 50/);
  assert.equal((await db.collection("cases").get()).size, 0);
});

test("coordinator adds a case commitment with retry-safe ownership and audit", async () => {
  const { caseId } = await service.createCase(actors.coordinator, input());
  const extra = {
    proposedOwnerId: "officer-2",
    targetDepartmentId: "counselling",
    supportInstructions: "Arrange a synthetic follow-up.",
    studentLabel: "Follow-up appointment",
    responseDueAt: "2026-01-17T09:00:00.000Z",
    deliveryDueAt: "2026-01-21T09:00:00.000Z",
  };
  const [first, retry] = await Promise.all([
    service.addCommitment(actors.coordinator, caseId, extra, "add-followup"),
    service.addCommitment(actors.coordinator, caseId, extra, "add-followup"),
  ]);
  assert.deepEqual(first, retry);
  assert.equal((await db.collection("commitments").where("caseId", "==", caseId).get()).size, 2);
  const added = (await db.collection("commitments").doc(first.commitmentIds[0]).get()).data()!;
  assert.equal(added.currentOwnerId, actors.coordinator.uid);
  assert.equal(added.proposedOwnerId, "officer-2");
  assert.equal((await db.collection("cases").doc(caseId).get()).data()!.status, "open");
  await assert.rejects(() => service.addCommitment(actors.supervisor, caseId, extra, "unauthorised-add"), /Requires one of: coordinator/);
  await assert.rejects(() => service.addCommitment(actors.coordinator, caseId, { ...extra, studentLabel: "Changed" }, "add-followup"), /different request/);
});

test("acceptance atomically transfers ownership and rejects stale competing action", async () => {
  const { commitmentIds } = await service.createCase(actors.coordinator, input());
  const [commitmentId] = commitmentIds;
  const attempts = await Promise.allSettled([
    service.acceptCommitment(actors.officerOne, commitmentId),
    service.rejectCommitment(actors.officerOne, commitmentId, "Capacity full"),
  ]);
  assert.equal(attempts.filter((entry) => entry.status === "fulfilled").length, 1);
  const snap = await db.collection("commitments").doc(commitmentId).get();
  const data = snap.data()!;
  // Whichever state won, the record is never unowned; acceptance is the sole normal transfer.
  assert.ok(data.currentOwnerId);
  assert.ok(["accepted", "rejected"].includes(data.state));
  if (data.state === "accepted") assert.equal(data.currentOwnerId, "officer-1");
  if (data.state === "rejected") assert.equal(data.currentOwnerId, "coordinator");
});

test("rejection retains coordinator ownership and deterministically assigns the unused backup", async () => {
  const { commitmentIds } = await service.createCase(actors.coordinator, input());
  const commitmentId = commitmentIds[0];
  await service.rejectCommitment(actors.officerOne, commitmentId, "No availability");
  const first = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(first.currentOwnerId, "coordinator");
  assert.equal(first.state, "rejected");
  const actions = await service.processRecovery(actors.supervisor);
  assert.deepEqual(actions, [{ commitmentId, action: "backup_assigned" }]);
  const recovered = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(recovered.currentOwnerId, "coordinator");
  assert.equal(recovered.proposedOwnerId, "officer-2");
  assert.equal(recovered.recoveryAttempts, 1);
});

test("a missing backup ends recovery at an authorised-human-decision state", async () => {
  await db.collection("users").doc("officer-2").update({ active: false });
  const { commitmentIds } = await service.createCase(actors.coordinator, input());
  const commitmentId = commitmentIds[0];
  await service.rejectCommitment(actors.officerOne, commitmentId, "Unavailable");
  const actions = await service.processRecovery(actors.supervisor);
  assert.deepEqual(actions, [{ commitmentId, action: "human_decision_required" }]);
  const recovered = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(recovered.state, "requires_human_decision");
  assert.equal(recovered.currentOwnerId, "coordinator");
  assert.deepEqual(await service.processRecovery(actors.supervisor), []);
  const alerts = await db.collection("notifications").where("recipientId", "==", "supervisor").get();
  assert.equal(alerts.docs.filter((doc) => doc.data().type === "human_decision_required").length, 1);
  await db.collection("users").doc("officer-2").update({ active: true });
  await assert.rejects(() => service.makeAuthorisedDecision(actors.supervisor, { commitmentId, decision: "close_unconfirmed", note: "No proof of delivery" }), /Undelivered support cannot be closed/);
  await service.makeAuthorisedDecision(actors.supervisor, { commitmentId, decision: "reassign", newOwnerId: "officer-2", note: "Authorised override after recovery stopped" });
  const authorised = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(authorised.state, "pending_response");
  assert.equal(authorised.currentOwnerId, "coordinator");
  assert.equal(authorised.proposedOwnerId, "officer-2");
  await service.acceptCommitment(actors.officerTwo, commitmentId);
  assert.equal((await db.collection("commitments").doc(commitmentId).get()).data()!.currentOwnerId, "officer-2");
});

test("an active but unavailable backup is not automatically assigned", async () => {
  await db.collection("users").doc("officer-2").update({ available: false });
  const { commitmentIds: [commitmentId] } = await service.createCase(actors.coordinator, input());
  await service.rejectCommitment(actors.officerOne, commitmentId, "Unavailable");
  assert.deepEqual(await service.processRecovery(actors.supervisor), [{ commitmentId, action: "human_decision_required" }]);
  const record = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(record.currentOwnerId, "coordinator");
  assert.equal(record.proposedOwnerId, "officer-1");
  await assert.rejects(() => service.makeAuthorisedDecision(actors.supervisor, { commitmentId, decision: "reassign", newOwnerId: "officer-2", note: "Assign unavailable officer" }), /available officer/);
});

test("student partial verification reopens through the named coordinator", async () => {
  const { commitmentIds } = await service.createCase(actors.coordinator, input());
  const commitmentId = commitmentIds[0];
  await service.acceptCommitment(actors.officerOne, commitmentId);
  await service.deliverSupport(actors.officerOne, commitmentId, "Appointment completed");
  await service.verifySupport(actors.student, commitmentId, "partial");
  assert.equal((await db.collection("commitments").doc(commitmentId).get()).data()!.state, "partial");
  await assert.rejects(() => service.reopenCommitment(actors.academicOfficer, commitmentId, "Unauthorised"), /Requires one of: coordinator/);
  await service.reopenCommitment(actors.coordinator, commitmentId, "Student needs follow-up");
  const reopened = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(reopened.state, "reopened");
  assert.equal(reopened.currentOwnerId, "coordinator");
});

test("unconfirmed closure is blocked until the verification grace period ends", async () => {
  const { commitmentIds } = await service.createCase(actors.coordinator, input());
  const commitmentId = commitmentIds[0];
  await service.acceptCommitment(actors.officerOne, commitmentId);
  await service.deliverSupport(actors.officerOne, commitmentId, "Support delivered; awaiting student response");
  await assert.rejects(() => service.closeUnconfirmed(actors.coordinator, commitmentId), /grace period/);
  await db.doc("system/clock").set({ controlledNow: Timestamp.fromDate(new Date("2026-01-23T09:00:01.000Z")) });
  await service.closeUnconfirmed(actors.coordinator, commitmentId);
  assert.equal((await db.collection("commitments").doc(commitmentId).get()).data()!.state, "closed_unconfirmed");
});

test("configured policy controls new commitment cap, verification grace and reopen deadline", async () => {
  await setPolicy(db, actors.supervisor, { responseWindowHours: 3, verificationGraceDays: 2, maxRecoveryAttempts: 1 });
  const { commitmentIds: [commitmentId] } = await service.createCase(actors.coordinator, input());
  let record = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(record.maxRecoveryAttempts, 1);
  await service.acceptCommitment(actors.officerOne, commitmentId);
  await service.deliverSupport(actors.officerOne, commitmentId, "Support provided");
  record = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(record.verificationDueAt.toMillis(), Date.parse(baseTime) + 2 * 24 * 60 * 60 * 1000);
  await service.verifySupport(actors.student, commitmentId, "partial");
  await service.reopenCommitment(actors.coordinator, commitmentId, "Follow-up");
  record = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(record.responseDueAt.toMillis(), Date.parse(baseTime) + 3 * 60 * 60 * 1000);
});

test("multi-commitment case remains open until every support commitment is resolved", async () => {
  const caseInput = input();
  caseInput.commitments.push({ ...caseInput.commitments[0], proposedOwnerId: "officer-academic", targetDepartmentId: "academic" });
  const { caseId, commitmentIds: [first, second] } = await service.createCase(actors.coordinator, caseInput);
  await service.acceptCommitment(actors.officerOne, first);
  await service.deliverSupport(actors.officerOne, first, "First support delivered");
  assert.equal((await db.collection("cases").doc(caseId).get()).data()!.status, "open");
  await db.doc("system/clock").set({ controlledNow: Timestamp.fromDate(new Date("2026-01-23T09:00:01.000Z")) });
  await service.closeUnconfirmed(actors.coordinator, first);
  assert.equal((await db.collection("cases").doc(caseId).get()).data()!.status, "open");
  assert.equal((await db.collection("publicCases").doc(caseId).get()).data()!.stage, "support_in_progress");
  await service.acceptCommitment(actors.academicOfficer, second);
  await service.deliverSupport(actors.academicOfficer, second, "Second support delivered");
  assert.equal((await db.collection("cases").doc(caseId).get()).data()!.status, "awaiting_verification");
  await service.verifySupport(actors.student, second, "verified");
  assert.equal((await db.collection("cases").doc(caseId).get()).data()!.status, "closed_unconfirmed");
  assert.equal((await db.collection("publicCases").doc(caseId).get()).data()!.stage, "closed_unconfirmed");
});

test("overdue delivery recovery retains existing ownership until backup accepts and gives usable deadlines", async () => {
  const { commitmentIds: [commitmentId] } = await service.createCase(actors.coordinator, input());
  await service.acceptCommitment(actors.officerOne, commitmentId);
  const afterDeliveryDeadline = Timestamp.fromDate(new Date("2026-01-21T09:00:00.000Z"));
  await db.doc("system/clock").set({ controlledNow: afterDeliveryDeadline });
  assert.deepEqual(await service.processRecovery(actors.supervisor), [{ commitmentId, action: "backup_assigned" }]);
  let commitment = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(commitment.currentOwnerId, "officer-1");
  assert.equal(commitment.proposedOwnerId, "officer-2");
  assert.ok(commitment.deliveryDueAt.toMillis() > commitment.responseDueAt.toMillis());
  await service.acceptCommitment(actors.officerTwo, commitmentId);
  assert.deepEqual(await service.processRecovery(actors.supervisor), []);
  commitment = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(commitment.currentOwnerId, "officer-2");
});

test("recovery cap requires human review even when an unused backup exists", async () => {
  const { commitmentIds: [commitmentId] } = await service.createCase(actors.coordinator, input());
  await service.rejectCommitment(actors.officerOne, commitmentId, "Unavailable");
  await db.collection("commitments").doc(commitmentId).update({ recoveryAttempts: 2 });
  assert.deepEqual(await service.processRecovery(actors.supervisor), [{ commitmentId, action: "human_decision_required" }]);
  const commitment = (await db.collection("commitments").doc(commitmentId).get()).data()!;
  assert.equal(commitment.state, "requires_human_decision");
  assert.equal(commitment.currentOwnerId, "coordinator");
  assert.equal(commitment.proposedOwnerId, "officer-1");
});

test("role and department checks prevent unauthorised access", async () => {
  const { caseId, commitmentIds } = await service.createCase(actors.coordinator, input());
  await assert.rejects(() => service.acceptCommitment(actors.academicOfficer, commitmentIds[0]), /assigned department/);
  await assert.rejects(() => service.getCase(actors.academicOfficer, caseId), /not allowed/);
  await assert.rejects(() => service.createCase(actors.student, input()), /Requires one of: coordinator/);
});

test("case views restrict students and assigned officers to explicitly permitted fields and commitments", async () => {
  const caseInput = input();
  caseInput.commitments.push({
    proposedOwnerId: "officer-academic",
    targetDepartmentId: "academic",
    supportInstructions: "Arrange academic support.",
    responseDueAt: "2026-01-16T09:00:00.000Z",
    deliveryDueAt: "2026-01-20T09:00:00.000Z",
  });
  const { caseId, commitmentIds: [counsellingId, academicId] } = await service.createCase(actors.coordinator, caseInput);
  // Unknown future fields and sensitive notes must not leak through a spread of Firestore data.
  await db.collection("cases").doc(caseId).update({ confidentialExtra: "PRIVATE_CASE_EXTRA" });
  await db.collection("commitments").doc(counsellingId).update({
    negotiationNote: "PRIVATE_COUNSELLING_NOTE", deliveryProof: "PRIVATE_COUNSELLING_PROOF", confidentialExtra: "PRIVATE_COUNSELLING_EXTRA",
  });
  await db.collection("commitments").doc(academicId).update({
    negotiationNote: "PRIVATE_ACADEMIC_NOTE", deliveryProof: "PRIVATE_ACADEMIC_PROOF", confidentialExtra: "PRIVATE_ACADEMIC_EXTRA",
  });

  const counsellingView = await service.getCase(actors.officerOne, caseId);
  assert.deepEqual(Object.keys(counsellingView.case).sort(), ["id", "status", "studentId"]);
  assert.deepEqual(counsellingView.commitments.map((item) => item.id), [counsellingId]);
  assert.ok("supportInstructions" in counsellingView.commitments[0]);
  assert.equal(counsellingView.commitments[0].supportInstructions, "Arrange counselling support.");
  const officerAllowedKeys = new Set([
    "id", "caseId", "coordinatorId", "currentOwnerId", "proposedOwnerId", "targetDepartmentId",
    "state", "responseDueAt", "deliveryDueAt", "verificationDueAt", "supportInstructions", "studentLabel",
  ]);
  assert.ok(Object.keys(counsellingView.commitments[0]).every((key) => officerAllowedKeys.has(key)));
  const counsellingText = JSON.stringify(counsellingView);
  assert.doesNotMatch(counsellingText, /Synthetic private summary|Synthetic support case|PRIVATE_|academic|officer-academic/);

  const academicView = await service.getCase(actors.academicOfficer, caseId);
  assert.deepEqual(academicView.commitments.map((item) => item.id), [academicId]);
  assert.doesNotMatch(JSON.stringify(academicView), /PRIVATE_|counselling|officer-1/);

  const studentView = await service.getCase(actors.student, caseId);
  assert.deepEqual(Object.keys(studentView.case).sort(), ["coordinatorName", "id", "status"]);
  assert.deepEqual(new Set(studentView.commitments.map((item) => item.id)), new Set([counsellingId, academicId]));
  for (const commitment of studentView.commitments) assert.deepEqual(Object.keys(commitment).sort(), ["id", "nextUpdateAt", "state", "studentLabel"]);
  assert.doesNotMatch(JSON.stringify(studentView), /Synthetic private summary|Synthetic support case|PRIVATE_|counselling|academic|officer-/);

  await assert.rejects(() => service.getCase(actors.officerTwo, caseId), /not allowed/);
  await db.collection("users").doc("other-student").set({ role: "student", displayName: "Other Student", active: true });
  await assert.rejects(() => service.getCase({ uid: "other-student" }, caseId), /not allowed/);
  await db.collection("users").doc("other-coordinator").set({ role: "coordinator", displayName: "Other Coord", active: true });
  await assert.rejects(() => service.getCase({ uid: "other-coordinator" }, caseId), /not allowed/);

  const coordinatorView = await service.getCase(actors.coordinator, caseId);
  assert.ok("summary" in coordinatorView.case);
  assert.equal(coordinatorView.case.summary, "Synthetic private summary");
  assert.equal(coordinatorView.commitments.length, 2);
  const supervisorView = await service.getCase(actors.supervisor, caseId);
  assert.ok("summary" in supervisorView.case);
  assert.equal(supervisorView.case.summary, "Synthetic private summary");
  assert.equal(supervisorView.commitments.length, 2);
});

test("recovery handover revokes the former officer's case access and gives the proposed backup access", async () => {
  const { caseId, commitmentIds: [commitmentId] } = await service.createCase(actors.coordinator, input());
  await assert.rejects(() => service.getCase(actors.officerTwo, caseId), /not allowed/);
  await service.rejectCommitment(actors.officerOne, commitmentId, "No capacity");
  await service.processRecovery(actors.supervisor);
  await assert.rejects(() => service.getCase(actors.officerOne, caseId), /not allowed/);
  const backupView = await service.getCase(actors.officerTwo, caseId);
  assert.deepEqual(backupView.commitments.map((item) => item.id), [commitmentId]);
});
