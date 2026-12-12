import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Rules tests must run through firebase emulators:exec.");

let environment: RulesTestEnvironment;
const rulePath = existsSync(resolve(process.cwd(), "firestore.rules"))
  ? resolve(process.cwd(), "firestore.rules")
  : resolve(process.cwd(), "..", "firestore.rules");

before(async () => {
  const emulatorAddress = process.env.FIRESTORE_EMULATOR_HOST!;
  const separator = emulatorAddress.lastIndexOf(":");
  const host = emulatorAddress.slice(0, separator);
  const port = Number(emulatorAddress.slice(separator + 1));
  if (separator < 1 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid FIRESTORE_EMULATOR_HOST.");
  environment = await initializeTestEnvironment({
    projectId: "care-relay-demo",
    firestore: { host, port, rules: readFileSync(rulePath, "utf8") },
  });
});

beforeEach(async () => {
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "users/student"), { displayName: "Student", role: "student", active: true });
    await setDoc(doc(db, "users/officer"), { displayName: "Officer", role: "officer", active: true, departmentId: "counselling" });
    await setDoc(doc(db, "cases/private-case"), { summary: "Highly sensitive detail", studentId: "student" });
    await setDoc(doc(db, "supportIntake/private-request"), { description: "Synthetic private request", studentId: "student" });
    await setDoc(doc(db, "intakeAudits/private-audit"), { intakeId: "private-request", action: "intake_submitted" });
    await setDoc(doc(db, "publicCases/private-case"), { studentId: "student", stage: "support_in_progress" });
  });
});

after(async () => {
  await environment.cleanup();
});

test("rules allow only the matching user profile to be read", async () => {
  await assertSucceeds(getDoc(doc(environment.authenticatedContext("student").firestore(), "users/student")));
  await assertFails(getDoc(doc(environment.authenticatedContext("officer").firestore(), "users/student")));
});

test("rules block direct operational-record access and writes", async () => {
  const studentDb = environment.authenticatedContext("student").firestore();
  await assertFails(getDoc(doc(studentDb, "cases/private-case")));
  await assertFails(setDoc(doc(studentDb, "commitments/injected"), { state: "accepted" }));
  await assertFails(getDoc(doc(studentDb, "supportIntake/private-request")));
  await assertFails(getDoc(doc(studentDb, "intakeAudits/private-audit")));
  await assertFails(setDoc(doc(studentDb, "supportIntake/private-request"), { status: "case_opened" }));
});

test("student-safe projection is available only to the case student", async () => {
  const studentSnap = await assertSucceeds(getDoc(doc(environment.authenticatedContext("student").firestore(), "publicCases/private-case")));
  assert.deepEqual(studentSnap.data(), { studentId: "student", stage: "support_in_progress" });
  await assertFails(getDoc(doc(environment.authenticatedContext("officer").firestore(), "publicCases/private-case")));
});

test("inactive and missing profiles cannot read direct student projections or their own profile", async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "users/student"), { displayName: "Student", role: "student", active: false });
    await setDoc(doc(db, "publicCases/missing-profile"), { studentId: "missing", stage: "support_in_progress" });
    await setDoc(doc(db, "publicCases/officer-case"), { studentId: "officer", stage: "support_in_progress" });
  });
  const inactiveDb = environment.authenticatedContext("student").firestore();
  await assertFails(getDoc(doc(inactiveDb, "users/student")));
  await assertFails(getDoc(doc(inactiveDb, "publicCases/private-case")));
  await assertFails(getDoc(doc(environment.authenticatedContext("missing").firestore(), "publicCases/missing-profile")));
  await assertFails(getDoc(doc(environment.authenticatedContext("officer").firestore(), "publicCases/officer-case")));
  await assertFails(getDoc(doc(environment.unauthenticatedContext().firestore(), "publicCases/private-case")));
});
