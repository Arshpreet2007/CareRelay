import { createHash } from "node:crypto";
import { FieldPath, FieldValue, Timestamp, type DocumentSnapshot, type Firestore, type Transaction } from "firebase-admin/firestore";
import { getProfile, requireRole } from "./auth.js";
import { DomainError, requireString } from "./errors.js";
import type { Actor, UserProfile } from "./types.js";

type IntakeStatus = "submitted" | "in_review" | "case_opened" | "resolved";
type Message = { id: string; from: "student" | "coordinator"; text: string; at: Timestamp };
export type Intake = {
  studentId: string;
  coordinatorId: string | null;
  title: string;
  description: string;
  status: IntakeStatus;
  relatedCaseId?: string;
  caseId?: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  messages: Message[];
};

export function intakeId(value: unknown): string {
  const id = requireString(value, "Request ID");
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new DomainError("invalid-argument", "Invalid request or case ID.");
  return id;
}

export function intakeText(value: unknown, name: string, max: number): string {
  const text = requireString(value, name);
  if (text.length > max) throw new DomainError("invalid-argument", `${name} must be at most ${max} characters.`);
  return text;
}

function keyId(actor: Actor, key: unknown) {
  const value = intakeText(key, "Idempotency key", 128);
  return createHash("sha256").update(actor.uid).update("\0").update(value).digest("hex");
}

export function readIntake(snap: DocumentSnapshot): Intake {
  if (!snap.exists) throw new DomainError("not-found", "Support request not found.");
  return snap.data() as Intake;
}

function authorize(record: Intake, profile: UserProfile) {
  if ((profile.role === "student" && record.studentId === profile.id) ||
      (profile.role === "coordinator" && (record.coordinatorId === profile.id || record.coordinatorId === null))) return;
  throw new DomainError("not-found", "Support request not found.");
}

function project(id: string, record: Intake, detail: boolean) {
  const { title, status, caseId, relatedCaseId, createdAt, updatedAt } = record;
  return { id, title, status, caseId, relatedCaseId, createdAt, updatedAt,
    ...(detail ? { description: record.description, messages: record.messages } : {}) };
}

function coordinatorQueue(record: Intake) {
  if (record.status === "submitted") return { queue: "new", waitingSince: record.createdAt };
  const latest = record.messages.at(-1);
  if (latest?.from === "student") {
    let lastReply = record.messages.length - 2;
    while (lastReply >= 0 && record.messages[lastReply].from !== "coordinator") lastReply--;
    return { queue: "reply", waitingSince: record.messages[lastReply + 1].at };
  }
  return { queue: record.status === "in_review" ? "in_progress" : "handled" };
}

export function intakeEvent(db: Firestore, tx: Transaction, id: string, actor: Actor, action: string, recipientId?: string) {
  tx.create(db.collection("intakeAudits").doc(), { intakeId: id, actorId: actor.uid, action, at: FieldValue.serverTimestamp() });
  if (recipientId) tx.create(db.collection("notifications").doc(), {
    recipientId, intakeId: id, type: action, readAt: null, createdAt: FieldValue.serverTimestamp(),
  });
}

export async function submitIntake(db: Firestore, actor: Actor, body: Record<string, unknown>, key: unknown) {
  requireRole(await getProfile(db, actor), "student");
  const id = keyId(actor, key);
  const title = intakeText(body.title, "Subject", 120);
  const description = intakeText(body.description, "Support details", 3000);
  const relatedCaseId = body.relatedCaseId === undefined ? undefined : intakeId(body.relatedCaseId);
  const ref = db.collection("supportIntake").doc(id);
  return db.runTransaction(async (tx) => {
    const previous = await tx.get(ref);
    if (previous.exists) {
      const record = readIntake(previous);
      if (record.title !== title || record.description !== description || record.relatedCaseId !== relatedCaseId) {
        throw new DomainError("conflict", "This request key already belongs to a different submission.");
      }
      return { id, status: record.status };
    }
    let coordinatorId: string | null = null;
    if (relatedCaseId) {
      const related = (await tx.get(db.collection("cases").doc(relatedCaseId))).data();
      if (!related || related.studentId !== actor.uid) throw new DomainError("not-found", "Support case not found.");
      const coordinator = (await tx.get(db.collection("users").doc(related.coordinatorId))).data();
      if (coordinator?.active && coordinator.role === "coordinator") coordinatorId = related.coordinatorId;
    }
    if (!coordinatorId) {
      const coordinators = await tx.get(db.collection("users").where("role", "==", "coordinator").where("active", "==", true).limit(1));
      coordinatorId = coordinators.docs[0]?.id ?? null;
    }
    const timestamp = FieldValue.serverTimestamp();
    tx.create(ref, { studentId: actor.uid, coordinatorId, title, description, ...(relatedCaseId ? { relatedCaseId } : {}),
      status: "submitted", messages: [], createdAt: timestamp, updatedAt: timestamp });
    intakeEvent(db, tx, id, actor, "intake_submitted", coordinatorId ?? undefined);
    return { id, status: "submitted" };
  });
}

export async function listIntake(db: Firestore, actor: Actor, cursor?: unknown, queue?: unknown) {
  const profile = await getProfile(db, actor);
  requireRole(profile, "student", "coordinator");
  const root = db.collection("supportIntake");
  const queries = profile.role === "student"
    ? [root.where("studentId", "==", actor.uid)]
    : [root.where("coordinatorId", "==", actor.uid), root.where("coordinatorId", "==", null)];
  const after = cursor === undefined ? undefined : await root.doc(intakeId(cursor)).get();
  if (after) authorize(readIntake(after), profile);
  if (profile.role === "coordinator" && queue !== undefined) {
    if (typeof queue !== "string" || !["new", "reply", "in_progress", "handled"].includes(queue)) {
      throw new DomainError("invalid-argument", "Unknown intake queue.");
    }
    const snapshots = await Promise.all(queries.map((query) => query.get()));
    const rows = snapshots.flatMap((page) => page.docs).flatMap((snap) => {
      const record = readIntake(snap);
      const meta = coordinatorQueue(record);
      return meta.queue === queue ? [{ ...project(snap.id, record, false), ...meta, ownerName: record.coordinatorId === profile.id ? profile.displayName : undefined }] : [];
    });
    rows.sort((a, b) => queue === "handled" ? b.updatedAt.toMillis() - a.updatedAt.toMillis()
      : (a.waitingSince ?? a.updatedAt).toMillis() - (b.waitingSince ?? b.updatedAt).toMillis());
    const offset = after ? rows.findIndex((row) => row.id === after.id) + 1 : 0;
    const page = rows.slice(offset, offset + 30);
    return { items: page, nextCursor: rows.length > offset + 30 ? page.at(-1)!.id : null };
  }
  const result = await Promise.all(queries.map((query) => {
    const sorted = query.orderBy("createdAt", "desc").orderBy(FieldPath.documentId(), "asc");
    return (after ? sorted.startAfter(after) : sorted).limit(31).get();
  }));
  const sorted = result.flatMap((page) => page.docs).sort((a, b) => {
    const first = readIntake(a).createdAt;
    const second = readIntake(b).createdAt;
    return second.seconds - first.seconds || second.nanoseconds - first.nanoseconds || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
  });
  return { items: sorted.slice(0, 30).map((snap) => project(snap.id, readIntake(snap), false)),
    nextCursor: sorted.length > 30 ? sorted[29].id : null };
}

export async function findCaseConversation(db: Firestore, actor: Actor, caseId: string) {
  requireRole(await getProfile(db, actor), "student");
  const caseData = (await db.collection("cases").doc(caseId).get()).data();
  if (caseData?.studentId !== actor.uid) throw new DomainError("not-found", "Support case not found.");
  const inbox = db.collection("supportIntake").where("studentId", "==", actor.uid);
  const matches = await Promise.all(["caseId", "relatedCaseId"].map((field) => inbox.where(field, "==", caseId).get()));
  const threads = matches.flatMap((result) => result.docs)
    .filter((snap) => readIntake(snap).messages.length < 100)
    .sort((a, b) => readIntake(b).updatedAt.toMillis() - readIntake(a).updatedAt.toMillis());
  return { id: threads[0]?.id ?? null };
}

export async function getIntake(db: Firestore, actor: Actor, id: string) {
  const profile = await getProfile(db, actor);
  requireRole(profile, "student", "coordinator");
  const record = readIntake(await db.collection("supportIntake").doc(id).get());
  authorize(record, profile);
  const contactId = profile.role === "student" ? record.coordinatorId : record.studentId;
  const contact = contactId ? (await db.collection("users").doc(contactId).get()).data() : undefined;
  const caseId = record.caseId ?? record.relatedCaseId;
  const related = caseId && profile.role === "coordinator" ? (await db.collection("cases").doc(caseId).get()).data() : undefined;
  const caseContext = related?.coordinatorId === profile.id
    ? { title: related.title, status: related.status }
    : undefined;
  return { ...project(id, record, true), contactName: contact?.displayName, caseContext };
}

export async function reviewIntake(db: Firestore, actor: Actor, id: string) {
  const profile = await getProfile(db, actor);
  requireRole(profile, "coordinator");
  const ref = db.collection("supportIntake").doc(id);
  return db.runTransaction(async (tx) => {
    const record = readIntake(await tx.get(ref));
    authorize(record, profile);
    if (record.status !== "submitted") return { status: record.status };
    tx.update(ref, { coordinatorId: actor.uid, status: "in_review", updatedAt: FieldValue.serverTimestamp() });
    intakeEvent(db, tx, id, actor, "intake_in_review", record.studentId);
    return { status: "in_review" };
  });
}

export async function messageIntake(db: Firestore, actor: Actor, id: string, text: unknown, key: unknown) {
  const profile = await getProfile(db, actor);
  requireRole(profile, "student", "coordinator");
  const from = profile.role as Message["from"];
  const message = { id: keyId(actor, key), from, text: intakeText(text, "Message", 2000), at: Timestamp.now() };
  const ref = db.collection("supportIntake").doc(id);
  return db.runTransaction(async (tx) => {
    const record = readIntake(await tx.get(ref));
    authorize(record, profile);
    const previous = record.messages.find((item) => item.id === message.id);
    if (previous) {
      if (previous.text !== message.text) throw new DomainError("conflict", "This message key already belongs to different text.");
      return { id: previous.id };
    }
    if (record.messages.length >= 100) throw new DomainError("failed-precondition", "This thread has reached its message limit. Start a new private support request to continue.");
    if (from === "coordinator" && record.coordinatorId !== actor.uid) {
      throw new DomainError("failed-precondition", "Start reviewing this request before replying.");
    }
    tx.update(ref, {
      messages: FieldValue.arrayUnion(message),
      ...(from === "student" && record.status === "resolved" ? { status: "in_review" } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    intakeEvent(db, tx, id, actor, "intake_message", from === "coordinator" ? record.studentId : record.coordinatorId ?? undefined);
    return { id: message.id };
  });
}

export async function resolveIntake(db: Firestore, actor: Actor, id: string) {
  const profile = await getProfile(db, actor);
  requireRole(profile, "coordinator");
  const ref = db.collection("supportIntake").doc(id);
  return db.runTransaction(async (tx) => {
    const record = readIntake(await tx.get(ref));
    authorize(record, profile);
    if (record.status === "resolved") return { status: "resolved" };
    if (record.status !== "in_review" || record.coordinatorId !== actor.uid) {
      throw new DomainError("failed-precondition", "Only the reviewing coordinator can resolve an open request.");
    }
    if (!record.messages.some((message) => message.from === "coordinator")) {
      throw new DomainError("failed-precondition", "Send the student a private reply before resolving the request.");
    }
    tx.update(ref, { status: "resolved", updatedAt: FieldValue.serverTimestamp() });
    intakeEvent(db, tx, id, actor, "intake_resolved", record.studentId);
    return { status: "resolved" };
  });
}
