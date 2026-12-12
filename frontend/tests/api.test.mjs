import assert from "node:assert/strict";
import test from "node:test";

const stored = new Map();
globalThis.window = {
  CARE_RELAY_CONFIG: {
    apiBaseUrl: "http://127.0.0.1:5001/care-relay-demo/us-central1/api",
    authBaseUrl: "http://127.0.0.1:9099",
    authApiKey: "demo-key",
    emulator: true,
  },
  setTimeout(callback) {
    queueMicrotask(callback);
    return 1;
  },
  clearTimeout() {},
  dispatchEvent() {},
};
globalThis.sessionStorage = {
  getItem(key) { return stored.get(key) ?? null; },
  setItem(key, value) { stored.set(key, value); },
  removeItem(key) { stored.delete(key); },
};
globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
  const abort = () => reject(new DOMException("Request aborted", "AbortError"));
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
});

const { ApiError, api, signIn } = await import("../src/api.js");

test("API requests fail with an actionable timeout instead of hanging", async () => {
  await assert.rejects(api("/v1/cases", { auth: false }), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.code, "timeout");
    assert.match(error.message, /20 seconds/i);
    assert.match(error.message, /emulators/i);
    return true;
  });
});

test("sign-in requests fail with an Auth emulator hint instead of hanging", async () => {
  await assert.rejects(signIn("ada.coordinator@demo.local", "DemoPass123!"), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.code, "timeout");
    assert.match(error.message, /Auth emulator/i);
    return true;
  });
});
