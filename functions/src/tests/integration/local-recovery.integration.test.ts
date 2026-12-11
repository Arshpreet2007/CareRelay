import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Local recovery tests require an isolated Firestore emulator.");

test("local watcher automatically recovers work created after startup", { timeout: 35000 }, async () => {
  const app = initializeApp({ projectId: "care-relay-demo" }, `watch-${randomUUID()}`);
  const db = getFirestore(app);
  const prefix = `watch-${randomUUID()}`;
  const coordinator = `${prefix}-coordinator`;
  const originalOfficer = `${prefix}-officer`;
  const backup = `${prefix}-backup`;
  const caseId = `${prefix}-case`;
  const commitmentId = `${prefix}-commitment`;
  const originalClock = await db.doc("system/clock").get();
  const timestamp = Timestamp.fromDate(new Date("2026-01-15T09:00:00.000Z"));
  const batch = db.batch();
  batch.set(db.doc("system/clock"), { controlledNow: timestamp });
  batch.set(db.collection("users").doc(coordinator), { role: "coordinator", active: true, displayName: "Synthetic coordinator" });
  batch.set(db.collection("users").doc(originalOfficer), { role: "officer", active: true, departmentId: prefix, displayName: "Synthetic officer" });
  batch.set(db.collection("users").doc(backup), { role: "officer", active: true, departmentId: prefix, displayName: "Synthetic backup" });
  await batch.commit();

  const watcher = spawn(process.execPath, [join(__dirname, "../../scripts/local-recovery.js")], {
    env: { ...process.env, GCLOUD_PROJECT: "care-relay-demo", GOOGLE_CLOUD_PROJECT: "care-relay-demo", FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:19099" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  watcher.stdout.on("data", (data: Buffer) => { stdout += data.toString(); });
  let stderr = "";
  watcher.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  try {
    for (let i = 0; i < 100 && !stdout.includes("watcher started"); i++) await delay(100);
    assert.match(stdout, /watcher started/, stderr);
    // Let the initial check finish, then add work. A later scheduled tick must pick it up.
    await delay(1500);
    await db.collection("commitments").doc(commitmentId).set({
      caseId, coordinatorId: coordinator, currentOwnerId: coordinator, proposedOwnerId: originalOfficer,
      targetDepartmentId: prefix, state: "rejected", responseDueAt: timestamp,
      deliveryDueAt: Timestamp.fromMillis(timestamp.toMillis() + 2 * 24 * 60 * 60 * 1000),
      recoveryAttempts: 0, maxRecoveryAttempts: 2, attemptedOwnerIds: [originalOfficer],
    });
    let recovered = false;
    for (let i = 0; i < 200; i++) {
      const data = (await db.collection("commitments").doc(commitmentId).get()).data();
      if (data?.proposedOwnerId === backup && data.state === "pending_response") { recovered = true; break; }
      await delay(100);
    }
    assert.ok(recovered, `Scheduled recovery did not run. stderr: ${stderr}`);
    const record = (await db.collection("commitments").doc(commitmentId).get()).data()!;
    assert.equal(record.currentOwnerId, coordinator);
  } finally {
    if (watcher.exitCode === null) {
      watcher.kill();
      await Promise.race([once(watcher, "exit"), delay(3000)]);
    }
    const cleanup = db.batch();
    for (const collection of ["audits", "notifications"]) {
      const records = await db.collection(collection).where("caseId", "==", caseId).get();
      records.docs.forEach((record) => cleanup.delete(record.ref));
    }
    for (const id of [coordinator, originalOfficer, backup]) cleanup.delete(db.collection("users").doc(id));
    cleanup.delete(db.collection("commitments").doc(commitmentId));
    if (originalClock.exists) cleanup.set(db.doc("system/clock"), originalClock.data()!);
    else cleanup.delete(db.doc("system/clock"));
    await cleanup.commit();
    await deleteApp(app);
  }
});
