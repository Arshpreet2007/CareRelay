import type { Firestore } from "firebase-admin/firestore";
import { DomainError } from "./errors.js";
import type { Actor, Role, UserProfile } from "./types.js";

export async function getProfile(db: Firestore, actor: Actor): Promise<UserProfile> {
  const snap = await db.collection("users").doc(actor.uid).get();
  if (!snap.exists) throw new DomainError("permission-denied", "A CareRelay user profile is required.");
  const profile = { id: snap.id, ...snap.data() } as UserProfile;
  if (!profile.active) throw new DomainError("permission-denied", "This account is inactive.");
  return profile;
}

export function requireRole(profile: UserProfile, ...roles: Role[]): void {
  if (!roles.includes(profile.role)) {
    throw new DomainError("permission-denied", `Requires one of: ${roles.join(", ")}.`);
  }
}

export function requireDepartment(profile: UserProfile, departmentId: string): void {
  if (profile.role !== "officer" || profile.departmentId !== departmentId) {
    throw new DomainError("permission-denied", "Only an officer in the assigned department may act on this commitment.");
  }
}
