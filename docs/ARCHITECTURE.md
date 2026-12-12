# CareRelay architecture

## Scope boundary

CareRelay is a browser client backed by one Firebase service, not a microservice system. It orchestrates named departmental commitments around one student case. It intentionally does not diagnose students, use AI, send email, or integrate a university system. The frontend is a static local demo and is served by Firebase Hosting Emulator.

## Components

```text
Browser app (Hosting Emulator)
        │ Firebase Auth ID token
        ▼
Cloud Function HTTP API ── role + ownership + department checks
        │
        ├── Firestore transactions ── cases / commitments / audits / notifications
        ├── deterministic recovery service
        └── student-safe public projection
```

`firestore.rules` prevents clients from bypassing the API by directly modifying operational records. `CareRelayService` remains the authority for workflow transitions, because Admin SDK calls bypass Firestore rules.

The frontend calls the REST API and does not read or write Firestore directly. It currently uses local emulator endpoints and synthetic accounts; a production identity provider and hosting configuration are outside this prototype.

## Primary documents

| Collection | Purpose | Direct client access |
|---|---|---|
| `users` | Role, department, active flag, display name | Only own profile read |
| `cases` | Private shared case: title, summary, named student/coordinator | Denied |
| `commitments` | Current owner, proposed officer, deadlines, lifecycle, recovery cap | Denied |
| `audits` | Append-only transaction audit records | Denied |
| `notifications` | In-app notification records | Denied; API returns own records |
| `idempotency` | Per-coordinator hashed retry keys and result IDs | Denied |
| `systemAudits` | Supervisor-only policy and officer availability history | Denied; API restricted to supervisors |
| `publicCases` | Minimal student progress: `studentId`, `stage`, timestamp | Only matching student read |
| `system/clock` | Emulator-only controlled time | Denied |
| `system/policy` | Validated response/verification windows and recovery cap | Denied; supervisor updates through API |

`publicCases` must never contain a case title, summary, notes, diagnosis, department, staff name, proof, or audit data.

## Roles

| Role | Main authority |
|---|---|
| Student | Read their student-safe projection; verify delivered support as verified or partial |
| Coordinator | Create cases and commitments; resolve negotiations; reopen support; close after verification grace period |
| Department officer | View and act on only commitments in their own department that name them as proposed/current owner |
| Supervisor | Run recovery and make an explicit authorised human decision after recovery is exhausted |

Case reads are filtered by the backend as well as Firestore rules. Students receive only case ID/status and commitment IDs, states and explicit student-safe labels; assigned officers receive selected workflow fields for their assigned commitments and no case narrative or private notes. The named coordinator and supervisors retain full case access. Access for an officer ends when no commitment on the case names that officer as current or proposed owner. All restricted views use explicit allowlists rather than copying the stored document.

## Commitment lifecycle

```text
Coordinator owns → pending_response
                     ├─ accept (atomic handover) → accepted → delivered → awaiting_verification
                     │                                                 ├─ student verifies → verified
                     │                                                 └─ student partial → partial → reopen → pending_response
                     ├─ negotiate → coordinator approves/rejects → pending_response
                     └─ reject (coordinator still owns) → rejected

rejected / overdue response / overdue delivery
  → unused backup (current owner remains responsible) → pending_response
  → no unused backup or cap reached → requires_human_decision
  → supervisor proposes an officer → pending_response → officer accepts
```

The normal handover point is deliberately narrow: `acceptCommitment` updates `currentOwnerId` and `state: accepted` in one Firestore transaction. Recovery and supervisor proposals retain the existing owner until acceptance; the named coordinator remains accountable for coordinating the case. Each recovery action records an audit and notifications in the same transaction.

Unconfirmed closure requires recorded delivery and the end of the student-verification grace period. A supervisor cannot close an undelivered commitment as unconfirmed from the human-decision state. A case remains open until all its commitments are resolved. If any commitment is closed unconfirmed, the completed case is labelled `closed_unconfirmed`, not fully verified.

## Deterministic recovery

The engine examines each non-terminal commitment against a single authoritative time:

| Condition | Result |
|---|---|
| `pending_response` or `reopened` passes response deadline | Offer an unused same-department backup |
| Negotiation review passes its coordinator deadline | Alert coordinator and supervisors once; retain proposal and owner |
| `accepted` passes delivery deadline | Offer an unused same-department backup |
| Rejected | Offer an unused same-department backup immediately |
| No unused backup or `recoveryAttempts >= maxRecoveryAttempts` | `requires_human_decision` |

Backups are checked in the recovery transaction, sorted by immutable UID, and earlier proposed owners are tracked in `attemptedOwnerIds`; recovery does not bounce between the same officers. Active officers marked unavailable are skipped. A new response window and a delivery deadline after that window prevent an overdue recovery from immediately expiring. The retry cap is snapshotted on creation; current policy controls new timing windows. Supervisors and the coordinator receive in-app alerts when a human decision is needed. Locally, `npm run emulators` starts the watcher for automatic 15-second checks; it uses the demo clock and cannot connect to a cloud project.

## Clock and idempotency

The controlled clock is available only when `FUNCTIONS_EMULATOR=true` or `FIRESTORE_EMULATOR_HOST` is present. It is protected by supervisor authorization. Production always uses server time.

Case creation requires a coordinator-scoped `Idempotency-Key`; the key's hash, request hash and result are committed atomically with the case. Same-payload retries return the original IDs, and a different payload with the same key fails with `409`. Other state transitions validate the expected state inside a Firestore transaction; stale repeats receive `412 failed-precondition`. Concurrent conflicting calls serialize; at most one wins. Audits and notifications are written in that winning transaction.

## Data and privacy caveat

This prototype uses synthetic information only. It demonstrates minimization but is not a substitute for a university privacy, safeguarding, and records-retention program.

Student intake and replies live in server-only `supportIntake` records. Only the student and the assigned coordinator have access after assignment. Coordinators may pick up an unassigned request. Audit events and notifications contain references and action names. The request is converted and linked in the same transaction as the new case and first commitment. Original descriptions and replies are not copied to case or department records.
