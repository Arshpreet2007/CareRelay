import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { setDemoClock } from "./clock.js";
import { DomainError, asObject, requireString } from "./errors.js";
import { CareRelayService } from "./service.js";
import { listCases, listCaseAudits, listSystemAudits } from "./discovery.js";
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

export const app = express();
app.use(cors({ origin: true }));
app.use(express.json({ limit: "128kb" }));

app.get("/health", (_req, res) => res.json({ ok: true, service: "CareRelay API" }));

app.post("/v1/cases", asyncRoute(async (req, res) => {
  const actor = await authenticated(req);
  const idempotencyKey = requireString(req.header("Idempotency-Key"), "Idempotency-Key header");
  const result = await service.createCase(actor, createCaseInput(req.body), idempotencyKey);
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
  if (outcome !== "verified" && outcome !== "partial") throw new DomainError("invalid-argument", "outcome must be verified or partial.");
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
