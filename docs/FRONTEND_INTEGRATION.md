# Frontend integration guide

The future UI should call the Cloud Function REST API rather than writing Firestore workflow documents directly. Obtain a Firebase Auth ID token after sign-in and send it as `Authorization: Bearer <idToken>`.

## Recommended screens

| User | What the backend provides |
|---|---|
| Coordinator | Create and list assigned cases; review audit history and negotiations; reopen partial commitment; close unconfirmed after grace period; notification list |
| Officer | List and view only assigned commitments in their department, including task instructions; accept/reject/negotiate proposals; record delivery; notification list |
| Student | Read their minimal case progress and student-safe commitment labels/states; verify delivered support; notification list |
| Supervisor | Run recovery; propose a documented human reassignment for officer acceptance |

The API returns a full case only to its named coordinator and supervisors. Assigned officers receive the case ID, student ID, status, task instructions and selected fields for their own assigned commitments; students receive only the case ID/status and commitment IDs, states and student-safe labels. The backend omits case narratives and internal notes from these views. Treat `publicCases` as a deliberately low-detail student status feed, not a full case record.

## API behavior to surface

- `201`: case created.
- `204`: a state action completed; refresh the case/notifications.
- `400`: malformed input; show the supplied field error.
- `401`: the Firebase ID token is missing, invalid, or expired; refresh the token or ask the user to sign in again.
- `403`: token is valid but role, department, ownership, or case membership forbids the action.
- `404`: unknown case/commitment.
- `409`: the same case-creation idempotency key was used with a different request; do not retry with changed data under that key.
- `412`: the case changed first, invalid lifecycle transition, or grace period is not over. Refetch and explain the current state; do not blindly retry.

All timestamps sent by the UI must be ISO-8601 UTC strings. Generate and persist one random `Idempotency-Key` per new case submission; use the same key and unchanged body for retries. Discovery and case audit endpoints accept `limit` and `cursor` for bounded pagination. Never calculate an overdue outcome in the UI: use the server recovery endpoint/scheduled function. For a local demo, a supervisor can advance the emulator-only clock.

## Suggested refresh strategy

After any state-changing response, refetch the current case through `GET /v1/cases/{caseId}` and `GET /v1/notifications`. A production UI can add authenticated server-managed subscriptions later, but polling/refetching keeps this prototype simple and preserves its authorization boundary.

Full request schemas and PowerShell examples are in [API.md](API.md).
