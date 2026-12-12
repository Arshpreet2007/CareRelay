import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { now, setDemoClock } from "./clock.js";
import { DomainError, asObject, requireString } from "./errors.js";
import { CareRelayService } from "./service.js";
import { findCaseConversation, getIntake, intakeId, listIntake, messageIntake, reviewIntake, resolveIntake, submitIntake } from "./intake.js";
import { caseWorkspace, listCases, listCaseAudits, listSystemAudits } from "./discovery.js";
import { listDirectory, setMyAvailability } from "./directory.js";
import { markNotificationRead } from "./notificationActions.js";
import { getPolicy, setPolicy } from "./policy.js";
import { getProfile, requireRole } from "./auth.js";
import type { CreateCaseInput } from "./types.js";

if (getApps().length === 0) initializeApp();
const db = getFirestore();
const service = new CareRelayService(db);

function asyncRoute(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => void fn(req, res).catch(next);
}

async function authenticated(req: Request): Promise<{ uid: string }> {
  const header = req.header("authorization");
  const bearer = header?.match(/^Bearer\s+(\S+)$/i);
  if (!bearer) throw new DomainError("unauthenticated", "A valid Firebase ID token is required. Please sign in.");
  try {
    const token = await getAuth().verifyIdToken(bearer[1]);
    return { uid: token.uid };
  } catch (error: unknown) {
    // Only recognized token failures are authentication errors. Infrastructure
    // failures must remain server errors, not be disguised as a bad login.
    const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined;
    if (typeof code === "string" && ["auth/argument-error", "auth/invalid-id-token", "auth/id-token-expired", "auth/id-token-revoked", "auth/user-disabled", "auth/user-not-found"].includes(code)) {
      throw new DomainError("unauthenticated", "Your sign-in token is invalid or expired. Please sign in again.");
    }
    throw error;
  }
}

function createCaseInput(value: unknown): CreateCaseInput {
  const body = asObject(value);
  if (!Array.isArray(body.commitments)) throw new DomainError("invalid-argument", "commitments must be an array.");
  return {
    studentId: requireString(body.studentId, "studentId"),
    title: requireString(body.title, "title"),
    summary: requireString(body.summary, "summary"),
    commitments: body.commitments.map((item, index) => {
      const commitment = asObject(item);
      return {
        proposedOwnerId: requireString(commitment.proposedOwnerId, `commitments[${index}].proposedOwnerId`),
        targetDepartmentId: requireString(commitment.targetDepartmentId, `commitments[${index}].targetDepartmentId`),
        supportInstructions: requireString(commitment.supportInstructions, `commitments[${index}].supportInstructions`),
        studentLabel: requireString(commitment.studentLabel, `commitments[${index}].studentLabel`),
        responseDueAt: requireString(commitment.responseDueAt, `commitments[${index}].responseDueAt`),
        deliveryDueAt: requireString(commitment.deliveryDueAt, `commitments[${index}].deliveryDueAt`),
      };
    }),
  };
}

function createCommitmentInput(value: unknown): CreateCaseInput["commitments"][number] {
  const body = asObject(value);
  return {
    proposedOwnerId: requireString(body.proposedOwnerId, "proposedOwnerId"),
    targetDepartmentId: requireString(body.targetDepartmentId, "targetDepartmentId"),
    supportInstructions: requireString(body.supportInstructions, "supportInstructions"),
    studentLabel: requireString(body.studentLabel, "studentLabel"),
    responseDueAt: requireString(body.responseDueAt, "responseDueAt"),
    deliveryDueAt: requireString(body.deliveryDueAt, "deliveryDueAt"),
  };
}

export const app = express();
app.use(cors({ origin: true }));
app.use(express.json({ limit: "128kb" }));

app.get("/health", (_req, res) => res.json({ ok: true, service: "CareRelay API" }));

app.get("/v1/me", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  const profile = await getProfile(db, actor);
  res.json({
    id: profile.id,
    role: profile.role,
    displayName: profile.displayName,
    serverTime: (await now(db)).toDate().toISOString(),
    ...(profile.departmentId ? { departmentId: profile.departmentId } : {}),
    ...(profile.role === "officer" ? { available: profile.available !== false } : {}),
  });
}));

app.get("/v1/demo/recovery-status", asyncRoute(async (req, res) => {
  if (process.env.FUNCTIONS_EMULATOR !== "true") { res.sendStatus(404); return; }
  requireRole(await getProfile(db, await authenticated(req)), "coordinator", "supervisor");
  const lastSuccessAt = (await db.doc("system/localRecoveryWatcher").get()).data()?.lastSuccessAt;
  res.json({ active: typeof lastSuccessAt === "number" && Date.now() - lastSuccessAt < 45_000 });
}));

app.get("/v1/intake", asyncRoute(async (req, res) => {
  res.json(await listIntake(db, await authenticated(req), req.query.cursor, req.query.queue));
}));
app.get("/v1/intake/conversation/:caseId", asyncRoute(async (req, res) => {
  res.json(await findCaseConversation(db, await authenticated(req), intakeId(req.params.caseId)));
}));
app.post("/v1/intake", asyncRoute(async (req, res) => {
  res.status(201).json(await submitIntake(db, await authenticated(req), asObject(req.body), req.header("Idempotency-Key")));
}));
app.get("/v1/intake/:id", asyncRoute(async (req, res) => {
  res.json(await getIntake(db, await authenticated(req), intakeId(req.params.id)));
}));
app.post("/v1/intake/:id/review", asyncRoute(async (req, res) => {
  res.json(await reviewIntake(db, await authenticated(req), intakeId(req.params.id)));
}));
app.post("/v1/intake/:id/resolve", asyncRoute(async (req, res) => {
  res.json(await resolveIntake(db, await authenticated(req), intakeId(req.params.id)));
}));
app.post("/v1/intake/:id/messages", asyncRoute(async (req, res) => {
  res.status(201).json(await messageIntake(db, await authenticated(req), intakeId(req.params.id), asObject(req.body).text, req.header("Idempotency-Key")));
}));
app.post("/v1/intake/:id/convert", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  const body = asObject(req.body);
  const input = createCaseInput({ ...body, studentId: "bound-by-intake" });
  const key = requireString(req.header("Idempotency-Key"), "Idempotency-Key header");
  res.status(201).json(await service.convertIntake(actor, intakeId(req.params.id), input, key));
}));
app.get("/v1/case-workspace", asyncRoute(async (req, res) => {
  res.json(await caseWorkspace(db, await authenticated(req)));
}));

app.post("/v1/cases", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  const idempotencyKey = requireString(req.header("Idempotency-Key"), "Idempotency-Key header");
  const result = await service.createCase(actor, createCaseInput(req.body), idempotencyKey);
  res.status(201).json(result);
}));

app.post("/v1/cases/:caseId/commitments", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  const idempotencyKey = requireString(req.header("Idempotency-Key"), "Idempotency-Key header");
  const result = await service.addCommitment(actor, requireString(req.params.caseId, "caseId"), createCommitmentInput(req.body), idempotencyKey);
  res.status(201).json(result);
}));

app.get("/v1/cases", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  res.json(await listCases(db, actor, req.query.limit, req.query.cursor));
}));

app.get("/v1/directory", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  res.json(await listDirectory(db, actor, req.query.role, req.query.departmentId, req.query.limit, req.query.cursor));
}));

app.get("/v1/policy", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  requireRole(await getProfile(db, actor), "coordinator", "supervisor");
  res.json(await getPolicy(db));
}));

app.put("/v1/policy", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  res.json(await setPolicy(db, actor, req.body));
}));

app.get("/v1/system-audits", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  res.json(await listSystemAudits(db, actor, req.query.limit, req.query.cursor));
}));

app.post("/v1/me/availability", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  await setMyAvailability(db, actor, asObject(req.body).available);
  res.status(204).send();
}));

app.get("/v1/cases/:caseId/audits", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  res.json(await listCaseAudits(db, actor, requireString(req.params.caseId, "caseId"), req.query.limit, req.query.cursor));
}));

app.get("/v1/cases/:caseId", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  res.json(await service.getCase(actor, requireString(req.params.caseId, "caseId")));
}));

app.post("/v1/commitments/:commitmentId/accept", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  await service.acceptCommitment(actor, requireString(req.params.commitmentId, "commitmentId"));
  res.status(204).send();
}));

app.post("/v1/commitments/:commitmentId/reject", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  await service.rejectCommitment(actor, requireString(req.params.commitmentId, "commitmentId"), requireString(asObject(req.body).reason, "reason"));
  res.status(204).send();
}));

app.post("/v1/commitments/:commitmentId/negotiate", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  const body = asObject(req.body);
  await service.negotiateCommitment(actor, requireString(req.params.commitmentId, "commitmentId"), requireString(body.note, "note"), typeof body.proposedResponseDueAt === "string" ? body.proposedResponseDueAt : undefined, typeof body.proposedDeliveryDueAt === "string" ? body.proposedDeliveryDueAt : undefined);
  res.status(204).send();
}));

app.post("/v1/commitments/:commitmentId/negotiation-decision", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  const body = asObject(req.body);
  const decision = requireString(body.decision, "decision");
  if (decision !== "approve" && decision !== "reject") throw new DomainError("invalid-argument", "decision must be approve or reject.");
  await service.resolveNegotiation(actor, requireString(req.params.commitmentId, "commitmentId"), decision, requireString(body.note, "note"));
  res.status(204).send();
}));

app.post("/v1/commitments/:commitmentId/deliver", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  await service.deliverSupport(actor, requireString(req.params.commitmentId, "commitmentId"), requireString(asObject(req.body).proof, "proof"));
  res.status(204).send();
}));

app.post("/v1/commitments/:commitmentId/verify", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  const outcome = requireString(asObject(req.body).outcome, "outcome");
  if (outcome !== "verified" && outcome !== "partial" && outcome !== "not_received") throw new DomainError("invalid-argument", "outcome must be verified, partial, or not_received.");
  await service.verifySupport(actor, requireString(req.params.commitmentId, "commitmentId"), outcome);
  res.status(204).send();
}));

app.post("/v1/commitments/:commitmentId/reopen", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  await service.reopenCommitment(actor, requireString(req.params.commitmentId, "commitmentId"), requireString(asObject(req.body).note, "note"));
  res.status(204).send();
}));

app.post("/v1/commitments/:commitmentId/student-label", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  await service.setStudentLabel(actor, requireString(req.params.commitmentId, "commitmentId"), requireString(asObject(req.body).studentLabel, "studentLabel"));
  res.status(204).send();
}));

app.post("/v1/commitments/:commitmentId/close-unconfirmed", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  await service.closeUnconfirmed(actor, requireString(req.params.commitmentId, "commitmentId"));
  res.status(204).send();
}));

app.post("/v1/recovery/run", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  res.json({ results: await service.processRecovery(actor) });
}));

app.post("/v1/authorised-decisions", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  const body = asObject(req.body);
  const decision = requireString(body.decision, "decision");
  if (decision !== "reassign" && decision !== "close_unconfirmed") throw new DomainError("invalid-argument", "decision must be reassign or close_unconfirmed.");
  await service.makeAuthorisedDecision(actor, {
    commitmentId: requireString(body.commitmentId, "commitmentId"),
    decision,
    ...(typeof body.newOwnerId === "string" ? { newOwnerId: body.newOwnerId } : {}),
    note: requireString(body.note, "note"),
  });
  res.status(204).send();
}));

app.get("/v1/notifications/unread", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  await getProfile(db, actor);
  const unread = await db.collection("notifications").where("recipientId", "==", actor.uid).where("readAt", "==", null).count().get();
  res.json({ count: unread.data().count });
}));

app.get("/v1/notifications", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  res.json(await service.listNotifications(actor, req.query.limit, req.query.cursor));
}));

app.post("/v1/notifications/:notificationId/read", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  await markNotificationRead(db, actor, requireString(req.params.notificationId, "notificationId"));
  res.status(204).send();
}));

app.post("/v1/demo/clock", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  // Profile role is checked before the controlled clock may be changed.
  const body = asObject(req.body);
  const profile = await (await import("./auth.js")).getProfile(db, actor);
  if (profile.role !== "supervisor") throw new DomainError("permission-denied", "Only a supervisor may change the demo clock.");
  const controlledNow = await setDemoClock(db, requireString(body.time, "time"));
  res.json({ controlledNow: controlledNow.toDate().toISOString() });
}));

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof DomainError) {
    const status = ({ "invalid-argument": 400, unauthenticated: 401, "permission-denied": 403, "not-found": 404, "failed-precondition": 412, conflict: 409, internal: 500 } as const)[error.code];
    res.status(status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  console.error(error);
  res.status(500).json({ error: { code: "internal", message: "Unexpected server error." } });
});

export const api = onRequest({ cors: false, region: "us-central1" }, app);

// In deployed Firebase this can run periodically. Local demos use POST /v1/recovery/run,
// so the full recovery workflow remains runnable without provisioning a paid scheduler.
export const scheduledRecovery = onSchedule({ schedule: "every 15 minutes", region: "us-central1" }, async () => {
  await service.processRecoverySystem();
});
