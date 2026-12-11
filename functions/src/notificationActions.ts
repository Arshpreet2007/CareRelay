import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { DomainError, requireString } from "./errors.js";
import type { Actor } from "./types.js";

/** Mark one notification read without allowing a caller to modify another user's inbox. */
export async function markNotificationRead(db: Firestore, actor: Actor, notificationId: string): Promise<void> {
  const id = requireString(notificationId, "notificationId");
  if (id.includes("/") || id === "." || id === ".." || Buffer.byteLength(id, "utf8") > 1500) {
    throw new DomainError("invalid-argument", "notificationId must be a valid document ID.");
  }
  const userRef = db.collection("users").doc(actor.uid);
  const notificationRef = db.collection("notifications").doc(id);
  await db.runTransaction(async (tx) => {
    // Read profile and notification in the same transaction as the write so
    // concurrent deactivation or recipient changes are rechecked on retry.
    const user = await tx.get(userRef);
    if (!user.exists || user.data()?.active !== true) {
      throw new DomainError("permission-denied", "An active CareRelay user profile is required.");
    }
    const notification = await tx.get(notificationRef);
    if (!notification.exists) throw new DomainError("not-found", "Notification not found.");
    if (notification.data()?.recipientId !== actor.uid) {
      throw new DomainError("permission-denied", "You are not allowed to update this notification.");
    }
    // Replays and concurrent requests are harmless; preserve the first read time.
    if (notification.data()?.readAt != null) return;
    tx.update(notificationRef, { readAt: FieldValue.serverTimestamp() });
  });
}
