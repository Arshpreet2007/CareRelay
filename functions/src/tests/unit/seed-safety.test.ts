import assert from "node:assert/strict";
import test from "node:test";
import { assertDemoEnvironment, DEMO_PROJECT_ID } from "../../scripts/seedSafety.js";

const safe = {
  GCLOUD_PROJECT: DEMO_PROJECT_ID,
  FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
  FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
};

test("seed accepts only an explicitly selected local demo with two loopback emulators", () => {
  assert.doesNotThrow(() => assertDemoEnvironment(safe));
  assert.doesNotThrow(() => assertDemoEnvironment({ ...safe, GOOGLE_CLOUD_PROJECT: DEMO_PROJECT_ID }));
  assert.doesNotThrow(() => assertDemoEnvironment({ ...safe, FIRESTORE_EMULATOR_HOST: "[::1]:8080" }));
});

test("seed refuses missing, remote, malformed or ambiguous emulator endpoints", () => {
  for (const unsafe of [
    { ...safe, FIRESTORE_EMULATOR_HOST: undefined },
    { ...safe, FIREBASE_AUTH_EMULATOR_HOST: undefined },
    { ...safe, FIRESTORE_EMULATOR_HOST: "example.com:8080" },
    { ...safe, FIRESTORE_EMULATOR_HOST: "127.0.0.1:0" },
    { ...safe, FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:99999" },
    { ...safe, FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099/path" },
  ]) assert.throws(() => assertDemoEnvironment(unsafe), /Refusing to seed/);
});

test("seed refuses a missing or mismatched project, including conflicting project variables", () => {
  assert.throws(() => assertDemoEnvironment({ ...safe, GCLOUD_PROJECT: undefined }), /Refusing to seed/);
  assert.throws(() => assertDemoEnvironment({ ...safe, GCLOUD_PROJECT: "some-real-project" }), /Refusing to seed/);
  assert.throws(() => assertDemoEnvironment({ ...safe, GOOGLE_CLOUD_PROJECT: "some-real-project" }), /Refusing to seed/);
});
