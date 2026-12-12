import {
  FieldValue,
  FieldPath,
  Timestamp,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import { createHash } from "node:crypto";
import { getProfile, requireDepartment, requireRole } from "./auth.js";
import { intakeEvent, readIntake } from "./intake.js";
import { writeAudit } from "./audit.js";
import { now } from "./clock.js";
import { DomainError, invariant, requireString } from "./errors.js";
import { writeNotification } from "./notifications.js";
import { getPolicy } from "./policy.js";
import { decideRecovery } from "./recovery.js";
import type {
  Actor,
  AuthorisedDecisionInput,
  CaseRecord,
  CaseView,
  CommitmentRecord,
  CommitmentState,
  CreateCaseInput,
  UserProfile,
} from "./types.js";

const OPEN_STATES: CommitmentState[] = ["pending_response", "accepted", "negotiating", "rejected", "delivered", "awaiting_verification", "partial", "reopened", "requires_human_decision"];
const TERMINAL_STATES: CommitmentState[] = ["verified", "closed_unconfirmed"];

function caseProgress(states: CommitmentState[]): { status: CaseRecord["status"]; stage: string } {
  if (states.every((state) => TERMINAL_STATES.includes(state))) {
    return states.includes("closed_unconfirmed")
      ? { status: "closed_unconfirmed", stage: "closed_unconfirmed" }
      : { status: "closed", stage: "closed" };
  }
  if (states.every((state) => TERMINAL_STATES.includes(state) || state === "awaiting_verification")) {
    return { status: "awaiting_verification", stage: "awaiting_student_confirmation" };
  }
  return { status: "open", stage: "support_in_progress" };
}

export class CareRelayService {
  constructor(private readonly db: Firestore) {}

  async convertIntake(actor: Actor, id: string, input: Omit<CreateCaseInput, "studentId">, key: string) {
    requireRole(await getProfile(this.db, actor), "coordinator");
    const record = readIntake(await this.db.collection("supportIntake").doc(id).get());
    if (record.coordinatorId !== actor.uid) throw new DomainError("not-found", "Support request not found.");
    return this.createCase(actor, { ...input, studentId: record.studentId }, key, id);
  }

  async createCase(actor: Actor, input: CreateCaseInput, idempotencyKey?: string, intakeId?: string): Promise<{ caseId: string; commitmentIds: string[] }> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "coordinator");
    const title = requireString(input.title, "title");
    const summary = requireString(input.summary, "summary");
    invariant(Array.isArray(input.commitments) && input.commitments.length > 0, "At least one commitment is required.");
    if (input.commitments.length > 50) throw new DomainError("invalid-argument", "A case may have at most 50 commitments.");
    const normalised = {
      studentId: requireString(input.studentId, "studentId"), title, summary,
      commitments: input.commitments.map((item) => ({
        proposedOwnerId: requireString(item.proposedOwnerId, "proposedOwnerId"),
        targetDepartmentId: requireString(item.targetDepartmentId, "targetDepartmentId"),
        supportInstructions: requireString(item.supportInstructions, "supportInstructions"),
        studentLabel: item.studentLabel === undefined ? "Support request" : requireString(item.studentLabel, "studentLabel"),
        responseDueAt: requireString(item.responseDueAt, "responseDueAt"),
        deliveryDueAt: requireString(item.deliveryDueAt, "deliveryDueAt"),
      })),
    };
    if (normalised.commitments.some((item) => item.supportInstructions.length > 1000)) throw new DomainError("invalid-argument", "supportInstructions must not exceed 1000 characters.");
    if (normalised.commitments.some((item) => item.studentLabel.length > 120)) throw new DomainError("invalid-argument", "studentLabel must not exceed 120 characters.");
    if (idempotencyKey !== undefined && !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) throw new DomainError("invalid-argument", "Idempotency-Key must be 1–128 visible ASCII characters.");
    const requestHash = createHash("sha256").update(JSON.stringify(intakeId ? { intakeId, ...normalised } : normalised)).digest("hex");
    const requestRef = idempotencyKey === undefined ? undefined : this.db.collection("idempotency").doc(createHash("sha256").update(actor.uid).update("\0").update(idempotencyKey).digest("hex"));
    const replay = (data: FirebaseFirestore.DocumentData): { caseId: string; commitmentIds: string[] } => {
      if (data.requestHash !== requestHash) throw new DomainError("conflict", "Idempotency-Key was already used with a different request.");
      return { caseId: data.caseId as string, commitmentIds: data.commitmentIds as string[] };
    };
    if (requestRef) {
      const previous = await requestRef.get();
      if (previous.exists) return replay(previous.data()!);
    }
    const policy = await getPolicy(this.db);
    const student = await this.user(input.studentId);
    if (student.role !== "student") throw new DomainError("invalid-argument", "studentId must identify a student.");

    const commitments = await Promise.all(normalised.commitments.map(async (item) => {
      const officer = await this.user(item.proposedOwnerId);
      if (officer.role !== "officer" || officer.departmentId !== item.targetDepartmentId || officer.available === false) {
        throw new DomainError("invalid-argument", "Every proposed owner must be an active, available officer in the stated department.");
      }
      const responseDueAt = this.toTimestamp(item.responseDueAt, "responseDueAt");
      const deliveryDueAt = this.toTimestamp(item.deliveryDueAt, "deliveryDueAt");
      if (responseDueAt.toMillis() >= deliveryDueAt.toMillis()) {
        throw new DomainError("invalid-argument", "responseDueAt must precede deliveryDueAt.");
      }
      return { ...item, responseDueAt, deliveryDueAt };
    }));

    const caseRef = this.db.collection("cases").doc();
    const commitmentRefs = commitments.map(() => this.db.collection("commitments").doc());
    return this.db.runTransaction(async (tx) => {
      if (requestRef) {
        const previous = await tx.get(requestRef);
        if (previous.exists) return replay(previous.data()!);
      }
      const intakeRef = intakeId ? this.db.collection("supportIntake").doc(intakeId) : undefined;
      if (intakeRef) {
        const intake = readIntake(await tx.get(intakeRef));
        if (intake.coordinatorId !== actor.uid || intake.studentId !== normalised.studentId) throw new DomainError("not-found", "Support request not found.");
        if (intake.caseId) throw new DomainError("conflict", "This request has already been converted to a case.");
        if (intake.status !== "in_review") throw new DomainError("failed-precondition", "Start reviewing this request before opening a case.");
      }
      // Recheck eligibility inside the transaction so concurrent deactivation
      // or an availability change cannot create an invalid assignment.
      const studentSnapshot = await tx.get(this.db.collection("users").doc(normalised.studentId));
      if (!studentSnapshot.exists || studentSnapshot.data()?.active !== true || studentSnapshot.data()?.role !== "student") {
        throw new DomainError("failed-precondition", "The student is no longer active.");
      }
      for (const commitment of commitments) {
        const officerSnapshot = await tx.get(this.db.collection("users").doc(commitment.proposedOwnerId));
        const officer = officerSnapshot.data();
        if (!officerSnapshot.exists || officer?.active !== true || officer.role !== "officer" || officer.departmentId !== commitment.targetDepartmentId || officer.available === false) {
          throw new DomainError("failed-precondition", "The proposed officer is no longer available.");
        }
      }
      const timestamp = FieldValue.serverTimestamp();
      tx.create(caseRef, {
        studentId: input.studentId,
        coordinatorId: actor.uid,
        title,
        summary,
        status: "open",
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      // Deliberately contains no title, summary, notes, department or staff information.
      tx.create(this.db.collection("publicCases").doc(caseRef.id), {
        studentId: input.studentId,
        stage: "support_in_progress",
        updatedAt: timestamp,
      });
      commitments.forEach((commitment, index) => {
        const ref = commitmentRefs[index];
        tx.create(ref, {
          caseId: caseRef.id,
          coordinatorId: actor.uid,
          currentOwnerId: actor.uid,
          proposedOwnerId: commitment.proposedOwnerId,
          targetDepartmentId: commitment.targetDepartmentId,
          supportInstructions: commitment.supportInstructions,
          studentLabel: commitment.studentLabel,
          state: "pending_response",
          responseDueAt: commitment.responseDueAt,
          deliveryDueAt: commitment.deliveryDueAt,
          recoveryAttempts: 0,
          maxRecoveryAttempts: policy.maxRecoveryAttempts,
          attemptedOwnerIds: [commitment.proposedOwnerId],
          createdAt: timestamp,
          updatedAt: timestamp,
        });
        writeNotification(this.db, tx, commitment.proposedOwnerId, "commitment_proposed", caseRef.id, ref.id);
        writeAudit(this.db, tx, {
          action: "commitment_created",
          actorId: actor.uid,
          caseId: caseRef.id,
          commitmentId: ref.id,
          details: { targetDepartmentId: commitment.targetDepartmentId },
        });
      });
      writeAudit(this.db, tx, { action: "case_created", actorId: actor.uid, caseId: caseRef.id });
      const result = { caseId: caseRef.id, commitmentIds: commitmentRefs.map((ref) => ref.id) };
      if (requestRef) tx.create(requestRef, { requestHash, ...result, createdAt: timestamp });
      if (intakeId && intakeRef) {
        tx.update(intakeRef, { caseId: caseRef.id, status: "case_opened", updatedAt: timestamp });
        intakeEvent(this.db, tx, intakeId, actor, "intake_case_opened", normalised.studentId);
      }
      return result;
    });
  }

  async addCommitment(
    actor: Actor,
    caseId: string,
    input: CreateCaseInput["commitments"][number],
    idempotencyKey: string,
  ): Promise<{ caseId: string; commitmentIds: string[] }> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "coordinator");
    const normalised = {
      proposedOwnerId: requireString(input.proposedOwnerId, "proposedOwnerId"),
      targetDepartmentId: requireString(input.targetDepartmentId, "targetDepartmentId"),
      supportInstructions: requireString(input.supportInstructions, "supportInstructions"),
      studentLabel: input.studentLabel === undefined ? "Support request" : requireString(input.studentLabel, "studentLabel"),
      responseDueAt: requireString(input.responseDueAt, "responseDueAt"),
      deliveryDueAt: requireString(input.deliveryDueAt, "deliveryDueAt"),
    };
    if (normalised.supportInstructions.length > 1000) throw new DomainError("invalid-argument", "supportInstructions must not exceed 1000 characters.");
    if (normalised.studentLabel.length > 120) throw new DomainError("invalid-argument", "studentLabel must not exceed 120 characters.");
    if (!/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) throw new DomainError("invalid-argument", "Idempotency-Key must be 1–128 visible ASCII characters.");
    const responseDueAt = this.toTimestamp(normalised.responseDueAt, "responseDueAt");
    const deliveryDueAt = this.toTimestamp(normalised.deliveryDueAt, "deliveryDueAt");
    invariant(responseDueAt.toMillis() < deliveryDueAt.toMillis(), "responseDueAt must precede deliveryDueAt.");
    const requestHash = createHash("sha256").update(JSON.stringify({ caseId, ...normalised })).digest("hex");
    const requestRef = this.db.collection("idempotency").doc(createHash("sha256").update(actor.uid).update("\0").update(idempotencyKey).digest("hex"));
    const caseRef = this.caseRef(caseId);
    const commitmentRef = this.db.collection("commitments").doc();
    const replay = (data: FirebaseFirestore.DocumentData): { caseId: string; commitmentIds: string[] } => {
      if (data.requestHash !== requestHash) throw new DomainError("conflict", "Idempotency-Key was already used with a different request.");
      return { caseId: data.caseId as string, commitmentIds: data.commitmentIds as string[] };
    };

    return this.db.runTransaction(async (tx) => {
      const previous = await tx.get(requestRef);
      if (previous.exists) return replay(previous.data()!);
      const [caseSnapshot, officerSnapshot, policy] = await tx.getAll(
        caseRef,
        this.db.collection("users").doc(normalised.proposedOwnerId),
        this.db.doc("system/policy"),
      );
      const caseRecord = this.requiredCase(caseSnapshot);
      if (caseRecord.coordinatorId !== actor.uid) throw new DomainError("permission-denied", "Only the named coordinator may add support to this case.");
      const existingCommitments = await tx.get(this.db.collection("commitments").where("caseId", "==", caseId));
      invariant(existingCommitments.size < 50, "A case may have at most 50 commitments.");
      const officer = officerSnapshot.data();
      if (!officerSnapshot.exists || officer?.active !== true || officer.role !== "officer" || officer.departmentId !== normalised.targetDepartmentId || officer.available === false) {
        throw new DomainError("failed-precondition", "The proposed officer is no longer available in the selected department.");
      }
      const timestamp = FieldValue.serverTimestamp();
      const policyData = policy.data();
      const maxRecoveryAttempts = policy.exists ? policyData?.maxRecoveryAttempts : 2;
      if (typeof maxRecoveryAttempts !== "number" || !Number.isInteger(maxRecoveryAttempts) || maxRecoveryAttempts < 0 || maxRecoveryAttempts > 5) {
        throw new DomainError("failed-precondition", "The recovery policy is invalid.");
      }
      tx.create(commitmentRef, {
        caseId,
        coordinatorId: actor.uid,
        currentOwnerId: actor.uid,
        proposedOwnerId: normalised.proposedOwnerId,
        targetDepartmentId: normalised.targetDepartmentId,
        supportInstructions: normalised.supportInstructions,
        studentLabel: normalised.studentLabel,
        state: "pending_response",
        responseDueAt,
        deliveryDueAt,
        recoveryAttempts: 0,
        maxRecoveryAttempts,
        attemptedOwnerIds: [normalised.proposedOwnerId],
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      tx.update(caseRef, { status: "open", updatedAt: timestamp });
      tx.set(this.db.collection("publicCases").doc(caseId), { studentId: caseRecord.studentId, stage: "support_in_progress", updatedAt: timestamp }, { merge: true });
      writeNotification(this.db, tx, normalised.proposedOwnerId, "commitment_proposed", caseId, commitmentRef.id);
      writeAudit(this.db, tx, { action: "commitment_created", actorId: actor.uid, caseId, commitmentId: commitmentRef.id, details: { targetDepartmentId: normalised.targetDepartmentId } });
      const result = { caseId, commitmentIds: [commitmentRef.id] };
      tx.create(requestRef, { requestHash, ...result, createdAt: timestamp });
      return result;
    });
  }

  async acceptCommitment(actor: Actor, commitmentId: string): Promise<void> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "officer");
    const ref = this.commitmentRef(commitmentId);
    await this.db.runTransaction(async (tx) => {
      const commitment = this.requiredCommitment(await tx.get(ref));
      requireDepartment(profile, commitment.targetDepartmentId);
      if (commitment.proposedOwnerId !== actor.uid) throw new DomainError("permission-denied", "Only the proposed officer may accept this commitment.");
      invariant(["pending_response", "reopened"].includes(commitment.state), "This commitment cannot be accepted in its current state; a negotiation must first be resolved by the coordinator.");
      // This is the only normal-path ownership transfer. It occurs atomically with acceptance.
      tx.update(ref, { currentOwnerId: actor.uid, state: "accepted", updatedAt: FieldValue.serverTimestamp() });
      writeAudit(this.db, tx, { action: "commitment_accepted", actorId: actor.uid, caseId: commitment.caseId, commitmentId });
      writeNotification(this.db, tx, commitment.coordinatorId, "commitment_accepted", commitment.caseId, commitmentId);
    });
  }

  async rejectCommitment(actor: Actor, commitmentId: string, reason: string): Promise<void> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "officer");
    const ref = this.commitmentRef(commitmentId);
    await this.db.runTransaction(async (tx) => {
      const commitment = this.requiredCommitment(await tx.get(ref));
      requireDepartment(profile, commitment.targetDepartmentId);
      if (commitment.proposedOwnerId !== actor.uid) throw new DomainError("permission-denied", "Only the proposed officer may reject this commitment.");
      invariant(["pending_response", "negotiating", "reopened"].includes(commitment.state), "This commitment cannot be rejected in its current state.");
      // Coordinator remains current owner; rejection never creates an ownership gap.
      tx.update(ref, { state: "rejected", rejectionReason: requireString(reason, "reason"), updatedAt: FieldValue.serverTimestamp() });
      writeAudit(this.db, tx, { action: "commitment_rejected", actorId: actor.uid, caseId: commitment.caseId, commitmentId });
      writeNotification(this.db, tx, commitment.coordinatorId, "commitment_rejected", commitment.caseId, commitmentId);
    });
  }

  async negotiateCommitment(actor: Actor, commitmentId: string, note: string, proposedResponseDueAt?: string, proposedDeliveryDueAt?: string): Promise<void> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "officer");
    const ref = this.commitmentRef(commitmentId);
    const current = await now(this.db);
    const policy = await getPolicy(this.db);
    await this.db.runTransaction(async (tx) => {
      const commitment = this.requiredCommitment(await tx.get(ref));
      requireDepartment(profile, commitment.targetDepartmentId);
      if (commitment.proposedOwnerId !== actor.uid) throw new DomainError("permission-denied", "Only the proposed officer may negotiate this commitment.");
      invariant(["pending_response", "reopened"].includes(commitment.state), "This commitment cannot be negotiated in its current state.");
      const responseDueAt = proposedResponseDueAt ? this.toTimestamp(proposedResponseDueAt, "proposedResponseDueAt") : commitment.responseDueAt;
      const deliveryDueAt = proposedDeliveryDueAt ? this.toTimestamp(proposedDeliveryDueAt, "proposedDeliveryDueAt") : commitment.deliveryDueAt;
      invariant(responseDueAt.toMillis() > current.toMillis(), "Proposed response deadline must be in the future.");
      invariant(responseDueAt.toMillis() < deliveryDueAt.toMillis(), "Proposed response deadline must precede delivery deadline.");
      tx.update(ref, {
        state: "negotiating",
        negotiationReviewAlertedAt: FieldValue.delete(),
        negotiationReviewDueAt: Timestamp.fromMillis(current.toMillis() + policy.responseWindowHours * 60 * 60 * 1000),
        negotiationNote: requireString(note, "note"),
        proposedResponseDueAt: responseDueAt,
        proposedDeliveryDueAt: deliveryDueAt,
        updatedAt: FieldValue.serverTimestamp(),
      });
      writeAudit(this.db, tx, { action: "commitment_negotiated", actorId: actor.uid, caseId: commitment.caseId, commitmentId });
      writeNotification(this.db, tx, commitment.coordinatorId, "commitment_negotiated", commitment.caseId, commitmentId);
    });
  }

  async resolveNegotiation(actor: Actor, commitmentId: string, decision: "approve" | "reject", note: string): Promise<void> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "coordinator");
    if (decision !== "approve" && decision !== "reject") throw new DomainError("invalid-argument", "decision must be approve or reject.");
    const decisionNote = requireString(note, "note");
    const current = await now(this.db);
    const responseWindowMs = (await getPolicy(this.db)).responseWindowHours * 60 * 60 * 1000;
    const ref = this.commitmentRef(commitmentId);
    await this.db.runTransaction(async (tx) => {
      const snapshot = await tx.get(ref);
      const commitment = this.requiredCommitment(snapshot);
      if (commitment.coordinatorId !== actor.uid) throw new DomainError("permission-denied", "Only the named coordinator may resolve this negotiation.");
      invariant(commitment.state === "negotiating", "This commitment has no pending negotiation.");
      const proposal = snapshot.data()!;
      let responseDueAt: Timestamp;
      let deliveryDueAt: Timestamp;
      if (decision === "approve") {
        invariant(proposal.proposedResponseDueAt instanceof Timestamp && proposal.proposedDeliveryDueAt instanceof Timestamp, "Negotiated deadlines are missing.");
        responseDueAt = proposal.proposedResponseDueAt;
        deliveryDueAt = proposal.proposedDeliveryDueAt;
        invariant(responseDueAt.toMillis() > current.toMillis() && deliveryDueAt.toMillis() > responseDueAt.toMillis(), "Negotiated deadlines have expired; reject the proposal and request new dates.");
      } else {
        // Give the officer time to accept or make another proposal if review took longer than expected.
        responseDueAt = Timestamp.fromMillis(Math.max(commitment.responseDueAt.toMillis(), current.toMillis() + responseWindowMs));
        deliveryDueAt = Timestamp.fromMillis(Math.max(commitment.deliveryDueAt.toMillis(), responseDueAt.toMillis() + responseWindowMs));
      }
      tx.update(ref, {
        state: "pending_response",
        responseDueAt,
        deliveryDueAt,
        proposedResponseDueAt: FieldValue.delete(),
        proposedDeliveryDueAt: FieldValue.delete(),
        negotiationDecision: decision,
        negotiationDecisionNote: decisionNote,
        updatedAt: FieldValue.serverTimestamp(),
      });
      writeAudit(this.db, tx, {
        action: `negotiation_${decision === "approve" ? "approved" : "rejected"}`,
        actorId: actor.uid,
        caseId: commitment.caseId,
        commitmentId,
        details: { responseDueAt, deliveryDueAt },
      });
      writeNotification(this.db, tx, commitment.proposedOwnerId, `negotiation_${decision === "approve" ? "approved" : "rejected"}`, commitment.caseId, commitmentId);
    });
  }

  async deliverSupport(actor: Actor, commitmentId: string, proof: string): Promise<void> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "officer");
    const ref = this.commitmentRef(commitmentId);
    const current = await now(this.db);
    const verificationWindowMs = (await getPolicy(this.db)).verificationGraceDays * 24 * 60 * 60 * 1000;
    await this.db.runTransaction(async (tx) => {
      const commitment = this.requiredCommitment(await tx.get(ref));
      requireDepartment(profile, commitment.targetDepartmentId);
      if (commitment.currentOwnerId !== actor.uid) throw new DomainError("permission-denied", "Only the current commitment owner can record delivery.");
      invariant(commitment.state === "accepted", "Only accepted commitments can be delivered.");
      const caseRecord = this.requiredCase(await tx.get(this.caseRef(commitment.caseId)));
      const allCommitments = await tx.get(this.db.collection("commitments").where("caseId", "==", commitment.caseId));
      tx.update(ref, {
        state: "awaiting_verification",
        deliveryProof: requireString(proof, "proof"),
        deliveredAt: current,
        verificationDueAt: Timestamp.fromMillis(current.toMillis() + verificationWindowMs),
        updatedAt: FieldValue.serverTimestamp(),
      });
      this.writeCaseProgress(tx, commitment.caseId, allCommitments.docs, commitmentId, "awaiting_verification");
      writeAudit(this.db, tx, { action: "support_delivered", actorId: actor.uid, caseId: commitment.caseId, commitmentId });
      writeNotification(this.db, tx, caseRecord.studentId, "support_ready_for_verification", commitment.caseId, commitmentId);
    });
  }

  async verifySupport(actor: Actor, commitmentId: string, outcome: "verified" | "partial" | "not_received"): Promise<void> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "student");
    const ref = this.commitmentRef(commitmentId);
    await this.db.runTransaction(async (tx) => {
      const commitment = this.requiredCommitment(await tx.get(ref));
      const caseRecord = this.requiredCase(await tx.get(this.caseRef(commitment.caseId)));
      if (caseRecord.studentId !== actor.uid) throw new DomainError("permission-denied", "Only the case student can verify support.");
      invariant(commitment.state === "awaiting_verification", "This commitment is not awaiting verification.");
      const allCommitments = await tx.get(this.db.collection("commitments").where("caseId", "==", commitment.caseId));
      if (outcome === "partial" || outcome === "not_received") {
        tx.update(ref, { state: "partial", studentResponse: outcome, updatedAt: FieldValue.serverTimestamp() });
        this.writeCaseProgress(tx, commitment.caseId, allCommitments.docs, commitmentId, "partial");
        writeAudit(this.db, tx, { action: outcome === "not_received" ? "support_not_received" : "support_partial", actorId: actor.uid, caseId: commitment.caseId, commitmentId, details: { outcome } });
        writeNotification(this.db, tx, commitment.coordinatorId, outcome === "not_received" ? "support_not_received" : "support_marked_partial", commitment.caseId, commitmentId);
        return;
      }
      tx.update(ref, { state: "verified", verifiedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      this.writeCaseProgress(tx, commitment.caseId, allCommitments.docs, commitmentId, "verified");
      writeAudit(this.db, tx, { action: "support_verified", actorId: actor.uid, caseId: commitment.caseId, commitmentId });
      writeNotification(this.db, tx, commitment.coordinatorId, "support_verified", commitment.caseId, commitmentId);
    });
  }

  async setStudentLabel(actor: Actor, commitmentId: string, value: string): Promise<void> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "coordinator");
    const label = requireString(value, "studentLabel");
    if (label.length > 120) throw new DomainError("invalid-argument", "studentLabel must not exceed 120 characters.");
    const ref = this.commitmentRef(commitmentId);
    await this.db.runTransaction(async (tx) => {
      const commitment = this.requiredCommitment(await tx.get(ref));
      if (commitment.coordinatorId !== actor.uid) throw new DomainError("permission-denied", "Only the named coordinator may change the student label.");
      if (commitment.studentLabel === label) return;
      const caseRecord = this.requiredCase(await tx.get(this.caseRef(commitment.caseId)));
      tx.update(ref, { studentLabel: label, updatedAt: FieldValue.serverTimestamp() });
      writeAudit(this.db, tx, { action: "student_label_updated", actorId: actor.uid, caseId: commitment.caseId, commitmentId, details: { studentLabel: label } });
      writeNotification(this.db, tx, caseRecord.studentId, "support_label_updated", commitment.caseId, commitmentId);
    });
  }

  async reopenCommitment(actor: Actor, commitmentId: string, note: string): Promise<void> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "coordinator");
    const ref = this.commitmentRef(commitmentId);
    const current = await now(this.db);
    const policy = await getPolicy(this.db);
    const responseWindowMs = policy.responseWindowHours * 60 * 60 * 1000;
    await this.db.runTransaction(async (tx) => {
      const commitment = this.requiredCommitment(await tx.get(ref));
      if (commitment.coordinatorId !== actor.uid) throw new DomainError("permission-denied", "Only the named coordinator may reopen this commitment.");
      invariant(["partial", "verified", "closed_unconfirmed"].includes(commitment.state), "Only partial, verified or closed-unconfirmed support may be reopened.");
      const reason = requireString(note, "note");
      const previousDelivery = {
        previousState: commitment.state,
        reason,
        ...(commitment.deliveryProof ? { deliveryProof: commitment.deliveryProof } : {}),
        ...(commitment.deliveredAt ? { deliveredAt: commitment.deliveredAt } : {}),
        ...(commitment.verifiedAt ? { verifiedAt: commitment.verifiedAt } : {}),
        ...(commitment.verificationDueAt ? { verificationDueAt: commitment.verificationDueAt } : {}),
      };
      // Reopening returns ownership to the coordinator until a fresh acceptance.
      tx.update(ref, {
        currentOwnerId: actor.uid,
        state: "reopened",
        reopenNote: reason,
        deliveryProof: FieldValue.delete(),
        deliveredAt: FieldValue.delete(),
        verifiedAt: FieldValue.delete(),
        verificationDueAt: FieldValue.delete(),
        studentResponse: FieldValue.delete(),
        responseDueAt: Timestamp.fromMillis(current.toMillis() + responseWindowMs),
        deliveryDueAt: Timestamp.fromMillis(Math.max(commitment.deliveryDueAt.toMillis(), current.toMillis() + 2 * responseWindowMs)),
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.update(this.caseRef(commitment.caseId), { status: "open", updatedAt: FieldValue.serverTimestamp() });
      tx.update(this.db.collection("publicCases").doc(commitment.caseId), { stage: "support_in_progress", updatedAt: FieldValue.serverTimestamp() });
      writeAudit(this.db, tx, { action: "commitment_reopened", actorId: actor.uid, caseId: commitment.caseId, commitmentId, details: previousDelivery });
      writeNotification(this.db, tx, commitment.proposedOwnerId, "commitment_reopened", commitment.caseId, commitmentId);
    });
  }

  async closeUnconfirmed(actor: Actor, commitmentId: string): Promise<void> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "coordinator");
    const current = await now(this.db);
    const ref = this.commitmentRef(commitmentId);
    await this.db.runTransaction(async (tx) => {
      const commitment = this.requiredCommitment(await tx.get(ref));
      if (commitment.coordinatorId !== actor.uid) throw new DomainError("permission-denied", "Only the named coordinator may close this commitment.");
      invariant(commitment.state === "awaiting_verification", "Only a delivered commitment can be closed unconfirmed.");
      invariant(Boolean(commitment.verificationDueAt) && commitment.verificationDueAt!.toMillis() <= current.toMillis(), "Verification grace period has not ended.");
      const allCommitments = await tx.get(this.db.collection("commitments").where("caseId", "==", commitment.caseId));
      tx.update(ref, { state: "closed_unconfirmed", updatedAt: FieldValue.serverTimestamp() });
      this.writeCaseProgress(tx, commitment.caseId, allCommitments.docs, commitmentId, "closed_unconfirmed");
      writeAudit(this.db, tx, { action: "support_closed_unconfirmed", actorId: actor.uid, caseId: commitment.caseId, commitmentId });
      writeNotification(this.db, tx, commitment.currentOwnerId, "support_closed_unconfirmed", commitment.caseId, commitmentId);
    });
  }

  async makeAuthorisedDecision(actor: Actor, input: AuthorisedDecisionInput): Promise<void> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "supervisor");
    const ref = this.commitmentRef(input.commitmentId);
    const current = await now(this.db);
    const responseWindowMs = (await getPolicy(this.db)).responseWindowHours * 60 * 60 * 1000;
    await this.db.runTransaction(async (tx) => {
      const commitment = this.requiredCommitment(await tx.get(ref));
      invariant(commitment.state === "requires_human_decision", "This commitment does not require an authorised decision.");
      const note = requireString(input.note, "note");
      if (input.decision === "reassign") {
        const newOwner = await this.userInTransaction(tx, requireString(input.newOwnerId, "newOwnerId"));
        if (newOwner.role !== "officer" || newOwner.departmentId !== commitment.targetDepartmentId || newOwner.available === false) {
          throw new DomainError("invalid-argument", "New owner must be an available officer in the target department.");
        }
        tx.update(ref, {
          proposedOwnerId: newOwner.id,
          state: "pending_response",
          responseDueAt: Timestamp.fromMillis(current.toMillis() + responseWindowMs),
          deliveryDueAt: Timestamp.fromMillis(Math.max(commitment.deliveryDueAt.toMillis(), current.toMillis() + 2 * responseWindowMs)),
          authorisedDecisionNote: note,
          updatedAt: FieldValue.serverTimestamp(),
        });
        writeNotification(this.db, tx, newOwner.id, "authorised_reassignment", commitment.caseId, input.commitmentId);
      } else {
        throw new DomainError("failed-precondition", "Undelivered support cannot be closed as unconfirmed; a coordinator may close delivered support after the verification grace period.");
      }
      writeAudit(this.db, tx, { action: "authorised_human_decision", actorId: actor.uid, caseId: commitment.caseId, commitmentId: input.commitmentId, details: { decision: input.decision } });
      writeNotification(this.db, tx, commitment.coordinatorId, "authorised_human_decision", commitment.caseId, input.commitmentId);
    });
  }

  async processRecovery(actor: Actor): Promise<Array<{ commitmentId: string; action: string }>> {
    const profile = await getProfile(this.db, actor);
    requireRole(profile, "supervisor");
    return this.processRecoverySystem();
  }

  async processRecoverySystem(): Promise<Array<{ commitmentId: string; action: string }>> {
    const current = await now(this.db);
    const policy = await getPolicy(this.db);
    const candidates = await this.db.collection("commitments").get();
    const results: Array<{ commitmentId: string; action: string }> = [];
    for (const snapshot of candidates.docs) {
      const commitment = { id: snapshot.id, ...snapshot.data() } as CommitmentRecord;
      if (!OPEN_STATES.includes(commitment.state)) continue;
      const decision = decideRecovery(commitment, current.toMillis(), true);
      if (decision.kind === "none") continue;
      const action = await this.recoverOne(snapshot.id, current, policy.responseWindowHours * 60 * 60 * 1000);
      if (action) results.push({ commitmentId: snapshot.id, action });
    }
    return results;
  }

  async getCase(actor: Actor, caseId: string): Promise<CaseView> {
    const profile = await getProfile(this.db, actor);
    const caseSnap = await this.caseRef(caseId).get();
    const caseRecord = this.requiredCase(caseSnap);
    const commitmentSnaps = await this.db.collection("commitments").where("caseId", "==", caseId).get();
    const commitments = commitmentSnaps.docs.map((snap) => ({ id: snap.id, ...snap.data() } as CommitmentRecord));
    if (profile.role === "supervisor" || (profile.role === "coordinator" && caseRecord.coordinatorId === actor.uid)) {
      return { case: caseRecord, commitments };
    }
    if (profile.role === "student" && caseRecord.studentId === actor.uid) {
      const coordinator = (await this.db.collection("users").doc(caseRecord.coordinatorId).get()).data();
      return {
        case: { id: caseRecord.id, status: caseRecord.status, ...(coordinator?.active && coordinator.role === "coordinator" && typeof coordinator.displayName === "string" ? { coordinatorName: coordinator.displayName } : {}) },
        commitments: commitments.map(({ id, state, studentLabel, responseDueAt, deliveryDueAt, verificationDueAt }) => {
          const nextUpdateAt = state === "accepted" ? deliveryDueAt : state === "awaiting_verification" ? verificationDueAt : ["pending_response", "reopened"].includes(state) ? responseDueAt : undefined;
          return { id, state, studentLabel: studentLabel || "Support request", ...(nextUpdateAt ? { nextUpdateAt } : {}) };
        }),
      };
    }
    if (profile.role === "officer" && profile.departmentId) {
      const assigned = commitments.filter((commitment) =>
        commitment.targetDepartmentId === profile.departmentId &&
        (commitment.currentOwnerId === actor.uid || commitment.proposedOwnerId === actor.uid),
      );
      if (assigned.length > 0) {
        return {
          case: { id: caseRecord.id, studentId: caseRecord.studentId, status: caseRecord.status },
          commitments: assigned.map((commitment) => ({
            id: commitment.id,
            ...(commitment.recoveryAttempts || commitment.authorisedDecisionNote ? { handover: true } : {}),
            caseId: commitment.caseId,
            coordinatorId: commitment.coordinatorId,
            currentOwnerId: commitment.currentOwnerId,
            proposedOwnerId: commitment.proposedOwnerId,
            targetDepartmentId: commitment.targetDepartmentId,
            ...(commitment.supportInstructions ? { supportInstructions: commitment.supportInstructions } : {}),
            ...(commitment.studentLabel ? { studentLabel: commitment.studentLabel } : {}),
            ...(commitment.negotiationDecision ? { negotiationDecision: commitment.negotiationDecision } : {}),
            ...(commitment.negotiationDecisionNote ? { negotiationDecisionNote: commitment.negotiationDecisionNote } : {}),
            state: commitment.state,
            responseDueAt: commitment.responseDueAt,
            deliveryDueAt: commitment.deliveryDueAt,
            ...(commitment.verificationDueAt ? { verificationDueAt: commitment.verificationDueAt } : {}),
          })),
        };
      }
    }
    throw new DomainError("permission-denied", "You are not allowed to view this case.");
  }

  async listNotifications(actor: Actor, limit?: unknown, cursor?: unknown): Promise<{ notifications: Array<Record<string, unknown>>; nextCursor: string | null }> {
    await getProfile(this.db, actor);
    const size = limit === undefined ? 20 : typeof limit === "string" && /^\d+$/.test(limit) ? Number(limit) : limit;
    if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > 50) throw new DomainError("invalid-argument", "limit must be an integer between 1 and 50.");
    let query = this.db.collection("notifications").where("recipientId", "==", actor.uid).orderBy("createdAt", "desc").orderBy(FieldPath.documentId(), "asc");
    if (cursor !== undefined) {
      const id = requireString(cursor, "cursor");
      if (Buffer.byteLength(id, "utf8") > 1500 || id.includes("/") || id === "." || id === "..") throw new DomainError("invalid-argument", "cursor must be a notification ID.");
      const cursorDoc = await this.db.collection("notifications").doc(id).get();
      if (!cursorDoc.exists || cursorDoc.data()?.recipientId !== actor.uid) throw new DomainError("invalid-argument", "cursor must identify one of your notifications.");
      query = query.startAfter(cursorDoc);
    }
    const snapshots = await query.limit(size + 1).get();
    const page = snapshots.docs.slice(0, size);
    return {
      notifications: page.map((snap) => ({ id: snap.id, ...snap.data() })),
      nextCursor: snapshots.size > size ? page[page.length - 1].id : null,
    };
  }

  private async recoverOne(commitmentId: string, current: Timestamp, responseWindowMs: number): Promise<string | undefined> {
    const ref = this.commitmentRef(commitmentId);
    return this.db.runTransaction(async (tx) => {
      const commitment = this.requiredCommitment(await tx.get(ref));
      const users = await tx.get(this.db.collection("users"));
      const profiles = users.docs.map((snap) => ({ id: snap.id, ...snap.data() } as UserProfile));
      const freshBackups = profiles
        .filter((user) => user.active && user.available !== false && user.role === "officer" && user.departmentId === commitment.targetDepartmentId && user.id !== commitment.proposedOwnerId && user.id !== commitment.currentOwnerId && !(commitment.attemptedOwnerIds ?? []).includes(user.id))
        .sort((a, b) => a.id.localeCompare(b.id));
      const decision = decideRecovery(commitment, current.toMillis(), freshBackups.length > 0);
      if (decision.kind === "none") return undefined;
      if (decision.kind === "review_negotiation") {
        tx.update(ref, { negotiationReviewAlertedAt: current, lastRecoveryReason: decision.reason, updatedAt: FieldValue.serverTimestamp() });
        writeAudit(this.db, tx, { action: "negotiation_review_overdue", actorId: "system", caseId: commitment.caseId, commitmentId, details: { reason: decision.reason } });
        writeNotification(this.db, tx, commitment.coordinatorId, "negotiation_review_overdue", commitment.caseId, commitmentId);
        profiles.filter((user) => user.active && user.role === "supervisor").forEach((supervisor) =>
          writeNotification(this.db, tx, supervisor.id, "negotiation_review_overdue", commitment.caseId, commitmentId),
        );
        return "negotiation_review_required";
      }
      if (decision.kind === "assign_backup") {
        const backup = freshBackups[0];
        tx.update(ref, {
          proposedOwnerId: backup.id,
          state: "pending_response",
          responseDueAt: Timestamp.fromMillis(current.toMillis() + responseWindowMs),
          deliveryDueAt: Timestamp.fromMillis(Math.max(commitment.deliveryDueAt.toMillis(), current.toMillis() + 2 * responseWindowMs)),
          recoveryAttempts: commitment.recoveryAttempts + 1,
          attemptedOwnerIds: [...new Set([...(commitment.attemptedOwnerIds ?? [commitment.proposedOwnerId]), backup.id])],
          lastRecoveryReason: decision.reason,
          updatedAt: FieldValue.serverTimestamp(),
        });
        writeAudit(this.db, tx, { action: "recovery_backup_assigned", actorId: "system", caseId: commitment.caseId, commitmentId, details: { reason: decision.reason, backupId: backup.id } });
        writeNotification(this.db, tx, backup.id, "recovery_assignment", commitment.caseId, commitmentId);
        writeNotification(this.db, tx, commitment.coordinatorId, "recovery_assignment", commitment.caseId, commitmentId);
        return "backup_assigned";
      }
      tx.update(ref, {
        state: "requires_human_decision",
        lastRecoveryReason: decision.reason,
        updatedAt: FieldValue.serverTimestamp(),
      });
      writeAudit(this.db, tx, { action: "recovery_requires_human_decision", actorId: "system", caseId: commitment.caseId, commitmentId, details: { reason: decision.reason } });
      writeNotification(this.db, tx, commitment.coordinatorId, "human_decision_required", commitment.caseId, commitmentId);
      profiles.filter((user) => user.active && user.role === "supervisor").forEach((supervisor) =>
        writeNotification(this.db, tx, supervisor.id, "human_decision_required", commitment.caseId, commitmentId),
      );
      return "human_decision_required";
    });
  }

  private commitmentRef(id: string) { return this.db.collection("commitments").doc(requireString(id, "commitmentId")); }
  private caseRef(id: string) { return this.db.collection("cases").doc(requireString(id, "caseId")); }

  private writeCaseProgress(tx: Transaction, caseId: string, snapshots: DocumentSnapshot[], changedId: string, state: CommitmentState): void {
    const progress = caseProgress(snapshots.map((snapshot) => snapshot.id === changedId ? state : (snapshot.data() as CommitmentRecord).state));
    tx.update(this.caseRef(caseId), { status: progress.status, updatedAt: FieldValue.serverTimestamp() });
    tx.update(this.db.collection("publicCases").doc(caseId), { stage: progress.stage, updatedAt: FieldValue.serverTimestamp() });
  }

  private requiredCommitment(snapshot: DocumentSnapshot): CommitmentRecord {
    if (!snapshot.exists) throw new DomainError("not-found", "Commitment not found.");
    return { id: snapshot.id, ...snapshot.data() } as CommitmentRecord;
  }

  private requiredCase(snapshot: DocumentSnapshot): CaseRecord {
    if (!snapshot.exists) throw new DomainError("not-found", "Case not found.");
    return { id: snapshot.id, ...snapshot.data() } as CaseRecord;
  }

  private async user(id: string): Promise<UserProfile> {
    const snapshot = await this.db.collection("users").doc(requireString(id, "userId")).get();
    if (!snapshot.exists) throw new DomainError("not-found", "User not found.");
    const user = { id: snapshot.id, ...snapshot.data() } as UserProfile;
    if (!user.active) throw new DomainError("failed-precondition", "User is inactive.");
    return user;
  }

  private async userInTransaction(tx: Transaction, id: string): Promise<UserProfile> {
    const snapshot = await tx.get(this.db.collection("users").doc(id));
    if (!snapshot.exists) throw new DomainError("not-found", "User not found.");
    const user = { id: snapshot.id, ...snapshot.data() } as UserProfile;
    if (!user.active) throw new DomainError("failed-precondition", "User is inactive.");
    return user;
  }

  private toTimestamp(value: string, field: string): Timestamp {
    const date = new Date(requireString(value, field));
    if (Number.isNaN(date.getTime())) throw new DomainError("invalid-argument", `${field} must be a valid ISO timestamp.`);
    return Timestamp.fromDate(date);
  }
}
