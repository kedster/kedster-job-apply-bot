# G3 acceptance record — reusable template

Copy this file for each employer and variation. Leave every result NOT RUN until observed. Fixture success establishes product readiness; closing G3 requires a real employer result and the project's preceding G2 acceptance.

## Run identity

| Variable | Recorded value |
| --- | --- |
| Run type | LIVE / FIXTURE |
| Run ID and operator | |
| Date/time with timezone | |
| App URL, build SHA and health status | |
| G2 acceptance/evidence reference | |
| Employer, role and posting URL | |
| ATS/provider and host | |
| Funnel job ID and task ID | |
| Workstation browser profile and original target ID | |
| Receipt target ID, if a separate tab | |
| Original job/task state and writer claim status | |
| Receipt behavior | redirect / same URL / SPA / popup / email or portal |
| App restarted before confirmation? | yes / no |
| Browser restarted or original tab missing? | yes / no |

## Employer evidence

- Observed confirmation text or receipt reference:
- Why this proves this particular application was submitted, rather than saved as a draft:
- Employer's observed submission time, if shown:
- Receipt URL (omit credentials and authentication tokens):
- Screenshot or receipt file path:
- Independent evidence, such as the candidate portal's submitted status:
- Automated recognition remained false at:
- State in Funnel before manual confirmation:

A page loading, the form disappearing, a saved draft, a generic reference number, or a pending spinner alone is insufficient live acceptance evidence. If validation errors remain or the outcome is uncertain, retain Needs Review. Inspect the existing employer tab or candidate portal before considering a retry.

Store screenshots, private receipt text and applicant details under ignored `data/` or `private/`. Commit a redacted acceptance summary that references those local artifacts. Do not include passwords, codes, tokens or unnecessary applicant data in a shared record.

## Operator procedure

1. Open the job record and the existing employer tab. Verify employer, role and receipt identity. If the original tab is missing, recover the existing submission from the candidate portal; avoid starting another application to discover its outcome.
2. Wait for the writer to stop and its claim to release. Capture the job/task state before changing it.
3. Choose **Mark submitted** in the Funnel job record.
4. Enter the confirmation note and optional receipt URL. Check the attestation only after observing the employer confirmation for this job.
5. Choose **Mark submitted** in the dialog. Verify the API succeeds and the job enters Submitted.
6. Choose **Download confirmation record** on the job record. Save that JSON with the receipt evidence. It includes `manualConfirmation`, audit ID/time, `evidenceProvided`, linked task/target IDs, the exporting app's build SHA and `submittedAt`. Record the execution build separately if exporting after an upgrade. The task must be confirmed and submission-attempted; this action must not send another employer request.
7. Repeat the same acknowledgement as a read/retry check. It must return the same first timestamp and audit record, with no additional employer submission.
8. Reload or restart the app. Verify Submitted and the evidence record persist. Ordinary retry and reversing a submitted job must be rejected.

## Variation matrix

Use PASS / FAIL / NOT RUN / N/A, with an evidence reference or N/A reason for every row. One passing employer does not validate all ATS variants.

| Variation or guard | Result | Evidence / reason |
| --- | --- | --- |
| Unrecognized receipt after redirect | NOT RUN | |
| Receipt rendered at the same URL | NOT RUN | |
| Non-English receipt wording | NOT RUN | |
| Delayed SPA confirmation | NOT RUN | |
| Confirmation in a popup/new tab | NOT RUN | |
| App restart before manual acknowledgement | NOT RUN | |
| App restart after acknowledgement | NOT RUN | |
| Partial task/Funnel store commit, positive and negative outcome | NOT RUN | |
| Newer preparation survives an older negative outcome record | NOT RUN | |
| Browser closed, original tab lost, or profile changed | NOT RUN | |
| Blank note or missing operator attestation | NOT RUN | |
| Bad/credential-bearing receipt URL | NOT RUN | |
| Active writer or missing linked task | NOT RUN | |
| Repeated acknowledgement | NOT RUN | |
| Network response lost after recording the outcome | NOT RUN | |
| Submitted timestamp and evidence remain immutable | NOT RUN | |
| Retry and outcome reversal rejected after Submitted | NOT RUN | |
| Validation error / failed or uncertain submission | NOT RUN | |
| Sign-in / account / CAPTCHA / verification handoff | NOT RUN | |
| Email-only or candidate-portal confirmation | NOT RUN | |
| Trace and screenshot credential redaction | NOT RUN | |

## Outcome

- G3 live acceptance: OPEN / PASS / FAIL
- Evidence supporting that status:
- Product fixture readiness result and command:
- Remaining untested variants or external blockers:
- Issues raised, fixes and verified commit:
- Reviewer and review time:
- Production records changed, if any:

For API automation, the audited acknowledgement is:

```json
{
  "outcome": "submitted",
  "evidence": {
    "confirmed": true,
    "note": "REPLACE WITH THE EMPLOYER CONFIRMATION ACTUALLY OBSERVED",
    "url": "https://employer.example/receipt/REFERENCE"
  }
}
```

POST it only for the verified job to `/api/funnel/jobs/JOB_ID/resolve`. Legacy calls without evidence remain compatible but have `evidenceProvided: false`; they do not constitute a completed G3 evidence record.

The local synthetic variations live in `integration/fixtures/g3-scenarios.json`. Supported fixture variables are `id`, `reference`, `mode` (`redirect`, `inline`, `popup`, `spa`), `receipt`, and `restartBeforeConfirm`. These are fictional controlled cases, not saved employer credentials or general site automation templates.
