import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { CareRelayService } from "../service.js";
import { assertDemoEnvironment, DEMO_PROJECT_ID } from "./seedSafety.js";

// Fail closed before initializing Firebase. This helper never targets a cloud project.
assertDemoEnvironment(process.env);
const app = initializeApp({ projectId: DEMO_PROJECT_ID });
const db = getFirestore(app);
const service = new CareRelayService(db);
const intervalMs = 15_000;
let stopped = false;
let running = false;
let timer: NodeJS.Timeout | undefined;

async function cleanup(): Promise<void> {
  await deleteApp(app);
}

async function tick(): Promise<void> {
  if (stopped) return;
  running = true;
  try {
    const results = await service.processRecoverySystem();
    await db.doc("system/localRecoveryWatcher").set({ lastSuccessAt: Date.now() });
    if (results.length) console.log(`Local recovery handled ${results.length} commitment(s).`);
  } catch {
    console.error("Local recovery check failed. Ensure the Firestore emulator is running; retrying shortly.");
  } finally {
    running = false;
    if (stopped) await cleanup();
    else timer = setTimeout(() => void tick(), intervalMs);
  }
}

function stop(): void {
  if (stopped) return;
  stopped = true;
  if (timer) clearTimeout(timer);
  if (!running) void cleanup();
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
console.log("Local recovery watcher started. CareRelay is at http://127.0.0.1:5000 when Hosting is running.");
void tick();
