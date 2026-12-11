import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { listDirectory, setMyAvailability } from "../../directory.js";
import { listSystemAudits } from "../../discovery.js";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Directory tests require an isolated Firestore emulator.");
const app = initializeApp({ projectId: "care-relay-directory-tests" }, "directory-tests");
const db = getFirestore(app);
const prefix = randomUUID();
const coordinator = { uid: `${prefix}-coord` };
const student = { uid: `${prefix}-student` };
const officer = { uid: `${prefix}-officer` };
const supervisor = { uid: `${prefix}-supervisor` };

before(async () => {
  const batch = db.batch();
  batch.create(db.collection("users").doc(coordinator.uid), { role: "coordinator", displayName: "Coordinator", active: true });
  batch.create(db.collection("users").doc(student.uid), { role: "student", displayName: "Student", active: true, secret: "PRIVATE" });
  batch.create(db.collection("users").doc(officer.uid), { role: "officer", departmentId: "counselling", displayName: "Officer", active: true, secret: "PRIVATE" });
  batch.create(db.collection("users").doc(supervisor.uid), { role: "supervisor", displayName: "Supervisor", active: true });
  await batch.commit();
});

after(async () => { await deleteApp(app); });

test("only authorized staff can discover minimal directory entries", async () => {
  const students = await listDirectory(db, coordinator, "student");
  assert.deepEqual(students.items, [{ id: student.uid, displayName: "Student" }]);
  const officers = await listDirectory(db, supervisor, "officer", "counselling");
  assert.deepEqual(officers.items, [{ id: officer.uid, displayName: "Officer", departmentId: "counselling", available: true }]);
  await assert.rejects(() => listDirectory(db, student, "student"), /Requires one of/);
  await assert.rejects(() => listDirectory(db, coordinator, "student", "counselling"), /only valid for officers/);
  await assert.rejects(() => listDirectory(db, coordinator, "officer", undefined, 51), /limit/);
});

test("availability is self-service, retry-safe and audited privately", async () => {
  await assert.rejects(() => setMyAvailability(db, student, false), /active officer/);
  await assert.rejects(() => setMyAvailability(db, officer, "false"), /boolean/);
  await Promise.all([setMyAvailability(db, officer, false), setMyAvailability(db, officer, false)]);
  const profile = (await db.collection("users").doc(officer.uid).get()).data()!;
  assert.equal(profile.available, false);
  const audits = await listSystemAudits(db, supervisor);
  assert.equal((audits.items as unknown[]).length, 1);
  await assert.rejects(() => listSystemAudits(db, coordinator), /Requires one of/);
  const listed = await listDirectory(db, coordinator, "officer");
  assert.equal((listed.items as Array<{ available: boolean }>)[0].available, false);
});
