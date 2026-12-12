# CareRelay frontend

CareRelay includes a responsive browser interface at `frontend/`. It runs without a separate frontend framework, build step, or package install. Firebase Hosting Emulator serves the static files; Firebase Auth Emulator and the Functions/Firestore emulators provide sign-in and workflow data.

## Run locally

1. Follow the root README's install steps once.
2. Start the Emulator Suite with `npm run emulators`.
3. In a second terminal, seed it with `npm run seed`.
4. Open <http://127.0.0.1:5000>.
5. On the sign-in page, choose a synthetic demo account and enter `DemoPass123!`.

The frontend config at `frontend/config.js` points only to local emulator endpoints. `GET /v1/me` identifies the signed-in user's role; navigation is routed automatically. The regular demo accounts are listed in the README. The app and API do not connect to a Firebase production project.

## Screens and workflows

- **Coordinator:** action-first case overview with search and filters; create a case with its first department request; inspect case activity; add additional commitments; review negotiations, reopen support, and close eligible unconfirmed cases.
- **Department officer:** personal request list; accept, decline with a reason, propose dates, record delivery, and set backup availability.
- **Student:** simple support progress and a clear request to confirm delivered support as received or partly received; no response never becomes verified.
- **Supervisor:** recovery queue, manual recovery check, authorised human reassignment, policy controls, and emulator-only demo clock.
- **All signed-in roles:** role-scoped in-app notifications and account sign-out.

The interface uses the backend's server time for deadlines, retains form input after request errors, shows loading and empty states, and exposes retry actions for failed views. API and sign-in requests time out after 20 seconds with a direct emulator check message instead of leaving a workspace skeleton on screen indefinitely. Coordinator dashboards do not wait on the optional student directory; names load in the background and the directory is required only for case-creation forms. Dialogs support keyboard dismissal, fields have labels and native validation, status is conveyed with text as well as colour, and the layout adapts to narrow screens.

Navigation ignores stale responses when a user changes pages, and account data held in the browser is cleared on sign-out or session expiry. Case and notification pagination preserves already loaded records. A case closed without student confirmation remains visibly unconfirmed in its progress indicator.

## Data boundaries

The API remains the authority for roles, ownership, department membership and case access. The interface never reads Firestore directly. It receives the explicit response allowlist for the signed-in role: coordinators and supervisors can view case context, officers see only their assigned departmental instructions, and students see only student-safe progress labels and states. Do not add private case notes or support details to student-facing labels.

The app displays the server's controlled time so the seeded demo clock and deadline calculations stay in sync. The clock control appears only for supervisors while connected to emulator mode. The frontend uses synthetic demo identities and is intended for local demonstration; it has not been configured for production hosting or identity-provider sign-in.

## API additions used by the UI

- `GET /v1/me`: allowlisted profile, role and server time used for automatic routing and deadline display.
- `POST /v1/cases/:caseId/commitments`: add another department commitment to an existing case, using a required `Idempotency-Key` and a Firestore transaction.
- Existing case, directory, audit, notification, recovery, policy and commitment transition endpoints provide the remaining screens.

See [API.md](API.md) for the complete contract and PowerShell examples.

## Walkthrough accounts and starting states

The seed includes a pending request for Ria, a backup offer for Sam, overdue academic work for Lee, a supervisor review, and two student confirmation items. Use **Study planning session** to try partial support or **Still need help**. Those answers are recorded separately and both ask the named coordinator to review and reopen if needed. Use **Study materials** to try closing without confirmation as Ada. The emulator command starts automatic recovery and the recovery page shows whether a successful check was seen recently.

### Browser regression check

With freshly seeded disposable emulators running, install Playwright in an isolated tools folder (or point `CARERELAY_PLAYWRIGHT` to an existing installation) and run `node --test frontend/tests/workflows.browser.test.mjs`. The browser test changes the seeded records. Use `CARERELAY_CHROME` to select an installed Chrome executable or install Playwright’s Chromium browser. `CARERELAY_BROWSER_URL` overrides the default local hosting URL.

The student can send a private request without a case, save its receipt, and open the linked case when a coordinator creates it. Messages are visible only through the authorized thread. The browser walkthrough exercises submission, private reply, conversion, linked progress, follow-up, and case search.

## Action-first workspaces

- Students with delivered support see **Review delivered support** first. **Contact your coordinator** opens the existing private conversation when available. For a case with no conversation, it opens a new linked request.
- Coordinators can filter intake into **New requests**, **Waiting for my reply**, **In progress** and **Handled**. Request details stay beside the queue on desktop. The case ledger counts cases, while the recovery queue counts individual commitments.
- Supervisors land on **Decisions needed** and can switch to **All recovery**. An offer to a backup does not transfer ownership until the officer accepts.
- Configure a campus-approved HTTPS link, monitoring hours and response aim in `frontend/config.js` under `support`. A blank configuration uses a clearly labeled demo help page and publishes no operating hours or response promise.
