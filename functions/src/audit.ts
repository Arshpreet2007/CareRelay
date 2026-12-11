import type { Firestore, Transaction } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

export function writeAudit(
  db: Firestore,
  tx: Transaction,
  event: {
    action: string;
    actorId: string;
    caseId: string;
    commitmentId?: string;
    details?: Record<string, unknown>;
  },
): void {
  const ref = db.collection("audits").doc();
  tx.set(ref, {
    action: event.action,
    actorId: event.actorId,
    caseId: event.caseId,
    ...(event.commitmentId ? { commitmentId: event.commitmentId } : {}),
    details: event.details ?? {},
    at: FieldValue.serverTimestamp(),
  });
}
