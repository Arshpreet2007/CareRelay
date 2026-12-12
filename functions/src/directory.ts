import { FieldPath, FieldValue, type Firestore, type Query } from "firebase-admin/firestore";
import { getProfile, requireRole } from "./auth.js";
import { DomainError, requireString } from "./errors.js";
import type { Actor, UserProfile } from "./types.js";

/** Minimal, bounded directory for authorized staff creating cases. */
export async function listDirectory(db: Firestore, actor: Actor, role: unknown, departmentId?: unknown, limit?: unknown, cursor?: unknown): Promise<Record<string, unknown>> {
  const requester = await getProfile(db, actor);
  requireRole(requester, "coordinator", "supervisor");
  if (role !== "student" && role !== "officer" && role !== "coordinator") throw new DomainError("invalid-argument", "role must be student, officer or coordinator.");
  const size = limit === undefined ? 20 : typeof limit === "string" && /^\d+$/.test(limit) ? Number(limit) : limit;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > 50) throw new DomainError("invalid-argument", "limit must be an integer between 1 and 50.");
  let query: Query = db.collection("users").where("role", "==", role).where("active", "==", true);
  if (departmentId !== undefined) {
    if (role !== "officer") throw new DomainError("invalid-argument", "departmentId is only valid for officers.");
    query = query.where("departmentId", "==", requireString(departmentId, "departmentId"));
  }
  query = query.orderBy(FieldPath.documentId());
  if (cursor !== undefined) {
    const id = requireString(cursor, "cursor");
    if (id.length > 1500 || id.includes("/") || id === "." || id === "..") throw new DomainError("invalid-argument", "cursor must be a document ID.");
    query = query.startAfter(id);
  }
  const snapshot = await query.limit(size + 1).get();
  const docs = snapshot.docs.slice(0, size);
  return {
    items: docs.map((doc) => {
      const user = doc.data() as UserProfile;
      return role === "officer"
        ? { id: doc.id, displayName: user.displayName, departmentId: user.departmentId ?? null, available: user.available !== false }
        : { id: doc.id, displayName: user.displayName };
    }),
    nextCursor: snapshot.size > size ? docs[docs.length - 1].id : null,
  };
}

/** An officer controls their own availability; this does not disable login. */
export async function setMyAvailability(db: Firestore, actor: Actor, available: unknown): Promise<void> {
  if (typeof available !== "boolean") throw new DomainError("invalid-argument", "available must be a boolean.");
  const ref = db.collection("users").doc(actor.uid);
  await db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    if (!snapshot.exists) throw new DomainError("permission-denied", "A CareRelay user profile is required.");
    const profile = snapshot.data() as UserProfile;
    if (!profile.active || profile.role !== "officer") throw new DomainError("permission-denied", "An active officer account is required.");
    if ((profile.available !== false) === available) return;
    tx.update(ref, { available, availabilityUpdatedAt: FieldValue.serverTimestamp() });
    tx.create(db.collection("systemAudits").doc(), {
      action: "officer_availability_changed", actorId: actor.uid, available, at: FieldValue.serverTimestamp(),
    });
  });
}
