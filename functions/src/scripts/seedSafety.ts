/** Seed only the explicitly configured local demo project, never a cloud project. */
export const DEMO_PROJECT_ID = "care-relay-demo";

function isLoopbackEndpoint(value: string | undefined): boolean {
  if (!value) return false;
  const match = /^(?:127\.0\.0\.1|\[::1\]):(\d{1,5})$/.exec(value);
  if (!match) return false;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535;
}

export function assertDemoEnvironment(env: NodeJS.ProcessEnv): void {
  if (!isLoopbackEndpoint(env.FIRESTORE_EMULATOR_HOST) || !isLoopbackEndpoint(env.FIREBASE_AUTH_EMULATOR_HOST)) {
    throw new Error("Refusing to seed: set both FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST to local loopback emulator addresses (for example 127.0.0.1:8088 and 127.0.0.1:9099).");
  }
  if (env.GCLOUD_PROJECT !== DEMO_PROJECT_ID || (env.GOOGLE_CLOUD_PROJECT && env.GOOGLE_CLOUD_PROJECT !== DEMO_PROJECT_ID)) {
    throw new Error(`Refusing to seed: GCLOUD_PROJECT must be ${DEMO_PROJECT_ID} and any GOOGLE_CLOUD_PROJECT must match it.`);
  }
}
