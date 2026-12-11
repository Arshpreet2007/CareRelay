import type { Firestore, Transaction } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

export function writeNotification(
  db: Firestore,
  tx: Transaction,
  recipientId: string,
  type: string,
  caseId: string,
  commitmentId?: string,
): void {
  const ref = db.collection("notifications").doc();
  tx.set(ref, {
    recipientId,
    type,
    caseId,
    ...(commitmentId ? { commitmentId } : {}),
    readAt: null,
    createdAt: FieldValue.serverTimestamp(),
  });
}
