import { FieldPath, type Firestore, type Query, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import { getProfile } from "./auth.js";
import { requireRole } from "./auth.js";
import { DomainError, requireString } from "./errors.js";
import type { Actor, CaseRecord, CommitmentRecord } from "./types.js";

const MAX_PAGE_SIZE = 50;

/** Document IDs are used as stable opaque cursors; no private data is encoded. */
function pageOptions(size?: unknown, cursor?: unknown): { size: number; cursor?: string } {
  const parsed = size === undefined ? 20 : (typeof size === "string" && /^\d+$/.test(size) ? Number(size) : size);
  if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < 1 || parsed > MAX_PAGE_SIZE) {
    throw new DomainError("invalid-argument", `limit must be an integer between 1 and ${MAX_PAGE_SIZE}.`);
  }
  if (cursor === undefined) return { size: parsed };
  const id = requireString(cursor, "cursor");
  if (id.length > 1500 || id.includes("/") || id === "." || id === "..") {
    throw new DomainError("invalid-argument", "cursor must be a document ID.");
  }
  return { size: parsed, cursor: id };
}

function pageQuery(query: Query, size: number, cursor?: string): Query {
  const ordered = query.orderBy(FieldPath.documentId());
  return (cursor ? ordered.startAfter(cursor) : ordered).limit(size + 1);
}

function pageResult<T>(docs: QueryDocumentSnapshot[], size: number, project: (doc: QueryDocumentSnapshot) => T) {
  const page = docs.slice(0, size);
  return { items: page.map(project), nextCursor: docs.length > size ? page[page.length - 1].id : null };
}

/**
 * Coordinators and students receive only their own cases; supervisors receive
 * all cases. Officers receive a work inbox rather than unrelated case records.
 * All views use explicit fields and are bounded with a cursor.
 */
export async function listCases(db: Firestore, actor: Actor, limit?: unknown, cursor?: unknown): Promise<Record<string, unknown>> {
  const profile = await getProfile(db, actor);
  const page = pageOptions(limit, cursor);
  if (profile.role === "officer") {
    if (!profile.departmentId) return { kind: "assigned_commitments", items: [], nextCursor: null };
    const base = db.collection("commitments").where("targetDepartmentId", "==", profile.departmentId);
    // Two separately paged queries avoid granting access merely by department.
    const [current, proposed] = await Promise.all([
      pageQuery(base.where("currentOwnerId", "==", actor.uid), page.size, page.cursor).get(),
      pageQuery(base.where("proposedOwnerId", "==", actor.uid), page.size, page.cursor).get(),
    ]);
    const unique = new Map<string, QueryDocumentSnapshot>();
    for (const doc of [...current.docs, ...proposed.docs]) unique.set(doc.id, doc);
    const docs = [...unique.values()].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    return {
      kind: "assigned_commitments",
      ...pageResult(docs, page.size, (doc) => {
        const record = doc.data() as CommitmentRecord;
        return {
          commitmentId: doc.id,
          caseId: record.caseId,
          state: record.state,
          responseDueAt: record.responseDueAt,
          deliveryDueAt: record.deliveryDueAt,
        };
      }),
    };
  }

  let query: Query = db.collection("cases");
  if (profile.role === "student") query = query.where("studentId", "==", actor.uid);
  else if (profile.role === "coordinator") query = query.where("coordinatorId", "==", actor.uid);
  else if (profile.role !== "supervisor") throw new DomainError("permission-denied", "You are not allowed to list cases.");
  const snapshot = await pageQuery(query, page.size, page.cursor).get();
  return {
    kind: "cases",
    ...pageResult(snapshot.docs, page.size, (doc) => {
      const record = doc.data() as CaseRecord;
      if (profile.role === "student") return { id: doc.id, status: record.status };
      return { id: doc.id, studentId: record.studentId, title: record.title, status: record.status, updatedAt: record.updatedAt };
    }),
  };
}

/** Audit records are private to the named coordinator and supervisors. */
export async function listCaseAudits(db: Firestore, actor: Actor, caseId: string, limit?: unknown, cursor?: unknown): Promise<Record<string, unknown>> {
  const profile = await getProfile(db, actor);
  const page = pageOptions(limit, cursor);
  const id = requireString(caseId, "caseId");
  if (id.length > 1500 || id.includes("/") || id === "." || id === "..") throw new DomainError("invalid-argument", "caseId must be a document ID.");
  const caseSnapshot = await db.collection("cases").doc(id).get();
  if (!caseSnapshot.exists) throw new DomainError("not-found", "Case not found.");
  if (profile.role !== "supervisor" && !(profile.role === "coordinator" && caseSnapshot.data()?.coordinatorId === actor.uid)) {
    throw new DomainError("permission-denied", "You are not allowed to view this case's audit history.");
  }
  let query: Query = db.collection("audits").where("caseId", "==", id).orderBy("at", "desc").orderBy(FieldPath.documentId(), "asc");
  if (page.cursor) {
    const cursorDoc = await db.collection("audits").doc(page.cursor).get();
    if (!cursorDoc.exists || cursorDoc.data()?.caseId !== id) throw new DomainError("invalid-argument", "cursor must identify an audit for this case.");
    query = query.startAfter(cursorDoc);
  }
  const snapshot = await query.limit(page.size + 1).get();
  return pageResult(snapshot.docs, page.size, (doc) => {
    const data = doc.data();
    return {
      id: doc.id,
      action: data.action,
      actorId: data.actorId,
      caseId: data.caseId,
      ...(typeof data.commitmentId === "string" ? { commitmentId: data.commitmentId } : {}),
      at: data.at,
      details: data.details,
    };
  });
}

/** Administrative policy and availability changes are visible only to supervisors. */
export async function listSystemAudits(db: Firestore, actor: Actor, limit?: unknown, cursor?: unknown): Promise<Record<string, unknown>> {
  const profile = await getProfile(db, actor);
  requireRole(profile, "supervisor");
  const page = pageOptions(limit, cursor);
  let query: Query = db.collection("systemAudits").orderBy("at", "desc").orderBy(FieldPath.documentId(), "asc");
  if (page.cursor) {
    const cursorDoc = await db.collection("systemAudits").doc(page.cursor).get();
    if (!cursorDoc.exists) throw new DomainError("invalid-argument", "cursor must identify a system audit.");
    query = query.startAfter(cursorDoc);
  }
  const snapshot = await query.limit(page.size + 1).get();
  return pageResult(snapshot.docs, page.size, (doc) => {
    const data = doc.data();
    return { id: doc.id, action: data.action, actorId: data.actorId, at: data.at,
      ...(typeof data.available === "boolean" ? { available: data.available } : {}),
      ...(data.previous ? { previous: data.previous } : {}),
      ...(data.next ? { next: data.next } : {}),
    };
  });
}
