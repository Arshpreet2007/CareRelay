import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { deleteApp, getApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, type DocumentReference } from "firebase-admin/firestore";

const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const enabled = Boolean(firestoreHost && authHost);

/** This test creates unique synthetic fixtures; it never clears emulator data. */
test("authenticated HTTP case retry, privacy, and notification flow", { skip: !enabled }, async () => {
  const localEndpoint = /^(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/;
  assert.ok(firestoreHost && localEndpoint.test(firestoreHost), "Firestore must use a loopback emulator");
  assert.ok(authHost && localEndpoint.test(authHost), "Auth must use a loopback emulator");

  // Import only when both emulators are configured; the HTTP app initializes
  // the Admin SDK at module load. No credentials or real project are used.
  const { app } = await import("../../index.js");
  const db = getFirestore();
  const auth = getAuth();
  const prefix = `http-${randomUUID()}`;
  const password = "LocalHttpTest123!";
  const users = [
    { uid: `${prefix}-coordinator`, email: `${prefix}-coordinator@example.test`, role: "coordinator" },
    { uid: `${prefix}-officer`, email: `${prefix}-officer@example.test`, role: "officer", departmentId: "http-counselling" },
    { uid: `${prefix}-other`, email: `${prefix}-other@example.test`, role: "officer", departmentId: "http-counselling" },
    { uid: `${prefix}-student`, email: `${prefix}-student@example.test`, role: "student" },
    { uid: `${prefix}-other-student`, email: `${prefix}-other-student@example.test`, role: "student" },
    { uid: `${prefix}-other-coordinator`, email: `${prefix}-other-coordinator@example.test`, role: "coordinator" },
  ];
  const createdAuthIds: string[] = [];
  const key = `${prefix}-create`;
  let caseId: string | undefined;
  let commitmentId: string | undefined;
  let intakeId: string | undefined;
  let convertedId: string | undefined;
  const workspaceCaseIds: string[] = [];
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function signIn(email: string): Promise<string> {
    const response = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    assert.equal(response.status, 200, "Synthetic Auth sign-in should succeed");
    const data = await response.json() as { idToken: string };
    return data.idToken;
  }

  async function request(method: string, url: string, token?: string, body?: unknown, idempotencyKey?: string) {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = response.status === 204 ? undefined : await response.json() as Record<string, unknown>;
    return { status: response.status, data };
  }

  try {
    for (const user of users) {
      await auth.createUser({ uid: user.uid, email: user.email, password });
      createdAuthIds.push(user.uid);
    }
    const batch = db.batch();
    for (const user of users) {
      batch.create(db.collection("users").doc(user.uid), {
        role: user.role,
        displayName: "Synthetic HTTP Test User",
        active: true,
        ...(user.departmentId ? { departmentId: user.departmentId } : {}),
      });
    }
    await batch.commit();

    const [coordinator, officer, other, student, otherStudent, otherCoordinator] = await Promise.all(users.map((user) => signIn(user.email)));
    const me = await request("GET", "/v1/me", coordinator);
    assert.equal(me.status, 200);
    assert.equal(me.data?.id, users[0].uid);
    assert.equal(me.data?.role, "coordinator");
    assert.equal(me.data?.displayName, "Synthetic HTTP Test User");
    assert.ok(typeof me.data?.serverTime === "string" && !Number.isNaN(Date.parse(me.data.serverTime as string)));
    const day = 24 * 60 * 60 * 1000;
    const body = {
      studentId: users[3].uid,
      title: "Synthetic HTTP case",
      summary: "PRIVATE synthetic case summary",
      commitments: [{
        proposedOwnerId: users[1].uid,
        targetDepartmentId: "http-counselling",
        supportInstructions: "Arrange a synthetic appointment.",
        studentLabel: "Counselling appointment",
        responseDueAt: new Date(Date.now() + day).toISOString(),
        deliveryDueAt: new Date(Date.now() + 2 * day).toISOString(),
      }],
    };

    assert.equal((await request("GET", "/v1/cases")).status, 401);
    assert.equal((await request("POST", "/v1/cases", student, body, `${key}-unauthorized`)).status, 403);
    assert.equal((await request("POST", "/v1/cases", coordinator, body)).status, 400);

    const first = await request("POST", "/v1/cases", coordinator, body, key);
    assert.equal(first.status, 201);
    caseId = first.data?.caseId as string;
    commitmentId = (first.data?.commitmentIds as string[])[0];
    assert.ok(caseId && commitmentId);
    const retry = await request("POST", "/v1/cases", coordinator, body, key);
    assert.equal(retry.status, 201);
    assert.deepEqual(retry.data, first.data);
    assert.equal((await request("POST", "/v1/cases", coordinator, { ...body, title: "Different case" }, key)).status, 409);
    const addedCommitment = {
      proposedOwnerId: users[1].uid,
      targetDepartmentId: "http-counselling",
      supportInstructions: "Arrange a second synthetic appointment.",
      studentLabel: "Follow-up appointment",
      responseDueAt: new Date(Date.now() + 3 * day).toISOString(),
      deliveryDueAt: new Date(Date.now() + 4 * day).toISOString(),
    };
    assert.equal((await request("POST", `/v1/cases/${caseId}/commitments`, student, addedCommitment, `${key}-student`)).status, 403);
    const add = await request("POST", `/v1/cases/${caseId}/commitments`, coordinator, addedCommitment, `${key}-add`);
    assert.equal(add.status, 201);
    const addRetry = await request("POST", `/v1/cases/${caseId}/commitments`, coordinator, addedCommitment, `${key}-add`);
    assert.deepEqual(addRetry.data, add.data);
    assert.equal((await request("POST", `/v1/cases/${caseId}/commitments`, coordinator, { ...addedCommitment, studentLabel: "Changed" }, `${key}-add`)).status, 409);

    const coordinatorView = await request("GET", `/v1/cases/${caseId}`, coordinator);
    assert.equal(coordinatorView.status, 200);
    assert.match(JSON.stringify(coordinatorView.data), /PRIVATE synthetic case summary/);
    const officerView = await request("GET", `/v1/cases/${caseId}`, officer);
    assert.equal(officerView.status, 200);
    assert.match(JSON.stringify(officerView.data), /Arrange a synthetic appointment/);
    assert.doesNotMatch(JSON.stringify(officerView.data), /PRIVATE synthetic case summary/);
    assert.equal((await request("GET", `/v1/cases/${caseId}`, other)).status, 403);
    const studentView = await request("GET", `/v1/cases/${caseId}`, student);
    assert.equal(studentView.status, 200);
    assert.match(JSON.stringify(studentView.data), /Counselling appointment/);
    assert.doesNotMatch(JSON.stringify(studentView.data), /PRIVATE synthetic case summary|Arrange a synthetic appointment/);

    const inbox = await request("GET", "/v1/notifications", officer);
    assert.equal(inbox.status, 200);
    const notification = (inbox.data?.notifications as Array<{ id: string; caseId: string; readAt: unknown }>).find((item) => item.caseId === caseId);
    assert.ok(notification);
    assert.equal(notification.readAt, null);
    assert.equal((await request("POST", `/v1/notifications/${notification.id}/read`, student)).status, 403);
    assert.equal((await request("POST", `/v1/notifications/${notification.id}/read`, officer)).status, 204);
    assert.equal((await request("POST", `/v1/notifications/${notification.id}/read`, officer)).status, 204);
    const readInbox = await request("GET", "/v1/notifications", officer);
    const readNotification = (readInbox.data?.notifications as Array<{ id: string; readAt: unknown }>).find((item) => item.id === notification.id);
    assert.ok(readNotification?.readAt);

    const intake = { title: "Private coursework question", description: "PRIVATE original student description", relatedCaseId: caseId };
    assert.equal((await request("POST", "/v1/intake", otherStudent, intake, `${key}-wrong-case`)).status, 404);
    assert.equal((await request("POST", "/v1/intake", officer, intake, `${key}-wrong-role`)).status, 403);
    const sent = await request("POST", "/v1/intake", student, intake, `${key}-intake`);
    assert.equal(sent.status, 201);
    intakeId = sent.data?.id as string;
    const path = "/v1/intake/" + intakeId;
    assert.deepEqual((await request("POST", "/v1/intake", student, intake, `${key}-intake`)).data, sent.data);
    assert.equal((await request("POST", "/v1/intake", student, { ...intake, title: "Changed" }, `${key}-intake`)).status, 409);
    assert.equal((await request("GET", path, officer)).status, 403);
    assert.equal((await request("GET", path, otherStudent)).status, 404);
    assert.equal((await request("GET", path, otherCoordinator)).status, 404);
    assert.equal((await request("GET", "/v1/intake/conversation/" + caseId, student)).data?.id, intakeId);
    assert.equal((await request("GET", "/v1/intake/conversation/" + caseId, otherStudent)).status, 404);
    const queueSize = async (queue: string) => ((await request("GET", "/v1/intake?queue=" + queue, coordinator)).data?.items as unknown[]).length;
    assert.equal(await queueSize("new"), 1);
    assert.doesNotMatch(JSON.stringify((await request("GET", "/v1/intake", coordinator)).data), /PRIVATE original student description/);
    assert.match(JSON.stringify((await request("GET", path, coordinator)).data), /PRIVATE original student description/);
    assert.equal((await request("POST", path + "/convert", student, body, `${key}-wrong-converter`)).status, 403);
    assert.equal((await request("POST", path + "/convert", coordinator, body, `${key}-intake-case`)).status, 412);
    assert.equal((await request("POST", path + "/review", coordinator)).data?.status, "in_review");
    assert.equal(await queueSize("new"), 0);
    assert.equal(await queueSize("in_progress"), 1);
    await request("POST", path + "/messages", student, { text: "Synthetic question before reply" }, `${key}-question`);
    assert.equal(await queueSize("reply"), 1);
    const reply = { text: "PRIVATE coordinator reply" };
    assert.equal((await request("POST", path + "/messages", coordinator, reply, `${key}-reply`)).status, 201);
    assert.equal((await request("POST", path + "/messages", coordinator, reply, `${key}-reply`)).status, 201);
    assert.equal(await queueSize("reply"), 0);
    assert.equal(((await request("GET", path, student)).data?.messages as unknown[]).length, 2);
    const [converted, competing] = await Promise.all([
      request("POST", path + "/convert", coordinator, { ...body, studentId: users[4].uid }, `${key}-intake-case`),
      request("POST", path + "/convert", coordinator, body, `${key}-intake-race`),
    ]);
    assert.deepEqual([converted.status, competing.status].sort(), [201, 409]);
    convertedId = (converted.status === 201 ? converted.data : competing.data)?.caseId as string;
    assert.ok(convertedId);
    assert.equal((await request("GET", path, student)).data?.status, "case_opened");
    assert.equal((await request("GET", path, student)).data?.caseId, convertedId);
    assert.equal((await request("GET", "/v1/intake/conversation/" + convertedId, student)).data?.id, intakeId);
    assert.equal((await request("GET", "/v1/cases/" + convertedId, student)).status, 200);
    assert.equal((await request("GET", "/v1/cases/" + convertedId, otherStudent)).status, 403);
    for (const data of [
      (await db.collection("publicCases").doc(convertedId).get()).data(),
      (await request("GET", "/v1/cases/" + convertedId, officer)).data,
      (await request("GET", "/v1/notifications", student)).data,
    ]) assert.doesNotMatch(JSON.stringify(data), /PRIVATE original student description|PRIVATE coordinator reply/);

    const workspace = db.batch();
    for (let i = 0; i < 55; i++) {
      const id = `${prefix}-workspace-${i}`;
      workspaceCaseIds.push(id);
      workspace.create(db.collection("cases").doc(id), { title: "Synthetic workspace " + i, studentId: users[3].uid,
        coordinatorId: users[0].uid, status: "open", summary: "PRIVATE workspace details" });
    }
    await workspace.commit();
    const all = await request("GET", "/v1/case-workspace", coordinator);
    assert.equal((all.data?.items as unknown[]).length, 57);
    assert.doesNotMatch(JSON.stringify(all.data), /PRIVATE workspace details/);
    assert.equal(((await request("GET", "/v1/case-workspace", otherCoordinator)).data?.items as unknown[]).length, 0);
    assert.equal((await request("GET", "/v1/case-workspace", student)).status, 403);
  } finally {
    // Only remove documents generated by this unique case and test's identities.
    const refs: DocumentReference[] = [];
    for (const id of [caseId, convertedId]) {
      if (!id) continue;
      refs.push(db.collection("cases").doc(id), db.collection("publicCases").doc(id));
      for (const collection of ["commitments", "audits", "notifications", "idempotency"]) {
        const snapshots = await db.collection(collection).where("caseId", "==", id).get();
        snapshots.docs.forEach((snapshot) => refs.push(snapshot.ref));
      }
    }
    if (intakeId) {
      refs.push(db.collection("supportIntake").doc(intakeId));
      for (const collection of ["intakeAudits", "notifications"]) {
        (await db.collection(collection).where("intakeId", "==", intakeId).get()).docs.forEach((snap) => refs.push(snap.ref));
      }
    }
    workspaceCaseIds.forEach((id) => refs.push(db.collection("cases").doc(id)));
    if (commitmentId) refs.push(db.collection("commitments").doc(commitmentId));
    const idempotencyId = createHash("sha256").update(users[0].uid).update("\0").update(key).digest("hex");
    refs.push(db.collection("idempotency").doc(idempotencyId));
    users.forEach((user) => refs.push(db.collection("users").doc(user.uid)));
    const unique = new Map(refs.map((ref) => [ref.path, ref]));
    const batch = db.batch();
    unique.forEach((ref) => batch.delete(ref));
    await batch.commit();
    if (createdAuthIds.length) await auth.deleteUsers(createdAuthIds);
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await deleteApp(getApp());
  }
});
