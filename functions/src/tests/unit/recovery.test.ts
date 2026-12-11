import assert from "node:assert/strict";
import test from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { decideRecovery } from "../../recovery.js";

const now = Date.parse("2026-01-15T10:00:00.000Z");
const base = {
  recoveryAttempts: 0,
  maxRecoveryAttempts: 2,
  responseDueAt: Timestamp.fromMillis(now - 1),
  deliveryDueAt: Timestamp.fromMillis(now + 10_000),
};

test("recovery assigns a backup for an overdue response when one is available", () => {
  assert.deepEqual(decideRecovery({ ...base, state: "pending_response" }, now, true), { kind: "assign_backup", reason: "response_overdue" });
});

test("recovery sends expired accepted work to human decision when no backup exists", () => {
  assert.deepEqual(
    decideRecovery({ ...base, state: "accepted", deliveryDueAt: Timestamp.fromMillis(now - 1) }, now, false),
    { kind: "human_decision", reason: "delivery_overdue" },
  );
});

test("recovery caps retry loops deterministically", () => {
  assert.deepEqual(
    decideRecovery({ ...base, state: "rejected", recoveryAttempts: 2 }, now, true),
    { kind: "human_decision", reason: "rejected" },
  );
});

test("recovery does not disturb an active, in-time commitment", () => {
  assert.deepEqual(
    decideRecovery({ ...base, state: "accepted", deliveryDueAt: Timestamp.fromMillis(now + 10_000) }, now, true),
    { kind: "none" },
  );
});

test("an overdue negotiation alerts for coordinator review without blaming the responding officer", () => {
  assert.deepEqual(decideRecovery({ ...base, state: "negotiating" }, now, true), { kind: "review_negotiation", reason: "negotiation_review_overdue" });
  assert.deepEqual(decideRecovery({ ...base, state: "negotiating", negotiationReviewAlertedAt: Timestamp.fromMillis(now) }, now, true), { kind: "none" });
});

test("negotiation review uses its own deadline rather than the original response deadline", () => {
  const commitment = { ...base, state: "negotiating" as const, negotiationReviewDueAt: Timestamp.fromMillis(now + 60_000) };
  assert.deepEqual(decideRecovery(commitment, now, true), { kind: "none" });
  assert.deepEqual(decideRecovery(commitment, now + 60_000, true), { kind: "review_negotiation", reason: "negotiation_review_overdue" });
});
