import assert from "node:assert/strict";
import test, { after, before, beforeEach } from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { CareRelayService } from "../../service.js";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Student support tests require an isolated Firestore emulator.");
const app = initializeApp({ projectId: "care-relay-student-tests" }, "student-support-tests");
const db = getFirestore(app);
const service = new CareRelayService(db);
const coordinator = { uid: "student-test-coordinator" };
const otherCoordinator = { uid: "student-test-other-coordinator" };
const officer = { uid: "student-test-officer" };
const academic = { uid: "student-test-academic" };
const student = { uid: "student-test-student" };
const baseTime = new Date("2026-01-15T09:00:00.000Z");
const nextUpdateAt = Timestamp.fromDate(new Date("2026-01-16T09:00:00.000Z"));

before(async () => {
  const batch = db.batch();
  for (const [id, data] of [
    [coordinator.uid, { role: "coordinator", active: true, displayName: "Demo Coordinator" }],
    [otherCoordinator.uid, { role: "coordinator", active: true }],
    [officer.uid, { role: "officer", departmentId: "counselling", active: true }],
    [academic.uid, { role: "officer", departmentId: "academic", active: true }],
    [student.uid, { role: "student", active: true }],
  ] as Array<[string, Record<string, unknown>]>) batch.set(db.collection("users").doc(id), data);
  await batch.commit();
});

beforeEach(async () => {
  await db.doc("system/clock").set({ controlledNow: Timestamp.fromDate(baseTime) });
});

after(async () => { await deleteApp(app); });

async function makeCase(twoCommitments = false) {
  const commitments = [{
    proposedOwnerId: officer.uid,
    targetDepartmentId: "counselling",
    supportInstructions: "PRIVATE counselling instruction",
    studentLabel: "Counselling appointment",
    responseDueAt: "2026-01-16T09:00:00.000Z",
    deliveryDueAt: "2026-01-20T09:00:00.000Z",
  }];
  if (twoCommitments) commitments.push({
    proposedOwnerId: academic.uid,
    targetDepartmentId: "academic",
    supportInstructions: "PRIVATE academic instruction",
    studentLabel: "Academic adjustments",
    responseDueAt: "2026-01-16T09:00:00.000Z",
    deliveryDueAt: "2026-01-20T09:00:00.000Z",
  });
  return service.createCase(coordinator, { studentId: student.uid, title: "PRIVATE case title", summary: "PRIVATE case summary", commitments });
}

test("student views distinguish support without disclosing private case or department notes", async () => {
  const { caseId, commitmentIds: [counsellingId, academicId] } = await makeCase(true);
  const view = await service.getCase(student, caseId);
  assert.equal(view.commitments.length, 2);
  assert.ok("coordinatorName" in view.case);
  assert.equal(view.case.coordinatorName, "Demo Coordinator");
  assert.deepEqual(view.commitments.find((item) => item.id === counsellingId), { id: counsellingId, state: "pending_response", studentLabel: "Counselling appointment", nextUpdateAt });
  assert.deepEqual(view.commitments.find((item) => item.id === academicId), { id: academicId, state: "pending_response", studentLabel: "Academic adjustments", nextUpdateAt });
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE|supportInstructions|targetDepartmentId|currentOwnerId/);
  const officerView = await service.getCase(officer, caseId);
  assert.doesNotMatch(JSON.stringify(officerView), /Academic adjustments|PRIVATE academic instruction/);
});

test("legacy unlabeled records use a neutral fallback until the named coordinator labels them", async () => {
  const { caseId, commitmentIds: [id] } = await makeCase();
  await db.collection("commitments").doc(id).update({ studentLabel: FieldValue.delete() });
  let view = await service.getCase(student, caseId);
  assert.deepEqual(view.commitments, [{ id, state: "pending_response", studentLabel: "Support request", nextUpdateAt }]);
  await assert.rejects(() => service.setStudentLabel(otherCoordinator, id, "Mislabelled"), /named coordinator/);
  await assert.rejects(() => service.setStudentLabel(student, id, "Mislabelled"), /Requires one of/);
  await service.setStudentLabel(coordinator, id, "Counselling appointment");
  view = await service.getCase(student, caseId);
  assert.deepEqual(view.commitments, [{ id, state: "pending_response", studentLabel: "Counselling appointment", nextUpdateAt }]);
  await service.setStudentLabel(coordinator, id, "Counselling appointment");
  const audit = await db.collection("audits").where("commitmentId", "==", id).get();
  assert.equal(audit.docs.filter((snapshot) => snapshot.data().action === "student_label_updated").length, 1);
});

test("verified support can be reopened without silently losing its past proof", async () => {
  const { caseId, commitmentIds: [id] } = await makeCase();
  await service.acceptCommitment(officer, id);
  await service.deliverSupport(officer, id, "PRIVATE prior delivery evidence");
  await service.verifySupport(student, id, "verified");
  assert.equal((await db.collection("cases").doc(caseId).get()).data()!.status, "closed");
  await assert.rejects(() => service.reopenCommitment(otherCoordinator, id, "Follow-up needed"), /named coordinator/);
  await service.reopenCommitment(coordinator, id, "Student reports support needs follow-up");
  const reopened = (await db.collection("commitments").doc(id).get()).data()!;
  assert.equal(reopened.state, "reopened");
  assert.equal(reopened.currentOwnerId, coordinator.uid);
  assert.equal(reopened.deliveryProof, undefined);
  assert.equal(reopened.verifiedAt, undefined);
  assert.equal((await db.collection("cases").doc(caseId).get()).data()!.status, "open");
  assert.equal((await db.collection("publicCases").doc(caseId).get()).data()!.stage, "support_in_progress");
  const audit = await db.collection("audits").where("commitmentId", "==", id).get();
  const event = audit.docs.map((snapshot) => snapshot.data()).find((data) => data.action === "commitment_reopened");
  assert.equal(event?.details.previousState, "verified");
  assert.equal(event?.details.deliveryProof, "PRIVATE prior delivery evidence");
  assert.ok(event?.details.verifiedAt);
  await assert.rejects(() => service.reopenCommitment(coordinator, id, "Repeated"), /may be reopened/);
});

test("closed-unconfirmed support can be reopened with its prior status retained in audit", async () => {
  const { caseId, commitmentIds: [id] } = await makeCase();
  await service.acceptCommitment(officer, id);
  await service.deliverSupport(officer, id, "PRIVATE delivery evidence");
  await db.doc("system/clock").set({ controlledNow: Timestamp.fromDate(new Date("2026-01-23T09:00:00.000Z")) });
  await service.closeUnconfirmed(coordinator, id);
  assert.equal((await db.collection("cases").doc(caseId).get()).data()!.status, "closed_unconfirmed");
  await service.reopenCommitment(coordinator, id, "Student reports an issue");
  assert.equal((await db.collection("commitments").doc(id).get()).data()!.state, "reopened");
  const audit = await db.collection("audits").where("commitmentId", "==", id).get();
  const event = audit.docs.map((snapshot) => snapshot.data()).find((data) => data.action === "commitment_reopened");
  assert.equal(event?.details.previousState, "closed_unconfirmed");
  assert.equal(event?.details.deliveryProof, "PRIVATE delivery evidence");
});

test("still needs help records a distinct outcome and preserves coordinator follow-up", async () => {
  const { commitmentIds: [id] } = await makeCase();
  await service.acceptCommitment(officer, id);
  await service.deliverSupport(officer, id, "Synthetic evidence");
  await service.verifySupport(student, id, "not_received");
  const record = (await db.collection("commitments").doc(id).get()).data()!;
  assert.equal(record.state, "partial");
  assert.equal(record.studentResponse, "not_received");
  const audit = await db.collection("audits").where("commitmentId", "==", id).get();
  assert.ok(audit.docs.some((event) => event.data().action === "support_not_received"));
});
