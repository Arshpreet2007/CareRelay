import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { DomainError, asObject } from "./errors.js";
import type { Actor } from "./types.js";

export interface CareRelayPolicy {
  responseWindowHours: number;
  verificationGraceDays: number;
  maxRecoveryAttempts: number;
}

export const DEFAULT_POLICY: Readonly<CareRelayPolicy> = Object.freeze({
  responseWindowHours: 24,
  verificationGraceDays: 7,
  maxRecoveryAttempts: 2,
});

/** Reject malformed configuration rather than silently weakening a policy. */
function validatePolicy(value: unknown): CareRelayPolicy {
  const data = asObject(value);
  const valid = (field: string, min: number, max: number): number => {
    const item = data[field];
    if (typeof item !== "number" || !Number.isInteger(item) || item < min || item > max) {
      throw new DomainError("invalid-argument", `${field} must be an integer from ${min} to ${max}.`);
    }
    return item;
  };
  return {
    responseWindowHours: valid("responseWindowHours", 1, 168),
    verificationGraceDays: valid("verificationGraceDays", 1, 90),
    maxRecoveryAttempts: valid("maxRecoveryAttempts", 0, 5),
  };
}

/** Existing malformed settings fail closed; defaults apply only to a missing document. */
export async function getPolicy(db: Firestore): Promise<CareRelayPolicy> {
  const snapshot = await db.doc("system/policy").get();
  return snapshot.exists ? validatePolicy(snapshot.data()) : { ...DEFAULT_POLICY };
}

/** Supervisor-only policy update, recorded atomically in the private system audit. */
export async function setPolicy(db: Firestore, actor: Actor, input: unknown): Promise<CareRelayPolicy> {
  const next = validatePolicy(input);
  const userRef = db.collection("users").doc(actor.uid);
  const policyRef = db.doc("system/policy");
  const auditRef = db.collection("systemAudits").doc();
  return db.runTransaction(async (tx) => {
    const user = await tx.get(userRef);
    if (!user.exists || user.data()?.active !== true || user.data()?.role !== "supervisor") {
      throw new DomainError("permission-denied", "Only an active supervisor may update policy.");
    }
    const policy = await tx.get(policyRef);
    const previous = policy.exists ? validatePolicy(policy.data()) : { ...DEFAULT_POLICY };
    if (previous.responseWindowHours === next.responseWindowHours &&
        previous.verificationGraceDays === next.verificationGraceDays &&
        previous.maxRecoveryAttempts === next.maxRecoveryAttempts) return next;
    tx.set(policyRef, { ...next, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    tx.create(auditRef, {
      action: "policy_updated",
      actorId: actor.uid,
      previous,
      next,
      at: FieldValue.serverTimestamp(),
    });
    return next;
  });
}
