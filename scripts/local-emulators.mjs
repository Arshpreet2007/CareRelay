import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const project = "care-relay-demo";
const host = "127.0.0.1";
const localDir = join(root, ".firebase");
const statePath = join(localDir, "carerelay-session.json");

async function listen(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, resolve);
  });
  return server;
}

const close = (server) => new Promise((resolve) => server.close(resolve));
const unavailable = (error) => ["EADDRINUSE", "EACCES"].includes(error.code);

async function reserveFirestore(port, websocketPort) {
  const sockets = [];
  try {
    for (const preferred of [port, websocketPort]) {
      try {
        sockets.push(await listen(preferred));
      } catch (error) {
        if (!unavailable(error)) throw error;
        sockets.push(await listen(0));
      }
    }
    return sockets.map((server) => server.address().port);
  } finally {
    await Promise.all(sockets.map(close));
  }
}

async function getSession() {
  try {
    return JSON.parse(await readFile(statePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function isRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function run(args, env = process.env) {
  const child = spawn(process.execPath, args, { cwd: root, stdio: "inherit", env });
  const forward = (signal) => {
    // Ctrl+C is already sent to the whole console group on Windows.
    if (process.platform !== "win32" || signal !== "SIGINT") child.kill(signal);
  };
  const interrupt = () => forward("SIGINT");
  const terminate = () => forward("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 1)));
  }).finally(() => {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  });
}

async function start() {
  const previous = await getSession();
  if (previous && isRunning(previous.pid)) {
    throw new Error("CareRelay is already starting or running from this folder. Use its existing terminal, or stop it with Ctrl+C before restarting.");
  }
  const config = JSON.parse(await readFile(join(root, "firebase.json"), "utf8"));
  const emulators = config.emulators;
  for (const [name, port] of Object.entries({
    Hosting: emulators.hosting.port, Functions: emulators.functions.port, Auth: emulators.auth.port,
    "Emulator UI": emulators.ui.port, Hub: emulators.hub?.port ?? 4400, Logging: emulators.logging?.port ?? 4500,
  })) {
    try {
      await close(await listen(port));
    } catch (error) {
      if (!unavailable(error)) throw error;
      throw new Error(`${name} port ${port} is unavailable. Close the emulator or application using that port and rerun npm run emulators.`);
    }
  }
  const preferred = emulators.firestore.port;
  const [port, websocketPort] = await reserveFirestore(preferred, emulators.firestore.websocketPort ?? 9150);
  Object.assign(emulators.firestore, { host, port, websocketPort });
  const id = randomUUID();
  const session = { id, pid: process.pid, firestorePort: port, authPort: emulators.auth.port, ready: false };
  const configPath = join(root, `firebase.emulators.${id}.local`);
  await mkdir(localDir, { recursive: true });
  try {
    await writeFile(configPath, JSON.stringify(config, null, 2), { flag: "wx" });
    await writeFile(statePath, JSON.stringify(session));
    console.log(port === preferred ? `CareRelay Firestore port: ${port}.` : `Firestore port ${preferred} is unavailable. Using ${port} for this session.`);
    return await run([
      require.resolve("firebase-tools/lib/bin/firebase.js"), "emulators:exec", "--ui",
      "--project", project, "--config", configPath, "node scripts/local-emulators.mjs ready",
    ], { ...process.env, CARERELAY_LOCAL_SESSION: id });
  } finally {
    if ((await getSession())?.id === id) await rm(statePath, { force: true });
    await rm(configPath, { force: true });
  }
}

function localEnv(session) {
  const validPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535;
  if (!validPort(session.firestorePort) || !validPort(session.authPort)) throw new Error("Invalid emulator session. Restart npm run emulators.");
  return {
    ...process.env, GCLOUD_PROJECT: project,
    FIRESTORE_EMULATOR_HOST: `${host}:${session.firestorePort}`,
    FIREBASE_AUTH_EMULATOR_HOST: `${host}:${session.authPort}`,
  };
}

async function useSession(command) {
  const session = await getSession();
  if (!session || !isRunning(session.pid)) throw new Error("Start npm run emulators in another terminal first.");
  const env = localEnv(session);
  if (command === "ready") {
    if (session.id !== process.env.CARERELAY_LOCAL_SESSION ||
        process.env.GCLOUD_PROJECT !== project ||
        env.FIRESTORE_EMULATOR_HOST !== process.env.FIRESTORE_EMULATOR_HOST ||
        env.FIREBASE_AUTH_EMULATOR_HOST !== process.env.FIREBASE_AUTH_EMULATOR_HOST) {
      throw new Error("Firebase reported different emulator settings. Restart npm run emulators.");
    }
    await writeFile(statePath, JSON.stringify({ ...session, ready: true }));
    console.log("CareRelay emulators ready. Run npm run seed in another terminal.");
  } else if (!session.ready) {
    throw new Error("Wait for “CareRelay emulators ready” before running this command.");
  }
  return run([command === "seed" ? "functions/lib/scripts/seed.js" : "functions/lib/scripts/local-recovery.js"], env);
}

try {
  const command = process.argv[2];
  if (!["start", "ready", "seed", "watch"].includes(command)) throw new Error("Unknown local emulator command.");
  process.exitCode = await (command === "start" ? start() : useSession(command));
} catch (error) {
  console.error(`CareRelay: ${error.message}`);
  process.exitCode = 1;
}
