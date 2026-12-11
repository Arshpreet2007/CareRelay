# CareRelay HTTP API

Base URL when the Functions emulator is running:

```text
http://127.0.0.1:5001/care-relay-demo/us-central1/api
```

Every `/v1/*` endpoint needs `Authorization: Bearer <Firebase ID token>`. `GET /health` requires no token.

## Obtain a local demo token (PowerShell)

After starting the emulators and running `npm run seed`, sign in to the Auth emulator. `demo-key` is only a placeholder accepted by the emulator; it is not a secret.

```powershell
$login = Invoke-RestMethod -Method Post `
  -Uri "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key" `
  -ContentType "application/json" `
  -Body '{"email":"ada.coordinator@demo.local","password":"DemoPass123!","returnSecureToken":true}'
$token = $login.idToken
$base = "http://127.0.0.1:5001/care-relay-demo/us-central1/api"
$headers = @{ Authorization = "Bearer $token" }
```

## Endpoints

| Method and path | Who | Body | Result |
|---|---|---|---|
| `GET /health` | anyone | — | service health |
| `POST /v1/cases` | coordinator | case + commitments, `Idempotency-Key` header | `{ caseId, commitmentIds }` |
| `GET /v1/cases` | active user | `limit`, `cursor` (optional query parameters) | role-scoped case list or assigned-officer work list |
| `GET /v1/cases/:caseId` | named coordinator, assigned officer, case student, or supervisor | — | role-specific case and commitment views (see below) |
| `GET /v1/cases/:caseId/audits` | named coordinator or supervisor | `limit`, `cursor` (optional query parameters) | case audit events, newest first |
| `GET /v1/directory` | coordinator or supervisor | `role=student` or `role=officer`; optional `departmentId`, `limit`, `cursor` | minimal active-user directory |
| `POST /v1/me/availability` | officer | `{ available: true/false }` | set own availability without disabling account |
| `GET /v1/policy` | coordinator or supervisor | — | current validated timing and retry policy |
| `PUT /v1/policy` | supervisor | `{ responseWindowHours, verificationGraceDays, maxRecoveryAttempts }` | validate, update and audit policy |
| `GET /v1/system-audits` | supervisor | optional `limit`, `cursor` | policy and availability audit history |
| `POST /v1/commitments/:id/accept` | named officer | — | atomic owner transfer |
| `POST /v1/commitments/:id/reject` | named officer | `{ reason }` | coordinator retains ownership |
| `POST /v1/commitments/:id/negotiate` | named officer | `{ note, proposedResponseDueAt?, proposedDeliveryDueAt? }` | coordinator retains ownership |
| `POST /v1/commitments/:id/negotiation-decision` | named coordinator | `{ decision: "approve" | "reject", note }` | resolve proposed dates; officer must still accept |
| `POST /v1/commitments/:id/deliver` | current officer-owner | `{ proof }` | awaits student verification |
| `POST /v1/commitments/:id/verify` | matching student | `{ outcome: "verified" | "partial" }` | closes or flags partial |
| `POST /v1/commitments/:id/reopen` | named coordinator | `{ note }` | reopen partial, verified, or closed-unconfirmed support; preserve prior proof in audit |
| `POST /v1/commitments/:id/student-label` | named coordinator | `{ studentLabel }` | update a deliberately student-safe label |
| `POST /v1/commitments/:id/close-unconfirmed` | named coordinator | — | only after grace period |
| `POST /v1/recovery/run` | supervisor | — | processes deterministic recovery |
| `POST /v1/authorised-decisions` | supervisor | `{ commitmentId, decision: "reassign", newOwnerId, note }` | proposes an officer; ownership changes only on acceptance |
| `GET /v1/notifications` | authenticated user | optional `limit`, `cursor` | own paginated in-app notifications |
| `POST /v1/notifications/:id/read` | notification recipient | — | mark read; safe to repeat |
| `POST /v1/demo/clock` | supervisor, emulator only | `{ time: ISO }` | advances local demo time |

## Create a case

### Case-view privacy

The named coordinator and supervisors receive the full case and commitments. An officer can access the case only while named as current or proposed owner of a commitment in their department. They receive the case ID, student ID and status, plus explicitly selected workflow fields and coordinator-authored `supportInstructions` for only their assigned commitments. A coordinator's negotiation decision and note are also visible to the assigned officer. Free-text case descriptions, proof and other departments' commitments are omitted. Reassignment removes access when the officer is no longer named on any commitment for the case. Older seeded or previously created commitments may not have `supportInstructions`; new cases require it. Share only the minimum needed with each department.

The case student receives only the case ID and status, plus each commitment's ID, state and `studentLabel` so they can distinguish support. No case narrative, officer identity, department, proof or internal notes are returned. New cases require an explicit student-safe `studentLabel` (maximum 120 characters); do not put sensitive private notes in it. Previously created commitments without one show `Support request` until their coordinator uses the student-label endpoint. Other users receive `403`. The officer and student fields are explicitly allowlisted so new database fields do not automatically appear in API responses.

Firestore rules prevent direct access to private case and commitment documents. The separate `publicCases` document exposes a minimal status projection only to the case student.

### Listing and pagination

`GET /v1/cases` returns `{ kind, items, nextCursor }`. Students see only their own case IDs and statuses; coordinators see their assigned cases; supervisors see cases; officers receive `kind: "assigned_commitments"` with only their assigned departmental work. The default page size is 20; `?limit=1..50` and `?cursor=<nextCursor>` fetch the next page. Audit history uses the same page contract and is limited to the named coordinator and supervisors. Audit cursors must identify an event on that case.

### Safe case-creation retries

The `Idempotency-Key` header is required on every `POST /v1/cases`: use a fresh random key for each new case, and reuse the **same** key with the **same** request when retrying after a timeout. Successful retries return the original case and commitment IDs without duplicate notifications or audit records. Reusing a key with a different request returns `409 conflict`. Keys are scoped to the authenticated coordinator and must be 1–128 visible ASCII characters. A case accepts 1–50 commitments. Other workflow transitions use state checks and transactions; a stale repeat returns `412` rather than reapplying the action.

```powershell
$body = @{
  studentId = "student-aarav"
  title = "Exam pressure and wellbeing support"
  summary = "Synthetic demo summary; use only the minimum necessary detail."
  commitments = @(
    @{
      proposedOwnerId = "officer-counselling-ria"
      targetDepartmentId = "counselling"
      supportInstructions = "Arrange a counselling appointment."
      studentLabel = "Counselling appointment"
      responseDueAt = "2026-01-16T09:00:00.000Z"
      deliveryDueAt = "2026-01-20T09:00:00.000Z"
    }
  )
} | ConvertTo-Json -Depth 5
$headers["Idempotency-Key"] = [guid]::NewGuid().ToString()
$created = Invoke-RestMethod -Method Post -Uri "$base/v1/cases" -Headers $headers -ContentType "application/json" -Body $body
$created
```

## Officer accepts commitment

For negotiation, the assigned officer may post proposed future response and delivery dates. The named coordinator calls `negotiation-decision` with `approve` or `reject` and a note. Approval applies the proposed dates; rejection retains safe existing/renewed dates. Either returns the commitment to `pending_response`. Ownership remains with the current owner until the officer accepts.

Overdue negotiation review alerts the coordinator and supervisors once while retaining the proposal and owner; it does not treat the responding officer as having ignored the request.

Sign in as `ria.counselling@demo.local`, set `$token` and `$headers` again, then:

```powershell
Invoke-WebRequest -Method Post -Uri "$base/v1/commitments/<commitmentId>/accept" -Headers $headers
```

An `HTTP 204` response means success. A `412` means the state changed before the request, so refetch rather than retrying blindly.

## Run recovery and choose an authorised decision

An authorised reassignment is a proposal: the current owner remains responsible until the new officer accepts. The `close_unconfirmed` decision is rejected in the human-decision state because delivery has not been verified. The coordinator's separate `close-unconfirmed` endpoint is available only after delivery and the verification grace period.

Officers can mark themselves unavailable; recovery skips them as backups without disabling their account. Supervisors can configure `responseWindowHours` (1–168), `verificationGraceDays` (1–90) and `maxRecoveryAttempts` (0–5). The retry cap is captured when the commitment is created; timing windows are read when a workflow action runs. Start `npm run recovery:watch` in a separate terminal for automatic 15-second local checks, or run recovery manually. The demo clock must be advanced to demonstrate future deadlines.

Sign in as `noor.supervisor@demo.local`:

```powershell
Invoke-RestMethod -Method Post -Uri "$base/v1/recovery/run" -Headers $headers

$decision = @{ commitmentId = "<commitmentId>"; decision = "reassign"; newOwnerId = "officer-counselling-sam"; note = "Authorised after recovery cap" } | ConvertTo-Json
Invoke-WebRequest -Method Post -Uri "$base/v1/authorised-decisions" -Headers $headers -ContentType "application/json" -Body $decision
```

## Error contract

```json
{
  "error": {
    "code": "failed-precondition",
    "message": "This commitment cannot be accepted in its current state."
  }
}
```

Use `400 invalid-argument`, `401 unauthenticated`, `403 permission-denied`, `404 not-found`, `409 conflict`, `412 failed-precondition`, and `500 internal` as status/error categories. A missing, malformed, invalid, or expired Firebase ID token returns `401`; obtain a fresh token by signing in again (or by using the Firebase client SDK's token refresh). A signed-in user without permission receives `403`. Do not make authorization decisions from UI-visible role labels; the server is authoritative.
