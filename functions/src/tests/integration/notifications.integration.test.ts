import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { markNotificationRead } from "../../notificationActions.js";
import { CareRelayService } from "../../service.js";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Notification tests require an isolated Firestore emulator.");

const app = initializeApp({ projectId: "care-relay-notification-tests" }, "notification-tests");
const db = getFirestore(app);
const prefix = `notification-test-${randomUUID()}-`;
const owner = { uid: `${prefix}owner` };
const other = { uid: `${prefix}other` };
const inactive = { uid: `${prefix}inactive` };
const notificationId = `${prefix}item`;
const inactiveNotificationId = `${prefix}inactive-item`;
const secondNotificationId = `${prefix}item-second`;

before(async () => {
  const batch = db.batch();
  batch.create(db.collection("users").doc(owner.uid), { role: "student", active: true });
  batch.create(db.collection("users").doc(other.uid), { role: "student", active: true });
  batch.create(db.collection("users").doc(inactive.uid), { role: "student", active: false });
  batch.create(db.collection("notifications").doc(notificationId), {
    recipientId: owner.uid, type: "support_ready_for_verification", caseId: `${prefix}case`, readAt: null, createdAt: Timestamp.fromMillis(1000),
  });
  batch.create(db.collection("notifications").doc(secondNotificationId), {
    recipientId: owner.uid, type: "support_ready_for_verification", caseId: `${prefix}case`, readAt: null, createdAt: Timestamp.fromMillis(2000),
  });
  batch.create(db.collection("notifications").doc(inactiveNotificationId), {
    recipientId: inactive.uid, type: "commitment_proposed", caseId: `${prefix}case`, readAt: null, createdAt: Timestamp.fromMillis(3000),
  });
  await batch.commit();
});

after(async () => {
  const batch = db.batch();
  for (const uid of [owner.uid, other.uid, inactive.uid]) batch.delete(db.collection("users").doc(uid));
  for (const id of [notificationId, secondNotificationId, inactiveNotificationId]) batch.delete(db.collection("notifications").doc(id));
  await batch.commit();
  await deleteApp(app);
});

test("other users and inactive or missing profiles cannot mark a notification read", async () => {
  await assert.rejects(() => markNotificationRead(db, other, notificationId), /not allowed/);
  await assert.rejects(() => markNotificationRead(db, inactive, inactiveNotificationId), /active CareRelay/);
  await assert.rejects(() => markNotificationRead(db, { uid: `${prefix}missing` }, notificationId), /active CareRelay/);
  assert.equal((await db.collection("notifications").doc(notificationId).get()).data()?.readAt, null);
});

test("recipient marks read once; concurrent and later retries preserve the original timestamp", async () => {
  await Promise.all([markNotificationRead(db, owner, notificationId), markNotificationRead(db, owner, notificationId)]);
  const readAt = (await db.collection("notifications").doc(notificationId).get()).data()?.readAt;
  assert.ok(readAt instanceof Timestamp);
  await markNotificationRead(db, owner, notificationId);
  const retried = (await db.collection("notifications").doc(notificationId).get()).data()?.readAt;
  assert.ok(retried instanceof Timestamp && retried.isEqual(readAt));
});

test("invalid or unknown notification IDs are rejected", async () => {
  await assert.rejects(() => markNotificationRead(db, owner, "../other"), /document ID/);
  await assert.rejects(() => markNotificationRead(db, owner, `${prefix}unknown`), /not found/);
});

test("notifications are recipient-scoped and paginated newest first", async () => {
  const service = new CareRelayService(db);
  const first = await service.listNotifications(owner, 1);
  assert.equal(first.notifications[0].id, secondNotificationId);
  assert.equal(first.nextCursor, secondNotificationId);
  const second = await service.listNotifications(owner, 1, first.nextCursor);
  assert.equal(second.notifications[0].id, notificationId);
  assert.equal(second.nextCursor, null);
  await assert.rejects(() => service.listNotifications(owner, 1, inactiveNotificationId), /one of your notifications/);
  await assert.rejects(() => service.listNotifications(owner, 51), /limit/);
});
