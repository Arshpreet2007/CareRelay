import assert from "node:assert/strict";
import { once } from "node:events";
import { type AddressInfo, type Server } from "node:net";
import test, { after, before, mock } from "node:test";
import { getAuth, type DecodedIdToken } from "firebase-admin/auth";
import { getFirestore, type CollectionReference } from "firebase-admin/firestore";
import { app } from "../../index.js";

let server: Server;
let base: string;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  mock.restoreAll();
});

test("protected endpoint rejects a missing or malformed bearer token with 401", async () => {
  for (const authorization of [undefined, "Basic abc", "Bearer", "Bearer token extra"]) {
    const response = await fetch(`${base}/v1/notifications`, {
      ...(authorization ? { headers: { Authorization: authorization } } : {}),
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: { code: "unauthenticated", message: "A valid Firebase ID token is required. Please sign in." } });
  }
});

test("expired and invalid tokens receive a safe 401 response", async () => {
  const verifier = mock.method(getAuth(), "verifyIdToken", async (token: string) => {
    const code = token === "expired" ? "auth/id-token-expired" : "auth/invalid-id-token";
    throw Object.assign(new Error("private upstream token details"), { code });
  });
  for (const token of ["expired", "invalid"]) {
    const response = await fetch(`${base}/v1/notifications`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: { code: "unauthenticated", message: "Your sign-in token is invalid or expired. Please sign in again." } });
  }
  assert.equal(verifier.mock.callCount(), 2);
  verifier.mock.restore();
});

test("a signed-in user without the required role still receives 403", async () => {
  const verifier = mock.method(getAuth(), "verifyIdToken", async () => ({ uid: "student" } as DecodedIdToken));
  const collection = mock.method(getFirestore(), "collection", () => ({
    doc: () => ({
      get: async () => ({ exists: true, id: "student", data: () => ({ role: "student", active: true }) }),
    }),
  } as unknown as CollectionReference));
  try {
    const response = await fetch(`${base}/v1/cases`, {
      method: "POST",
      headers: { Authorization: "Bearer valid", "Content-Type": "application/json", "Idempotency-Key": "auth-test" },
      body: JSON.stringify({ studentId: "student", title: "Demo", summary: "Demo", commitments: [] }),
    });
    assert.equal(response.status, 403);
    const body = await response.json() as { error: { code: string } };
    assert.equal(body.error.code, "permission-denied");
  } finally {
    verifier.mock.restore();
    collection.mock.restore();
  }
});
