# CareRelay prototype

Local-first prototype for **CareRelay: Move the case. Not the student.** It includes a role-aware web interface and Firebase-backed student-support coordination. It uses no AI, email, external integrations, production credentials, or billing services.

The system protects three things:

1. **Ownership integrity:** every commitment has a named current owner. A department becomes owner only in the same transaction that accepts responsibility; a rejection or negotiation leaves the named coordinator responsible.
2. **Recovery integrity:** overdue, rejected, and undelivered work follows a deterministic, capped recovery protocol: unique backup → human decision. It never silently loops.
3. **Closure integrity:** delivery is not resolution. A student can verify or mark support partial; the coordinator can reopen work. After a recorded grace period, support may be `closed_unconfirmed`, never falsely marked verified.

## Stack

- HTML, CSS and JavaScript static web interface (no build tooling)
- TypeScript / Node.js 20
- Firebase Authentication (emulator)
- Cloud Firestore (emulator)
- Firebase Cloud Functions v2, HTTP REST API plus scheduled-recovery export
- Firebase Hosting Emulator for the local web interface
- Node built-in test runner, Firebase rules integration tests

## Repository layout

```text
functions/src/
  auth.ts               Backend authentication and role checks
  service.ts            Transactional case and commitment workflow
  recovery.ts           Deterministic, bounded recovery decisions
  policy.ts             Validated supervisor policy and audit
  discovery.ts          Role-scoped case and audit listings
  directory.ts          Minimal staff directory and availability
  notifications.ts      Transactional in-app notifications
  clock.ts              Emulator-only controlled demo clock
  index.ts              Authenticated REST API and scheduled export
  scripts/              Safe seed and local recovery watcher
  tests/                Unit and emulator integration tests
frontend/
  index.html            Local web app entry
  styles.css            Responsive accessible interface
  src/                  Role-aware screens and Auth/API client
  config.js             Emulator-only connection settings
docs/
  API.md               Request/response contract and PowerShell examples
  ARCHITECTURE.md      Data model, lifecycle, and security decisions
  FRONTEND_INTEGRATION.md  UI-team integration guide
  DEMO.md              Step-by-step local API walkthrough
firebase.test.json      Separate emulator ports for isolated tests
```

## Prerequisites

- Node.js **20+** (`node --version`)
- Java 11+ for the Firestore emulator (`java --version`)
- A terminal with `npm` and an internet connection once, to download dependencies and the Firebase Emulator Suite

No Firebase project, cloud deployment, billing account, or secret is needed for local development.

## First local run

From the repository root:

```powershell
npm install
npm --prefix functions install
npm run test
npm run test:integration
```

Start the local system in one terminal:

```powershell
npm run emulators
```

In a second terminal, seed the **running** emulators:

```powershell
npm run seed
```

For a fresh test session with no sample cases, set `CARERELAY_SEED_ACCOUNTS_ONLY=1` before running the seed:

```powershell
$env:CARERELAY_SEED_ACCOUNTS_ONLY = "1"
try { npm run seed } finally { Remove-Item Env:CARERELAY_SEED_ACCOUNTS_ONLY }
```

This creates the six synthetic sign-in accounts, recovery policy, and demo clock.

The emulator command also starts automatic recovery checks. They run locally every 15 seconds while the emulator command is running. The seeded demo clock is frozen at its sample time; a supervisor can change it through the demo-clock API to demonstrate an overdue deadline. Rejected requests can be recovered without advancing time. `POST /v1/recovery/run` remains available for an immediate manual check.

The seed command refuses to run unless both Auth and Firestore point to loopback emulators and the project is `care-relay-demo`. It also refuses to overwrite existing fixed demo records or demo users. To intentionally reset those specific records and demo role claims, run the following in the second PowerShell terminal while the emulators are running:

```powershell
$env:CARERELAY_ALLOW_DEMO_RESET = "1"
try { npm run seed } finally { Remove-Item Env:CARERELAY_ALLOW_DEMO_RESET }
```

This resets the fixed demo case, commitment, policy, clock, notification, user profiles and demo role claims. Other cases and records are not deleted. A reset does not reset passwords for existing demo Auth accounts.

Open the Emulator UI at <http://127.0.0.1:4000>. The HTTP API is at:

```text
http://127.0.0.1:5001/care-relay-demo/us-central1/api
```

See [DEMO.md](docs/DEMO.md) for a complete backend walkthrough and [API.md](docs/API.md) for the full request contract. The seed command creates only synthetic local accounts, all with password `DemoPass123!`; never use these credentials outside local emulation.

Open the frontend at <http://127.0.0.1:5000> after starting the emulators and seeding demo data. The sign-in screen routes each account to the appropriate workspace. The frontend uses Firebase Auth and the CareRelay API running in the local Emulator Suite; this setup does not deploy to Firebase Hosting or require a cloud project.

### Frontend troubleshooting

- Keep the `npm run emulators` terminal open and wait for **CareRelay emulators ready** before running `npm run seed` in a second terminal.
- Open the app at `http://127.0.0.1:5000`. Sign-in uses Auth on port `9099`, and the API uses port `5001`. Firestore prefers port `8088`. If that port is busy, CareRelay prints the free port it selected, and seed and recovery automatically use it.
- If a view cannot reach the API, the frontend now shows an error after 20 seconds with a retry button. Check that the emulator process is still running and that another process has not taken one of these ports.
- Coordinator and supervisor case lists can render while student names load. If names are unavailable, the case list remains usable and displays a short synthetic student identifier; case-creation forms will show a clear directory error if they cannot load their required choices.

## Test commands

| Command | What it checks |
|---|---|
| `npm run build` | Strict TypeScript compilation |
| `npm run test` | Backend unit tests plus frontend API timeout smoke tests |
| `npm run test:frontend` | Frontend API timeout behavior without requiring running emulators |
| `npm run test:integration` | Starts isolated Auth and Firestore emulators on ports 19099 and 19087, then tests transactions, recovery, authenticated API access, authorization, closure, discovery, notifications, policy and rules |
| `http://127.0.0.1:5000` | Local CareRelay frontend served by Firebase Hosting Emulator |
| `npm run recovery:watch` | Run an additional watcher for the active CareRelay emulator session during troubleshooting |
| `npm run clean` | Removes only generated `functions/lib` output |

The integration command uses `firebase.test.json`, starts temporary emulators on ports separate from the regular demo (including their hub, logging, and Firestore websocket ports), runs tests, and stops them. The service tests clear their isolated test collections; they do not connect to your demo emulator or cloud project. Keep the regular demo running on its default ports if you want to use it while tests run.

## Seeded demo identities

| Role | Email | UID / department |
|---|---|---|
| Student | `aarav.student@demo.local` | `student-aarav` |
| Coordinator | `ada.coordinator@demo.local` | `coordinator-ada` |
| Counselling officer | `ria.counselling@demo.local` | `officer-counselling-ria` / counselling |
| Counselling backup | `sam.counselling@demo.local` | `officer-counselling-sam` / counselling |
| Academic officer | `lee.academic@demo.local` | `officer-academic-lee` / academic |
| Supervisor | `noor.supervisor@demo.local` | `supervisor-noor` |

`seed.ts` also adds an open synthetic case, a pending counselling commitment, one notification, a local-only controlled clock, and an explicit policy document.

The supervisor can read or update the validated recovery policy through the API. The retry cap is saved on each new commitment; later changes apply to new commitments. Response and verification windows are read when the relevant action runs. Policy changes are recorded in a private system audit.

## Important security boundary

Firestore rules deny all direct reads/writes to private cases, commitments, audits, notifications, and system records. The only direct client document a user can read is their own non-sensitive profile; a student can also read their own deliberately minimal `publicCases` projection. Cloud Functions use Admin credentials, so **every API action also performs its own role, department, ownership, and case-membership authorization**. The case-view API returns explicit role-specific field allowlists to students and assigned officers. See `docs/API.md` for details.

The integration service tests clear their test collections. The test command uses a reserved demo project ID and the separate ports in `firebase.test.json`; it never points at the regular demo emulator or a cloud project.

## Production note

This is a demonstration backend, not a clinical system. Before production use, complete institutional privacy review, retention policy, incident response, consent/legal basis, accessibility, monitoring, backup, and penetration testing. The local watcher requires no cloud deployment. The scheduled function is exported for deployment but has not been verified in a deployed environment; deployed scheduled functions may require Firebase/Google Cloud billing.
