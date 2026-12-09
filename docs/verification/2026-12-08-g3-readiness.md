# G3 manual-confirmation readiness — 2026-12-08

Status: **automated readiness PASS — 151 tests passed, zero failed.** Live G3 remains OPEN pending a real employer confirmation and G2 evidence.

The current live records contain two prepared/unconfirmed tasks and one failed/unconfirmed task. No actual employer receipt or completed submission has been established. No production job has been marked submitted as part of this work. A clarification asks which actual application has submitted but remains Needs Review. A private baseline with the job/task IDs and last-known states is saved in ignored `data/g3-live-candidates.json` for later live acceptance.

## Product changes

The Funnel job record now has **Mark submitted** for an unresolved stopped task without a writer claim. The dialog requires a note and an operator attestation, with an optional receipt URL. The saved manual-resolution record includes a schema, unique audit ID, outcome, task and original browser target, note, URL, server time and whether evidence was supplied. The record is visible on the job.

The endpoint now returns the updated job. Previously its submitted path returned the result of a save helper, which was undefined; the HTTP route could report an error after already changing the state. A regression reproduced that behavior. Repeated submitted acknowledgements now return the original record and timestamp. Missing tasks, active writers, invalid evidence and credential-bearing URLs are rejected before changing state. A negative outcome leaves the stopped task durably failed and eligible for an explicit later retry after readiness checks.

The evidence is stored with the task transition and reconciled into the Funnel. Restart recovery handles a task-store-only or Funnel-store-only commit for both outcomes; exact prior-task matching prevents an older negative resolution from replacing a newer preparation. The confirmation dialog refreshes the job record immediately and supports direct links. **Download confirmation record** exports the selected job's audit JSON from `GET /api/funnel/jobs/:id/confirmation`.

## Reuse

- [Acceptance record template](../templates/G3-acceptance-record.md)
- [Executable synthetic variations](../../integration/fixtures/g3-scenarios.json)
- [Automated G3 test](../../manual-confirmation.test.mjs)

Run `npm run test:g3`. To retain local screenshots and JSON evidence:

```powershell
$env:G3_ARTIFACT_DIR = Join-Path (Get-Location) 'data/g3-verification'
npm run test:g3
```

All tests use fictional data, a temporary store and isolated headless Chrome. They do not control the user's desktop. The localhost fixture is seeded at T1; discovery questions are supplied by the fixture to isolate the G3 fallback. Trace recording and live employer account/verification behavior are outside these cases.

## Checked variation coverage

| Case | Focused result |
| --- | --- |
| Opaque receipt after redirect | PASS |
| Spanish receipt at the same URL | PASS |
| Japanese receipt with app restart before acknowledgement | PASS |
| Opaque receipt in a new tab/popup | PASS |
| Delayed SPA receipt with no navigation | PASS |
| Invalid evidence, missing task and active writer | PASS |
| Legacy acknowledgement labeled as lacking evidence | PASS |
| Durable negative outcome after validation failure | PASS |
| Repeated acknowledgement, immutable timestamp, blocked retry/reversal | PASS |
| Positive and negative partial-store commits | PASS |
| Newer preparation survives an older negative resolution | PASS |

Browser-case receipt screenshots, confirmed job screenshots and JSON are in ignored `data/g3-verification/`. The [restart-case receipt](../../data/g3-verification/restart-japanese-receipt-receipt.png), [confirmed job and download control](../../data/g3-verification/restart-japanese-receipt-submitted.png), and [audit JSON](../../data/g3-verification/restart-japanese-receipt.json) are representative artifacts. The full-suite log is `data/g3-verification-full-suite.log`. Screenshots were inspected and are fixture evidence; they are not employer acceptance receipts.

Not established by these cases: a real employer submission, email-only receipts, a closed browser or lost real tab, real account creation/verification/CAPTCHA, or live credential/trace redaction. Those rows remain NOT RUN in a new live acceptance record until verified. This variation matrix is a reusable baseline, not proof of every ATS or possible condition.

Review caught and fixed the partial-store evidence gap. A screenshot inspection also caught the job record staying on Manual review after successful acknowledgement; the callback now repaints and the tests require the confirmation download control to appear. A partial full run reported four missing-download-control failures against the earlier UI, while the delayed SPA case passed; the UI refresh correction is covered by the final run. An initial full run stalled in an unbounded `tasks.test.mjs` worker and was stopped; that file passed all 38 tests in isolation, and the default full suite now uses two workers and 60-second per-test bounds.

## Final verification

`npm test` completed successfully: **151 passed, 0 failed, 0 skipped**, about 174 seconds. Per file: demo 2, tasks 38, funnel 34, collector 7, contract 14, login 2, workstation-imports 3, workstation-ops 8, funnel-drive 14, funnel-workflow 1, backlog-provenance 3, manual-confirmation 10, claim-gateway 9, extension-runtime 3, extension-migration 2, deployment 1. Final independent review found no important remaining issues; `git diff --check` passed. The approved Funnel board layout is unchanged.
