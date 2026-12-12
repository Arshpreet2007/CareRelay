# Local backend demo

This walkthrough uses synthetic accounts and leaves existing cases intact. Start the emulators with `npm run emulators`, and seed once with `npm run seed` in a second terminal. The seed refuses to overwrite a previous demo by default. Automatic recovery starts with the emulators.

The seed freezes the demo clock at `2026-01-15T09:00:00Z`. The example deadlines below are after that controlled time, even if the real date is later. The Functions emulator must be running for the API calls.

## Sign in and create a case

Run these commands from a separate PowerShell terminal:

```powershell
$base = "http://127.0.0.1:5001/care-relay-demo/us-central1/api"
function Get-DemoHeaders($email) {
  $body = @{ email = $email; password = "DemoPass123!"; returnSecureToken = $true } | ConvertTo-Json
  $login = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key" -ContentType "application/json" -Body $body
  return @{ Authorization = "Bearer $($login.idToken)" }
}

$coordinator = Get-DemoHeaders "ada.coordinator@demo.local"
$coordinator["Idempotency-Key"] = [guid]::NewGuid().ToString()
$body = @{
  studentId = "student-aarav"
  title = "Synthetic wellbeing support"
  summary = "Synthetic coordinator-only case summary."
  commitments = @(@{
    proposedOwnerId = "officer-counselling-ria"
    targetDepartmentId = "counselling"
    supportInstructions = "Arrange a counselling appointment."
    studentLabel = "Counselling appointment"
    responseDueAt = "2026-01-16T09:00:00.000Z"
    deliveryDueAt = "2026-01-20T09:00:00.000Z"
  })
} | ConvertTo-Json -Depth 5
$created = Invoke-RestMethod -Method Post -Uri "$base/v1/cases" -Headers $coordinator -ContentType "application/json" -Body $body
$caseId = $created.caseId
$commitmentId = $created.commitmentIds[0]
$created
```

If a create request times out, retry the identical `$body` with the same `$coordinator["Idempotency-Key"]`; do not generate a new key for that retry.

## Deliver and verify

```powershell
$officer = Get-DemoHeaders "ria.counselling@demo.local"
Invoke-RestMethod -Method Post -Uri "$base/v1/commitments/$commitmentId/accept" -Headers $officer
Invoke-RestMethod -Method Post -Uri "$base/v1/commitments/$commitmentId/deliver" -Headers $officer -ContentType "application/json" -Body '{"proof":"Synthetic appointment completed."}'

$student = Get-DemoHeaders "aarav.student@demo.local"
Invoke-RestMethod -Uri "$base/v1/cases/$caseId" -Headers $student | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Post -Uri "$base/v1/commitments/$commitmentId/verify" -Headers $student -ContentType "application/json" -Body '{"outcome":"verified"}'
Invoke-RestMethod -Uri "$base/v1/cases/$caseId" -Headers $student | ConvertTo-Json -Depth 10
```

The student sees the deliberately student-safe label and state. The case closes after all commitments are verified or otherwise resolved. To demonstrate a follow-up, the named coordinator can use the `reopen` endpoint with a note; the previous proof and outcome remain in the private case audit.

## Demonstrate recovery

Create another case using a **new** idempotency key. Sign in as the proposed officer and send `POST /v1/commitments/{id}/reject` with a reason. The current owner remains responsible. The local watcher will propose an available unused backup within its next 15-second cycle. To run the check immediately instead, sign in as `noor.supervisor@demo.local` and call `POST /v1/recovery/run`.

Sign in as the backup and accept. Only then does ownership move. If no available backup remains or the cap has been reached, the coordinator and supervisors receive an in-app notice requiring a human decision. The full request contract, policy controls, notification endpoints and error meanings are in [API.md](API.md).

The watcher runs only while its terminal stays open. Stopping or restarting the emulators discards in-memory demo data unless you explicitly export it with the Firebase CLI. This project uses only synthetic data and is not approved for real student records.

## Student intake

Sign in as Aarav and choose **Request support**. Submit a short synthetic concern and open the receipt. Sign in as Ada in another browser session, open **Student intake**, and select **Start review**. Send a private reply. Choose **Open a case**, supply the staff-only case context and a separate first commitment, then create the linked case. Return as Aarav and open the linked case from the receipt. A question about existing support can be sent using **Contact your coordinator** on a support card.
