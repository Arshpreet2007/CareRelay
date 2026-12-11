import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { CareRelayService } from "../../service.js";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Negotiation tests require an isolated Firestore emulator.");

// Dedicated project namespace avoids touching the seeded demo or the other test suite.
const app = initializeApp({ projectId: "care-relay-negotiation-tests" }, "negotiation-tests");
const db = getFirestore(app);
const service = new CareRelayService(db);
const coordinator = { uid: "neg-coordinator" };
const officer = { uid: "neg-officer" };
const student = { uid: "neg-student" };
const otherCoordinator = { uid: "neg-other-coordinator" };
const day = 24 * 60 * 60 * 1000;
const dateAfter = (days: number) => new Date(Date.now() + days * day).toISOString();

before(async () => {
  const batch = db.batch();
  batch.set(db.collection("users").doc(coordinator.uid), { role: "coordinator", displayName: "Coordinator", active: true });
  batch.set(db.collection("users").doc(otherCoordinator.uid), { role: "coordinator", displayName: "Other coordinator", active: true });
  batch.set(db.collection("users").doc(officer.uid), { role: "officer", departmentId: "counselling", displayName: "Officer", active: true });
  batch.set(db.collection("users").doc(student.uid), { role: "student", displayName: "Student", active: true });
  await batch.commit();
});

after(async () => { await deleteApp(app); });

async function createCommitment(): Promise<string> {
  const created = await service.createCase(coordinator, {
    studentId: student.uid,
    title: "Synthetic negotiation case",
    summary: "Synthetic test information",
    commitments: [{
      proposedOwnerId: officer.uid,
      targetDepartmentId: "counselling",
      supportInstructions: "Arrange a synthetic demo appointment.",
      responseDueAt: dateAfter(2),
      deliveryDueAt: dateAfter(3),
    }],
  });
  return created.commitmentIds[0];
}

test("coordinator approves negotiated deadlines before officer acceptance transfers ownership", async () => {
  const id = await createCommitment();
  const proposedResponse = dateAfter(4);
  const proposedDelivery = dateAfter(6);
  await service.negotiateCommitment(officer, id, "Need more time", proposedResponse, proposedDelivery);
  await assert.rejects(() => service.acceptCommitment(officer, id), /negotiation must first be resolved/);
  await assert.rejects(() => service.resolveNegotiation(otherCoordinator, id, "approve", "Agreed"), /named coordinator/);

  await service.resolveNegotiation(coordinator, id, "approve", "Agreed");
  let record = (await db.collection("commitments").doc(id).get()).data()!;
  assert.equal(record.currentOwnerId, coordinator.uid);
  assert.equal(record.state, "pending_response");
  assert.equal(record.responseDueAt.toDate().toISOString(), proposedResponse);
  assert.equal(record.deliveryDueAt.toDate().toISOString(), proposedDelivery);
  await assert.rejects(() => service.resolveNegotiation(coordinator, id, "approve", "Repeated request"), /no pending negotiation/);
  await service.acceptCommitment(officer, id);
  record = (await db.collection("commitments").doc(id).get()).data()!;
  assert.equal(record.currentOwnerId, officer.uid);
  assert.equal(record.state, "accepted");
});

test("rejected negotiation retains ownership and permits a fresh proposal", async () => {
  const id = await createCommitment();
  await service.negotiateCommitment(officer, id, "First proposal", dateAfter(4), dateAfter(6));
  await service.resolveNegotiation(coordinator, id, "reject", "Please propose another date");
  let record = (await db.collection("commitments").doc(id).get()).data()!;
  assert.equal(record.currentOwnerId, coordinator.uid);
  assert.equal(record.state, "pending_response");
  assert.equal(record.proposedResponseDueAt, undefined);
  assert.ok(record.deliveryDueAt.toMillis() > record.responseDueAt.toMillis());
  await service.negotiateCommitment(officer, id, "Second proposal", dateAfter(5), dateAfter(7));
  await service.resolveNegotiation(coordinator, id, "approve", "Accepted");
  await service.acceptCommitment(officer, id);
  record = (await db.collection("commitments").doc(id).get()).data()!;
  assert.equal(record.currentOwnerId, officer.uid);
});

test("concurrent coordinator decisions serialize without transferring ownership twice", async () => {
  const id = await createCommitment();
  await service.negotiateCommitment(officer, id, "Proposed terms", dateAfter(4), dateAfter(6));
  const outcomes = await Promise.allSettled([
    service.resolveNegotiation(coordinator, id, "approve", "Approved"),
    service.resolveNegotiation(coordinator, id, "reject", "Declined"),
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
  const record = (await db.collection("commitments").doc(id).get()).data()!;
  assert.equal(record.currentOwnerId, coordinator.uid);
  assert.equal(record.state, "pending_response");
  const audits = await db.collection("audits").where("commitmentId", "==", id).get();
  assert.equal(audits.docs.filter((doc) => ["negotiation_approved", "negotiation_rejected"].includes(doc.data().action)).length, 1);
});

test("reopening partial support moves an expired delivery deadline beyond the response window", async () => {
  const id = await createCommitment();
  await service.acceptCommitment(officer, id);
  await service.deliverSupport(officer, id, "Synthetic delivered support");
  await service.verifySupport(student, id, "partial");
  await db.collection("commitments").doc(id).update({
    responseDueAt: Timestamp.fromMillis(Date.now() - 2 * day),
    deliveryDueAt: Timestamp.fromMillis(Date.now() - day),
  });
  await service.reopenCommitment(coordinator, id, "Student needs follow-up");
  const record = (await db.collection("commitments").doc(id).get()).data()!;
  assert.equal(record.currentOwnerId, coordinator.uid);
  assert.ok(record.responseDueAt.toMillis() > Date.now());
  assert.ok(record.deliveryDueAt.toMillis() > record.responseDueAt.toMillis());
  await service.acceptCommitment(officer, id);
});

test("an overdue negotiation alerts once without reassigning or losing the officer's proposal", async () => {
  const id = await createCommitment();
  const proposedResponse = dateAfter(4);
  const proposedDelivery = dateAfter(6);
  await service.negotiateCommitment(officer, id, "Review my proposal", proposedResponse, proposedDelivery);
  await db.doc("system/clock").set({ controlledNow: Timestamp.fromMillis(Date.now() + 2.5 * day) });
  const first = await service.processRecoverySystem();
  assert.deepEqual(first.filter((item) => item.commitmentId === id), [{ commitmentId: id, action: "negotiation_review_required" }]);
  const record = (await db.collection("commitments").doc(id).get()).data()!;
  assert.equal(record.state, "negotiating");
  assert.equal(record.currentOwnerId, coordinator.uid);
  assert.equal(record.proposedOwnerId, officer.uid);
  assert.equal(record.proposedResponseDueAt.toDate().toISOString(), proposedResponse);
  assert.equal(record.proposedDeliveryDueAt.toDate().toISOString(), proposedDelivery);
  const second = await service.processRecoverySystem();
  assert.equal(second.filter((item) => item.commitmentId === id).length, 0);
  const audits = await db.collection("audits").where("commitmentId", "==", id).get();
  assert.equal(audits.docs.filter((doc) => doc.data().action === "negotiation_review_overdue").length, 1);
  await service.resolveNegotiation(coordinator, id, "approve", "Approved after review");
  await service.acceptCommitment(officer, id);
});
