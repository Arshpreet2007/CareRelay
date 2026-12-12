import type { Timestamp } from "firebase-admin/firestore";

export type Role = "student" | "coordinator" | "officer" | "supervisor";
export type CommitmentState =
  | "pending_response"
  | "accepted"
  | "negotiating"
  | "rejected"
  | "delivered"
  | "awaiting_verification"
  | "verified"
  | "partial"
  | "reopened"
  | "closed_unconfirmed"
  | "requires_human_decision";

export type CaseStatus = "open" | "awaiting_verification" | "closed" | "closed_unconfirmed";

export interface UserProfile {
  id: string;
  role: Role;
  displayName: string;
  departmentId?: string;
  active: boolean;
  available?: boolean;
}

export interface CaseRecord {
  id: string;
  studentId: string;
  coordinatorId: string;
  title: string;
  summary: string;
  status: CaseStatus;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface CommitmentRecord {
  id: string;
  caseId: string;
  coordinatorId: string;
  currentOwnerId: string;
  proposedOwnerId: string;
  targetDepartmentId: string;
  supportInstructions?: string;
  studentLabel?: string;
  state: CommitmentState;
  responseDueAt: Timestamp;
  deliveryDueAt: Timestamp;
  verificationDueAt?: Timestamp;
  recoveryAttempts: number;
  maxRecoveryAttempts: number;
  attemptedOwnerIds?: string[];
  negotiationNote?: string;
  negotiationDecision?: "approve" | "reject";
  negotiationDecisionNote?: string;
  authorisedDecisionNote?: string;
  studentResponse?: "partial" | "not_received";
  deliveryProof?: string;
  deliveredAt?: Timestamp;
  verifiedAt?: Timestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// Public API responses are allowlists. Never serialize raw Firestore data to
// an officer or student: new private fields must not become visible by default.
export interface OfficerCommitmentView {
  handover?: boolean;
  id: string;
  caseId: string;
  coordinatorId: string;
  currentOwnerId: string;
  proposedOwnerId: string;
  targetDepartmentId: string;
  supportInstructions?: string;
  studentLabel?: string;
  negotiationDecision?: "approve" | "reject";
  negotiationDecisionNote?: string;
  state: CommitmentState;
  responseDueAt: Timestamp;
  deliveryDueAt: Timestamp;
  verificationDueAt?: Timestamp;
}

export type CaseView =
  | { case: CaseRecord; commitments: CommitmentRecord[] }
  | { case: Pick<CaseRecord, "id" | "studentId" | "status">; commitments: OfficerCommitmentView[] }
  | { case: Pick<CaseRecord, "id" | "status"> & { coordinatorName?: string }; commitments: Array<Pick<CommitmentRecord, "id" | "state"> & { studentLabel: string; nextUpdateAt?: Timestamp }> };

export interface AuditRecord {
  action: string;
  actorId: string;
  caseId: string;
  commitmentId?: string;
  at: Timestamp;
  details: Record<string, unknown>;
}

export interface Actor {
  uid: string;
}

export interface CreateCaseInput {
  studentId: string;
  title: string;
  summary: string;
  commitments: Array<{
    proposedOwnerId: string;
    targetDepartmentId: string;
    supportInstructions: string;
    studentLabel?: string;
    responseDueAt: string;
    deliveryDueAt: string;
  }>;
}

export interface AuthorisedDecisionInput {
  commitmentId: string;
  decision: "reassign" | "close_unconfirmed";
  newOwnerId?: string;
  note: string;
}
