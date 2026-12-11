import type { CommitmentRecord } from "./types.js";
import type { Timestamp } from "firebase-admin/firestore";

export type RecoveryReason = "response_overdue" | "delivery_overdue" | "rejected" | "negotiation_review_overdue";
export type RecoveryDecision =
  | { kind: "none" }
  | { kind: "review_negotiation"; reason: "negotiation_review_overdue" }
  | { kind: "assign_backup"; reason: RecoveryReason }
  | { kind: "human_decision"; reason: RecoveryReason };

export function decideRecovery(
  commitment: Pick<CommitmentRecord, "state" | "recoveryAttempts" | "maxRecoveryAttempts" | "responseDueAt" | "deliveryDueAt"> & { negotiationReviewDueAt?: Timestamp; negotiationReviewAlertedAt?: unknown },
  nowMillis: number,
  backupAvailable: boolean,
): RecoveryDecision {
  let reason: RecoveryReason | undefined;
  // A negotiating officer already responded; alert the coordinator once
  // instead of reassigning the officer and discarding the outstanding proposal.
  if (commitment.state === "negotiating") {
    if ((commitment.negotiationReviewDueAt ?? commitment.responseDueAt).toMillis() <= nowMillis && !commitment.negotiationReviewAlertedAt) {
      return { kind: "review_negotiation", reason: "negotiation_review_overdue" };
    }
    return { kind: "none" };
  }
  if (commitment.state === "rejected") reason = "rejected";
  if ((commitment.state === "pending_response" || commitment.state === "reopened") && commitment.responseDueAt.toMillis() <= nowMillis) {
    reason = "response_overdue";
  }
  if (commitment.state === "accepted" && commitment.deliveryDueAt.toMillis() <= nowMillis) reason = "delivery_overdue";
  if (!reason) return { kind: "none" };
  if (!backupAvailable || commitment.recoveryAttempts >= commitment.maxRecoveryAttempts) {
    return { kind: "human_decision", reason };
  }
  return { kind: "assign_backup", reason };
}
