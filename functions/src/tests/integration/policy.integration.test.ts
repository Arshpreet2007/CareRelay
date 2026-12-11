import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { DEFAULT_POLICY, getPolicy, setPolicy } from "../../policy.js";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Policy tests require an isolated Firestore emulator.");
const app = initializeApp({ projectId: "care-relay-policy-tests" }, "policy-tests");
const db = getFirestore(app);
const prefix = `policy-test-${randomUUID()}-`;
const supervisor = { uid: `${prefix}supervisor` };
const student = { uid: `${prefix}student` };
const inactive = { uid: `${prefix}inactive` };

before(async () => {
  const batch = db.batch();
  batch.create(db.collection("users").doc(supervisor.uid), { role: "supervisor", active: true });
  batch.create(db.collection("users").doc(student.uid), { role: "student", active: true });
  batch.create(db.collection("users").doc(inactive.uid), { role: "supervisor", active: false });
  await batch.commit();
});

after(async () => {
  const batch = db.batch();
  for (const actor of [supervisor, student, inactive]) batch.delete(db.collection("users").doc(actor.uid));
  batch.delete(db.doc("system/policy"));
  const records = await db.collection("systemAudits").where("actorId", "==", supervisor.uid).get();
  records.docs.forEach((doc) => batch.delete(doc.ref));
  await batch.commit();
  await deleteApp(app);
});

test("missing policy uses safe defaults", async () => {
  assert.deepEqual(await getPolicy(db), DEFAULT_POLICY);
});

test("only an active supervisor may change policy; retries do not duplicate audit records", async () => {
  const policy = { responseWindowHours: 12, verificationGraceDays: 3, maxRecoveryAttempts: 1 };
  await assert.rejects(() => setPolicy(db, student, policy), /active supervisor/);
  await assert.rejects(() => setPolicy(db, inactive, policy), /active supervisor/);
  await Promise.all([setPolicy(db, supervisor, policy), setPolicy(db, supervisor, policy)]);
  assert.deepEqual(await getPolicy(db), policy);
  const audits = await db.collection("systemAudits").where("actorId", "==", supervisor.uid).get();
  assert.equal(audits.size, 1);
  assert.deepEqual(audits.docs[0].data().previous, DEFAULT_POLICY);
  assert.deepEqual(audits.docs[0].data().next, policy);
});

test("invalid submitted and stored policy fails closed", async () => {
  await assert.rejects(() => setPolicy(db, supervisor, { responseWindowHours: 0, verificationGraceDays: 7, maxRecoveryAttempts: 2 }), /responseWindowHours/);
  await assert.rejects(() => setPolicy(db, supervisor, { responseWindowHours: 24, verificationGraceDays: 91, maxRecoveryAttempts: 2 }), /verificationGraceDays/);
  await assert.rejects(() => setPolicy(db, supervisor, { responseWindowHours: 24, verificationGraceDays: 7, maxRecoveryAttempts: 6 }), /maxRecoveryAttempts/);
  await db.doc("system/policy").set({ responseWindowHours: "bad", verificationGraceDays: 7, maxRecoveryAttempts: 2 });
  await assert.rejects(() => getPolicy(db), /responseWindowHours/);
  await assert.rejects(() => setPolicy(db, supervisor, DEFAULT_POLICY), /responseWindowHours/);
});
