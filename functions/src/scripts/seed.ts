import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import type { Role } from "../types.js";
import { assertDemoEnvironment, DEMO_PROJECT_ID } from "./seedSafety.js";

// Validate both emulator targets before even initializing the Admin SDK.
assertDemoEnvironment(process.env);
initializeApp({ projectId: DEMO_PROJECT_ID });
const db = getFirestore();
const auth = getAuth();

type SeedUser = {
  id: string;
  email: string;
  password: string;
  displayName: string;
  role: Role;
  departmentId?: string;
  available?: boolean;
  active: boolean;
};

const users: SeedUser[] = [
  { id: "student-aarav", email: "aarav.student@demo.local", password: "DemoPass123!", displayName: "Aarav Student", role: "student", active: true },
  { id: "coordinator-ada", email: "ada.coordinator@demo.local", password: "DemoPass123!", displayName: "Ada Coordinator", role: "coordinator", active: true },
  { id: "officer-counselling-ria", email: "ria.counselling@demo.local", password: "DemoPass123!", displayName: "Ria Counselling", role: "officer", departmentId: "counselling", active: true, available: true },
  { id: "officer-counselling-sam", email: "sam.counselling@demo.local", password: "DemoPass123!", displayName: "Sam Counselling", role: "officer", departmentId: "counselling", active: true, available: true },
  { id: "officer-academic-lee", email: "lee.academic@demo.local", password: "DemoPass123!", displayName: "Lee Academic", role: "officer", departmentId: "academic", active: true, available: true },
  { id: "supervisor-noor", email: "noor.supervisor@demo.local", password: "DemoPass123!", displayName: "Noor Supervisor", role: "supervisor", active: true },
] ;

async function ensureAuthUser(user: (typeof users)[number]) {
  try {
    await auth.createUser({ uid: user.id, email: user.email, password: user.password, displayName: user.displayName });
  } catch (error: unknown) {
    if (!(process.env.CARERELAY_ALLOW_DEMO_RESET === "1" && typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "auth/uid-already-exists")) throw error;
  }
  await auth.setCustomUserClaims(user.id, { role: user.role, ...(user.departmentId ? { departmentId: user.departmentId } : {}) });
}

const walkthrough = [
  { id: "demo-academic-overdue", label: "Coursework extension", department: "academic", officer: "officer-academic-lee", state: "pending_response", responseHours: -2, deliveryHours: 48 },
  { id: "demo-sam-handover", label: "Wellbeing check-in", department: "counselling", officer: "officer-counselling-sam", state: "pending_response", responseHours: 24, deliveryHours: 72, backup: true },
  { id: "demo-delivered", label: "Study planning session", department: "academic", officer: "officer-academic-lee", state: "awaiting_verification", responseHours: -72, deliveryHours: -48, verificationHours: 72 },
  { id: "demo-close-unconfirmed", label: "Study materials", department: "academic", officer: "officer-academic-lee", state: "awaiting_verification", responseHours: -260, deliveryHours: -240, verificationHours: -24 },
  { id: "demo-human-review", label: "Exam access follow-up", department: "academic", officer: "officer-academic-lee", state: "requires_human_decision", responseHours: -48, deliveryHours: -24 },
];

async function seed(): Promise<void> {
  const resetRequested = process.env.CARERELAY_ALLOW_DEMO_RESET === "1";
  const documentPaths = [
    ...users.map((user) => `users/${user.id}`),
    "system/clock", "system/policy", "cases/demo-case-aarav", "publicCases/demo-case-aarav",
    "commitments/demo-commitment-counselling", "notifications/demo-notification-ria",
    ...walkthrough.flatMap(({ id }) => ["commitments/" + id, "notifications/" + id]),
  ];
  if (!resetRequested) {
    // Check both stores before changing either. A second run must not silently
    // reset case progress, clock, profiles, or claims.
    const existingDocs = await db.getAll(...documentPaths.map((path) => db.doc(path)));
    const existingAuth = await auth.getUsers(users.map((user) => ({ uid: user.id })));
    if (existingDocs.some((doc) => doc.exists) || existingAuth.users.length > 0) {
      throw new Error("Refusing to seed: demo records already exist. To intentionally reset only the fixed demo records, set CARERELAY_ALLOW_DEMO_RESET=1 for this command; see README.");
    }
  }
  for (const user of users) await ensureAuthUser(user);

  const base = Timestamp.fromDate(new Date("2026-01-15T09:00:00.000Z"));
  const batch = db.batch();
  // create() prevents an accidental overwrite if another writer wins a race
  // after the preflight. set() is reserved for the explicit reset option.
  const put = (path: string, data: FirebaseFirestore.DocumentData): void => {
    if (resetRequested) batch.set(db.doc(path), data);
    else batch.create(db.doc(path), data);
  };
  for (const user of users) {
    const { id, email: _email, password: _password, ...profile } = user;
    put(`users/${id}`, profile);
  }
  put("system/clock", { controlledNow: base, updatedAt: FieldValue.serverTimestamp() });
  put("system/policy", {
    maxRecoveryAttempts: 2,
    responseWindowHours: 24,
    verificationGraceDays: 7,
    note: "Synthetic local-demo policy. Production policy changes require authorised governance.",
  });
  if (process.env.CARERELAY_SEED_ACCOUNTS_ONLY === "1") {
    await batch.commit();
    console.log("Seeded CareRelay demo accounts, policy, and clock. No sample cases or commitments were created.");
    return;
  }
  put("cases/demo-case-aarav", {
    studentId: "student-aarav",
    coordinatorId: "coordinator-ada",
    title: "Exam pressure and wellbeing support",
    summary: "Synthetic demonstration case. Share only necessary information with each department.",
    status: "open",
    createdAt: base,
    updatedAt: base,
  });
  put("publicCases/demo-case-aarav", { studentId: "student-aarav", stage: "support_in_progress", updatedAt: base });
  put("commitments/demo-commitment-counselling", {
    caseId: "demo-case-aarav",
    coordinatorId: "coordinator-ada",
    currentOwnerId: "coordinator-ada",
    proposedOwnerId: "officer-counselling-ria",
    targetDepartmentId: "counselling",
    studentLabel: "Counselling appointment",
    supportInstructions: "Arrange a counselling appointment.",
    state: "pending_response",
    responseDueAt: Timestamp.fromDate(new Date("2026-01-16T09:00:00.000Z")),
    deliveryDueAt: Timestamp.fromDate(new Date("2026-01-20T09:00:00.000Z")),
    recoveryAttempts: 0,
    maxRecoveryAttempts: 2,
    attemptedOwnerIds: ["officer-counselling-ria"],
    createdAt: base,
    updatedAt: base,
  });
  put("notifications/demo-notification-ria", {
    recipientId: "officer-counselling-ria",
    type: "commitment_proposed",
    caseId: "demo-case-aarav",
    commitmentId: "demo-commitment-counselling",
    readAt: null,
    createdAt: base,
  });
  const atHour = (hours: number) => Timestamp.fromMillis(base.toMillis() + hours * 3600_000);
  for (const item of walkthrough) {
    const delivered = item.state === "awaiting_verification";
    const humanReview = item.state === "requires_human_decision";
    put("commitments/" + item.id, {
      caseId: "demo-case-aarav", coordinatorId: "coordinator-ada",
      currentOwnerId: delivered ? item.officer : "coordinator-ada",
      proposedOwnerId: item.officer, targetDepartmentId: item.department,
      studentLabel: item.label, supportInstructions: "Synthetic demo support: " + item.label,
      state: item.state, responseDueAt: atHour(item.responseHours), deliveryDueAt: atHour(item.deliveryHours),
      recoveryAttempts: item.backup ? 1 : humanReview ? 2 : 0, maxRecoveryAttempts: 2,
      attemptedOwnerIds: item.backup ? ["officer-counselling-ria", item.officer] : [item.officer],
      ...(item.backup || humanReview ? { lastRecoveryReason: "response_overdue" } : {}),
      ...(item.verificationHours !== undefined ? { verificationDueAt: atHour(item.verificationHours), deliveredAt: atHour(item.deliveryHours), deliveryProof: "Synthetic delivery record." } : {}),
      createdAt: atHour(Math.min(-1, item.responseHours - 24)), updatedAt: base,
    });
    put("notifications/" + item.id, {
      recipientId: delivered ? "student-aarav" : humanReview ? "supervisor-noor" : item.officer,
      type: delivered ? "support_ready_for_verification" : humanReview ? "human_decision_required" : item.backup ? "recovery_assignment" : "commitment_proposed",
      caseId: "demo-case-aarav", commitmentId: item.id, readAt: null, createdAt: base,
    });
  }
  await batch.commit();
  console.log("Seeded CareRelay demo users, policy, clock, case, commitment, and notification.");
}

void seed().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Demo seed failed.");
  process.exitCode = 1;
});
