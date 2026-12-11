import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { getApps, initializeApp } from "firebase-admin/app";
import { Timestamp, getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { listCaseAudits, listCases } from "../../discovery.js";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Discovery tests require an isolated Firestore emulator.");
if (getApps().length === 0) initializeApp({ projectId: "care-relay-demo" });
const db = getFirestore();
const prefix = `disc-${randomUUID()}-`;
const id = (suffix: string) => prefix + suffix;
const references: DocumentReference[] = [];
const timestamp = Timestamp.fromDate(new Date("2026-01-15T09:00:00.000Z"));
const actors = {
  coordinator: { uid: id("coordinator") },
  otherCoordinator: { uid: id("other-coordinator") },
  student: { uid: id("student") },
  otherStudent: { uid: id("other-student") },
  officer: { uid: id("officer") },
  otherOfficer: { uid: id("other-officer") },
  supervisor: { uid: id("supervisor") },
  inactive: { uid: id("inactive") },
};

before(async () => {
  const batch = db.batch();
  function set(collection: string, key: string, data: Record<string, unknown>) {
    const ref = db.collection(collection).doc(key);
    references.push(ref);
    batch.create(ref, data);
  }
  set("users", actors.coordinator.uid, { role: "coordinator", active: true });
  set("users", actors.otherCoordinator.uid, { role: "coordinator", active: true });
  set("users", actors.student.uid, { role: "student", active: true });
  set("users", actors.otherStudent.uid, { role: "student", active: true });
  set("users", actors.officer.uid, { role: "officer", departmentId: "counselling", active: true });
  set("users", actors.otherOfficer.uid, { role: "officer", departmentId: "counselling", active: true });
  set("users", actors.supervisor.uid, { role: "supervisor", active: true });
  set("users", actors.inactive.uid, { role: "student", active: false });

  for (const suffix of ["case-a", "case-b"]) {
    set("cases", id(suffix), { studentId: actors.student.uid, coordinatorId: actors.coordinator.uid, title: `Title ${suffix}`, summary: "PRIVATE_CASE_NARRATIVE", status: "open", updatedAt: timestamp, unknownPrivate: "HIDDEN" });
  }
  set("cases", id("case-other"), { studentId: actors.otherStudent.uid, coordinatorId: actors.otherCoordinator.uid, title: "OTHER_PRIVATE_CASE", status: "open", updatedAt: timestamp });
  const common = { state: "pending_response", responseDueAt: timestamp, deliveryDueAt: timestamp, confidentialExtra: "HIDDEN", supportInstructions: "PRIVATE_WORK_INSTRUCTIONS" };
  set("commitments", id("work-a"), { ...common, caseId: id("case-a"), targetDepartmentId: "counselling", currentOwnerId: actors.coordinator.uid, proposedOwnerId: actors.officer.uid });
  // This officer appears in both current and proposed queries: the work is deduplicated.
  set("commitments", id("work-b"), { ...common, caseId: id("case-b"), targetDepartmentId: "counselling", currentOwnerId: actors.officer.uid, proposedOwnerId: actors.officer.uid });
  set("commitments", id("work-other"), { ...common, caseId: id("case-other"), targetDepartmentId: "counselling", currentOwnerId: actors.otherOfficer.uid, proposedOwnerId: actors.otherOfficer.uid });
  set("commitments", id("work-wrong-dept"), { ...common, caseId: id("case-other"), targetDepartmentId: "academic", currentOwnerId: actors.officer.uid, proposedOwnerId: actors.officer.uid });
  set("audits", id("audit-a"), { action: "case_created", caseId: id("case-a"), actorId: actors.coordinator.uid, at: timestamp, details: { permitted: true } });
  set("audits", id("audit-b"), { action: "commitment_created", caseId: id("case-a"), commitmentId: id("work-a"), actorId: actors.coordinator.uid, at: timestamp, details: {} });
  set("audits", id("audit-other"), { action: "case_created", caseId: id("case-other"), actorId: actors.otherCoordinator.uid, at: timestamp, details: { secret: "OTHER_PRIVATE_AUDIT" } });
  await batch.commit();
});

after(async () => {
  const batch = db.batch();
  for (const ref of references) batch.delete(ref);
  await batch.commit();
});

test("case discovery is role-scoped, field-limited and paginated", async () => {
  const first = await listCases(db, actors.coordinator, 1);
  assert.equal(first.kind, "cases");
  assert.equal((first.items as Array<{ id: string }>)[0].id, id("case-a"));
  assert.equal(first.nextCursor, id("case-a"));
  const second = await listCases(db, actors.coordinator, 1, first.nextCursor);
  assert.equal((second.items as Array<{ id: string }>)[0].id, id("case-b"));
  assert.equal(second.nextCursor, null);
  assert.doesNotMatch(JSON.stringify([first, second]), /PRIVATE_CASE_NARRATIVE|OTHER_PRIVATE_CASE|unknownPrivate/);

  const student = await listCases(db, actors.student);
  assert.deepEqual((student.items as Array<Record<string, unknown>>).map((item) => Object.keys(item).sort()), [["id", "status"], ["id", "status"]]);
  assert.doesNotMatch(JSON.stringify(student), /Title|coordinator|PRIVATE_|other/);
  const supervisor = await listCases(db, actors.supervisor);
  assert.equal((supervisor.items as unknown[]).length, 3);
  await assert.rejects(() => listCases(db, actors.inactive), /inactive/);
  await assert.rejects(() => listCases(db, actors.student, 51), /limit/);
  await assert.rejects(() => listCases(db, actors.student, 1, "a/b"), /cursor/);
});

test("officer work discovery enforces assignment and department, with no sensitive fields", async () => {
  const first = await listCases(db, actors.officer, 1);
  assert.equal(first.kind, "assigned_commitments");
  assert.equal((first.items as Array<{ commitmentId: string }>)[0].commitmentId, id("work-a"));
  const second = await listCases(db, actors.officer, 1, first.nextCursor);
  assert.equal((second.items as Array<{ commitmentId: string }>)[0].commitmentId, id("work-b"));
  assert.equal(second.nextCursor, null);
  assert.doesNotMatch(JSON.stringify([first, second]), /PRIVATE_|work-other|work-wrong-dept|unknownPrivate|supportInstructions/);
  const otherOfficer = await listCases(db, actors.otherOfficer);
  assert.deepEqual((otherOfficer.items as Array<{ commitmentId: string }>).map((item) => item.commitmentId), [id("work-other")]);
});

test("only the named coordinator and supervisors can read a bounded case audit", async () => {
  const first = await listCaseAudits(db, actors.coordinator, id("case-a"), 1);
  assert.equal((first.items as Array<{ id: string }>)[0].id, id("audit-a"));
  const second = await listCaseAudits(db, actors.coordinator, id("case-a"), 1, first.nextCursor);
  assert.equal((second.items as Array<{ id: string }>)[0].id, id("audit-b"));
  assert.equal(second.nextCursor, null);
  assert.doesNotMatch(JSON.stringify([first, second]), /OTHER_PRIVATE_AUDIT/);
  const supervisor = await listCaseAudits(db, actors.supervisor, id("case-a"));
  assert.equal((supervisor.items as unknown[]).length, 2);
  for (const actor of [actors.student, actors.officer, actors.otherCoordinator]) {
    await assert.rejects(() => listCaseAudits(db, actor, id("case-a")), /not allowed/);
  }
  await assert.rejects(() => listCaseAudits(db, actors.coordinator, id("missing")), /not found/);
});
