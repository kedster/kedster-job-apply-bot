# Workstation — open work and acceptance

**Current gate.** Nothing below is a release until G1–G3 close. They are ordered; do not start G2 before G1.

| # | Gate | Why it blocks |
| --- | --- | --- |
| G1 — verified 2026-12-08 | Shared claims across workstation (CDP target IDs) and installed extension (Chrome tab IDs). | Closed for the dedicated workstation Chrome. Actual installed client and popup, renewal/cancellation, and deployed opposing-writer checks pass. |
| G2 | Verify one real employer flow end to end: sign in, verification, submit, confirmation. | Local fixtures use a fake employer over a real CDP connection. The pacing, handoff, and late-email paths have never met a real form. |
| G3 | Verify an unrecognized employer confirmation: confirm in Chrome, then mark the funnel job submitted manually. | Automated fallback, evidence export and recovery are verified; live employer receipt and preceding G2 evidence remain pending. See `docs/verification/2026-12-08-g3-readiness.md`. |

Statuses, used everywhere below: **SHIPPED** (merged, dated, evidence linked) · **OPEN** (this week, not merged) · **NEXT** (committed after day 5) · **LATER** · **STUB** (reserved field only) · **CUT**.

**Implementation vs acceptance — 2026-12-09.** `IMPLEMENTED` means code and isolated verification exist; it does not close the live G2/G3 release gates. Workflow mapping and pilot testing follow implementation. The user confirmed automated signup, throwaway-password/reset handling and IMAP code retrieval are required before that pilot; the existing manual handoff remains the fallback.

---

## Acceptance record

| ID | Requirement | State | Evidence | Verified |
| --- | --- | --- | --- | --- |
| A1 | One browser, attached over CDP at `http://localhost:9222`, profile in `data/chrome-cdp`. Connection failure names the launcher. Shutdown disconnects without closing the operator's Chrome. | SHIPPED 2026-12-05 | `chrome.mjs:connectChrome`, `launch-chrome.ps1`, `demo.test.mjs` | 2026-12-05 |
| A2 | Human control: prepared tab stays open, operator submission is tracked. Verification, sign-in, CAPTCHA, and mouse activity hand off the tab without blocking other jobs. Continue resumes the same tab. Late email verification alerts. | SHIPPED 2026-12-05 | `runner.mjs:#prepareForManualSubmission`, `browser-gates.mjs` | 2026-12-05 |
| A3 | Pacing: one preparation at a time, configurable field interval, persistent rolling hourly limit (5 default). Handoff resumes in its original slot. | SHIPPED 2026-12-05 | `pacing.mjs`, `runner.mjs:#loop`, `ApplicationPacer` | 2026-12-05 |
| A4 | Attach, disconnect, and relaunch against a still-running browser. | SHIPPED 2026-12-05 | manual | 2026-12-05 |
| A5 | 48 automated tests pass, including rolling limit, mouse handoff, late email alert, manual confirmation. | SHIPPED 2026-12-05 | `npm test` | 2026-12-05 |
| A6 | Manual confirmation updates the linked task and prevents requeue. | SHIPPED 2026-12-05 | `tasks.test.mjs` | 2026-12-05 |
| G1 | Claim keys unified; a second client on a claimed tab is rejected. | SHIPPED 2026-12-08 | `claim-gateway.test.mjs`, `extension-runtime.test.mjs`, `integration/shared-extension.mjs`, `deploy/verify-shared-extension.mjs`; pinned installed client verified in dedicated Chrome | 2026-12-08 |
| G2 | Live employer flow. | OPEN | — | — |
| G3 | Live unrecognized confirmation. | OPEN — automated fallback ready | `manual-confirmation.test.mjs`; `docs/templates/G3-acceptance-record.md`; live proof not yet established | — |

**Test accounting.** 46 was reported at one point and 48 at another with no note. Rule from here: report a per-file count plus a total, and a deleted test needs a one-line reason in the changelog. 159 contract and reservation tests were verified at KedsterMCP `8981d78`; that number is external and does not count toward this table.

### Current working-tree evidence — 2026-12-07

The Funnel and Drive changes run locally and were verified against fixtures. They are **OPEN** for release. The existing **SHIPPED** rows above record prior acceptance. The [Workstation spec](WORKSTATION-SPEC.md) describes the target and follows the G1 → G2 → G3 release order.

| Area | Verified locally | Still open |
| --- | --- | --- |
| Imports and settings | CSV source labels and mapping, Kedster preview and import, persisted scheduling for Kedster, Greenhouse and board URLs, and Data & API settings. The workstation search session gates network imports. `funnel.test.mjs`, `funnel-drive.test.mjs`, `workstation-imports.test.mjs` | Other board APIs and product-wide scheduling remain on their existing roadmap. |
| Drive and tracking | Queue then Drive, Stop with saved progress, Abort and Park, optional-field Skip, Needs Human, Blocked, Duplicate, host Held and resume, and first-write `submittedAt`. `funnel-drive.test.mjs`, `workstation-ops.test.mjs`; Chrome layout checked at 1024, 1280 and 1920 px. | `Needs Account`, shared `submitted_at` contract verification, canary-gated healing, and watchdog acceptance. Submission remains operator-controlled. |
| G1 claim foundation | Shared job/target ownership, 90-second renewable leases, expiry recovery, and actual installed-client migration are verified. The dedicated Chrome's pinned extension is paired to the live gateway. `contract.test.mjs`, `claim-gateway.test.mjs`, `extension-runtime.test.mjs`, `integration/shared-extension.mjs`, `deploy/verify-shared-extension.mjs` | G1 closed in the dedicated workstation profile. G2 is the next acceptance gate. |
| G2 and G3 | Fixture coverage for the application and manual confirmation paths. `tasks.test.mjs`, `funnel.test.mjs` | Both live employer checks remain OPEN, in order after G1. |

**Local suite on 2026-12-07:** `demo` 2, `tasks` 35, `funnel` 32, `collector` 6, `contract` 7, `login` 2, `workstation-imports` 3, `workstation-ops` 8, `funnel-drive` 8. **103 passed** in the serial run of the files listed by `npm test`. The prior 48-test acceptance count remains historical.

### G1 progress — 2026-12-08

The basic workstation now uses 90-second writer leases with token-checked renewal every 30 seconds. Startup recovery and a 15-second reaper persist expired claims before placing their tasks in `operator_filled` / Needs Review. Late runner results, ordinary edits, requeue, and Continue cannot clear that review requirement. The original Chrome tab is required for review; explicit Funnel resolution can authorize a retry.

An absolute expiry deadline aborts pending field writes even when renewal is delayed. Local Chrome regressions cover delayed dropdown writes, renewal failure during sign-in, and a missing original tab. **G1 remains OPEN:** the shared extension/workstation store, client-tab binding, authenticated extension calls, and a real second-client contract fixture remain to be implemented. G2 and G3 have not started.

**Verified 2026-12-08:** `npm test` — `demo` 2, `tasks` 35, `funnel` 32, `collector` 6, `contract` 11, `login` 2, `workstation-imports` 3, `workstation-ops` 8, `funnel-drive` 12. **111 passed, 0 failed.** Independent review also passed the 23 contract and Drive tests. No Funnel layout changes.

### G1 shared gateway increment — 2026-12-08

The workstation now offers an opt-in claim gateway for one pinned extension origin and a separate bearer credential. Its extension adapter resolves Chrome tab IDs to CDP targets without attaching a debugger. Claims use the existing store and stable Funnel job ID; renewal and release also require the original extension/tab binding. A real temporary Chrome extension verifies both acquisition orders and simultaneous acquisition against the basic writer. Admission requires a queued job and its live application target, with a serialized recheck when a host hold arrives during lookup.

The gateway remains disabled in the running app until configured. The existing Kedster extension still uses its own 120-second claims and has no renewal operation; migration of that deployed client and its writer lifecycle remains under **OPEN G1**. G2 and G3 remain unstarted. See [gateway setup and client contract](README.md#shared-extension-claim-gateway--g1-integration).

**Verified 2026-12-08:** `npm test` — `demo` 2, `tasks` 35, `funnel` 32, `collector` 6, `contract` 11, `login` 2, `workstation-imports` 3, `workstation-ops` 8, `funnel-drive` 12, `claim-gateway` 7. **118 passed, 0 failed** in the final full run. The first full run had a 30-second timeout in `funnel search reads preferences and adds only a user-selected result`; that test passed in isolation and the full suite then passed without competing reviewer browser launches. Review found no critical or important code issues. No Funnel layout or installed extension changes.

### Operational deployment and G1 acceptance — 2026-12-08

**G1 is closed for the supported dedicated workstation Chrome profile.** The installed CoverLetterAI/Kedster client now calls the shared gateway; its old claim store is unused for fills. The backed-up migration preserves unrelated extension functionality and adds an isolated writer permit, 30-second renewal, an absolute deadline, cancellation, and operator-review handoff. URL lookup resolves only an existing queued Funnel job. Recheck readiness, answer edits and note edits preserve that review; changing the URL or re-discovering the job requires explicit outcome resolution.

The actual client sources and native popup passed both writer acquisition orders, renewal-loss cancellation, expired/foreign permit rejection, manual submission preservation, and review handoff in temporary Chrome. The installed extension `eilgkpmmnpjmjbebdmpmeklehhblpkfl` was then installed and paired in the real dedicated Chrome. A separate temporary store and local fixture verified opposing writers there; the production gateway authenticated the saved pairing and rejected the unknown fixture job. No employer records were changed by these checks.

The local app is deployed on port 3002 with `GET /api/health`. The project-owned restart script waits for runner work **and extension claims**; the **Kedster Job Workstation** logon task is registered for the current user. Credentials and exact extension-file backups remain local and ignored. Other services and their unrelated working trees were preserved. The cancelled wrong-chat Process Maps dependency work was preserved separately and excluded from this release.

All four missing contract handlers now exist: `job.list` filters/paginates; `job.update` uses the existing editable-field guards; `answer.put` uses the existing answer/readiness rules; `trace.get` reads only the requested owner's recorded events. A seeded-secret regression verifies trace value redaction.

**Verified:** final full `npm test` — `demo` 2, `tasks` 36, `funnel` 32, `collector` 6, `contract` 14, `login` 2, `workstation-imports` 3, `workstation-ops` 8, `funnel-drive` 12, `claim-gateway` 9, `extension-runtime` 3, `extension-migration` 2, `deployment` 1. **130 passed, 0 failed.** Both native integration scripts passed; deployed-client verification and credential read-back passed. Review found and fixed durable-review and active-claim restart defects. **G2 and G3 remain OPEN pending real operator login/verification/submission and outcome acceptance.** Fixture evidence does not close them.

---

## Open defects

| ID | Defect | Owner file |
| --- | --- | --- |
| D1 | Nebius city picker is flagged for manual review. The prepared answer is a plain-text location while the widget is a picker, so the field is not actually ready. Also worth confirming the location is right for a role listed as Remote. | `page-inventory.mjs`, `runner.mjs` |
| D2 | Dedupe is URL-only. Cross-board dedupe by company + title is NEXT, so the same job from LinkedIn and the company site creates two records today. | `funnel.mjs` |
| D3 | RESOLVED: the store owns canonicalization and dedupe; UI and contract writes use the same Funnel store implementation. | `funnel.mjs`, `workstation-contract.mjs` |
| D4 | IMPLEMENTED: writer leases remain `claim.acquire`; the hourly pacer now uses `reserve()`. A real application start is not refunded, so no unsafe pacing `release()` was introduced. Existing rolling-limit, persistence and concurrency checks cover the rename. | `pacing.mjs`, `tasks.test.mjs` |

### D1 implementation progress — 2026-12-09

Country-qualified city-picker matching and committed Gravity control validation are implemented. Eight isolated Chrome checks cover ambiguity, failed read-back, inline labels, cancellation, assisted filling and discovery → Queue → T1 Drive without submitting. The archived Nebius task still needs live review and has other required fields outstanding; D1 live acceptance and G2/G3 remain OPEN. See [verification and reusable checks](docs/verification/2026-12-09-location-picker.md).

---

## Contract v1 — corrections

**Ownership, resolved.** The store owns canonicalization and dedupe. The funnel calls `job.canonicalize`, then `job.create` with the result; it holds no guard of its own. One code path, one place to fix a bug.

Tools, additive only, envelope carries `v: 1` and `schema: 1`:

```text
job.create  job.get  job.list  job.update  job.canonicalize  job.state
file.put  file.get  file.list
trace.open  trace.append  trace.close  trace.get
claim.acquire  claim.renew  claim.release
answer.get  answer.put
notify  flag.get
```

Added: `job.list` (the board cannot enumerate without it), `job.update` (nothing wrote field-level edits), `trace.get` (replay was unreachable), `answer.put` (the answer bank was read-only), `claim.renew`.

**Current contract coverage.** `claim.renew`, `job.list`, `job.update`, `trace.get`, and `answer.put` are implemented and covered by persistence, owner isolation, validation, filtering/pagination, and redaction checks. The existing HTTP routes use the same local store for the UI.

Rules:

- One writer per tab. `claim.acquire` arbitrates. A claim carries a 90-second TTL and must be renewed; a reaper releases expired claims and marks the job `operator_filled` for review, because an expired claim means a crash mid-fill.
- The claim key is the job ID, not a tab ID. Tab IDs differ per client; the job is the stable identity. Both clients resolve the key to their own tab handle.
- Dedupe lives only in `job.create`. Nothing else checks.
- `file.get` resolves reuse pointers server-side.
- Every record carries `schema: 1`. Traces redact before `trace.append`; the redaction set is the answer bank keys flagged `secret`, and a contract test asserts a known secret is absent from a written trace.
- Flags in `flags.json`, all false, read at runtime, one gate per call site. A flagged module may be imported but must not run. Log every flag read with its resolved value.
- The basic app writes every record shape even when it cannot use it, including traces it cannot replay.
- The fancy app is read-only until it passes the shared contract tests, then it may claim.

**Contract tests to add before G1 closes:** second client rejected on a claimed job; claim expires and is reaped; pre-submit assertion blocks a missing required field; duplicate detection beats retry; redacted trace lacks a seeded secret; `job.list` paginates and filters; a `schema: 1` record round-trips through every reserved stub field.

---

## Constraints the runner must satisfy

These were implicit and belong in writing.

- **Trusted events.** `dispatchEvent` yields `isTrusted: false` and some validators reject it. Key events go through CDP `Input.dispatchKeyEvent` / `Input.insertText`. React-style value setting (native setter + bubbled `input`) is the fallback for dumb fields only. Single-line fields strip newlines.
- **One debugger client per tab.** Opening DevTools on a driven tab detaches the session. Detect and warn.
- **Service worker lifetime.** MV3 workers die after ~30s idle. Run state lives in the app; the worker rehydrates from `chrome.storage.session` and heartbeats. Long waits use `chrome.alarms`, never `setTimeout`.
- **Frames and shadow roots.** Forms live in nested and cross-origin iframes and inside shadow roots, some closed. Fields are addressed by `(framePath, shadowPath, fingerprintHash)`, never by index. Closed roots need `DOM.getFlattenedDocument` with `pierce`.
- **Files are real paths.** `setFileInputFiles` needs a path on disk; resumes cannot be blobs in IndexedDB. Target the hidden input, not the styled button. Upload first, then re-snapshot, because several ATS parse and overwrite.
- **Pre-submit assertion.** If any mapped required field is empty, abort before clicking submit.
- **Duplicate detection.** Match "you already applied" strings to `Duplicate`, not `Failed`.
- **Captcha and challenge.** Detect via `grecaptcha` / `hcaptcha` / `turnstile` globals, `data-sitekey`, and `challenge-platform`; pause; never click the box and assume success.
- **Immutable `submitted_at`.** Set once, never edited by a later transition.
- **API down.** Generation unavailable routes the job to `Needs Answer`, never blocks parking.
- **Crash recovery.** Claim reaper as above; on restart, interrupted actions are reset and flagged.

### State enum additions

`Needs Account` · `Needs Human` · `Blocked` · `Duplicate` alongside existing `HELD` and `operator_filled`. Without these everything collapses into Failed and retryable becomes indistinguishable from terminal.

---

## Parallel-track rules

1. **Basic path first, always.** Fancy work never edits a basic-path file without running the basic tests.
2. **The basic app writes every record shape, even unused ones.**
3. **The fancy app earns the claim.** Same contract tests, then live.
4. **Version every record.** `schema: 1` on write. Migrate, never edit history.
5. **Stagger the days.** Collision resolves to the basic path.

**Watch:** both apps will want `job.create` — dedupe stays in the store. The fancy app will be tempting to run live early — read-only until contract tests pass. Flags left on after debugging — log every read with its value.

---

## Feature inventory

`NOW` was doing double duty for "exists" and "wanted", which is why the scope note contradicted the tables. Shipped items are now dated.

### Capture and entry

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| URL paste | SHIPPED | — |
| Bookmark button | SHIPPED | `job.create.source` |
| URL canonicalization | SHIPPED | store-owned per D3 |
| Duplicate guard, 180d | SHIPPED | `job.dedupe`, `prior_job_id` |
| Screenshot of posting at capture | STUB | `file.kind = posting_shot` |
| Posting text snapshot at capture | SHIPPED 2026-12-08 | Versioned `posting_text` artifacts, source/time/truncation metadata, job-record download; `backlog-provenance.test.mjs`, `funnel-workflow.test.mjs` |
| CSV of links import | IMPLEMENTED — pilot acceptance pending | `POST /api/funnel/import`; `funnel-workflow.test.mjs`; `job.create.batch` remains a contract proposal |
| Email-in address | LATER | `job.create.source = email` |
| Mobile share sheet / bookmarklet | LATER | same |
| OCR a posting screenshot | LATER | `file.kind = posting_shot` |
| Browser side panel instead of popup | NEXT | — |

### Discovery and sourcing

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Collector and discovery | SHIPPED | — |
| Resume discovery after manual sign-in | SHIPPED | job's review tab, discovery history |
| Cross-board dedupe by company+title | NEXT | `job.fingerprint` |
| Greenhouse board search | IMPLEMENTED — pilot acceptance pending | `POST /api/job-search`, `funnel.test.mjs` |
| Lever and Ashby direct board APIs | NEXT | `job.source_board` |
| RemoteOK, WeWorkRemotely RSS | NEXT | same |
| Query builder | NEXT | `search_profile` |
| Scheduler with per-run cap | NEXT | `run` |
| Auto-import for saved sources | IMPLEMENTED — pilot acceptance pending | `workstation-imports.mjs`, `workstation-imports.test.mjs`, `/api/funnel/import-settings` |
| Repost and ghost-job detection | NEXT | `job.repost_count`, `job.posted_at` |
| Job ID mapping across boards | STUB | `job.external_ids[]` |
| Posting diff between reposts | LATER | `job.snapshot_hashes[]` |
| Deadline extraction | NEXT | `job.apply_by` |
| HN "Who is hiring" | LATER | `job.source` |
| LinkedIn / Indeed saved searches | LATER | `job.source` |
| Referral link detection | LATER | `job.referral_url` |
| Company blacklist | NEXT | `company.blacklisted` |

### Matching and scoring

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Score 0–100 | NEXT | `job.score`, `job.score_parts` |
| Red-flag detection | NEXT | `job.flags[]` |
| Triage APPLY / MAYBE / SKIP | NEXT | `job.triage` |
| Salary floor filter | NEXT | `job.salary_*` |
| Work mode parse | NEXT | `job.work_mode` |
| Visa / sponsorship filter | NEXT | `job.sponsorship` |
| Staffing agency detection | NEXT | `job.is_agency` |
| Seniority normalization | NEXT | `job.seniority` |
| Skill taxonomy | LATER | `job.skills[]` |
| Cert / clearance flags | LATER | `job.certs[]`, `job.clearance` |
| Multi-profile personas | LATER | `profile.variant_id` |

### Generation

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Resume generation | SHIPPED | — |
| Cover letter generation | SHIPPED | — |
| Uncapped generation | SHIPPED | — |
| Posting + facts context for drafting | SHIPPED | `job.context_preview` |
| Resume reuse on similarity | NEXT | `file.reused_from`, `file.similarity` |
| Versioning with rollback | NEXT | `file.version` |
| Truthfulness guard | NEXT | `file.facts_used[]` |
| Plain-text variant | NEXT | `file.kind = resume_txt` |
| docx output | NEXT | `file.format` |
| ATS keyword coverage | NEXT | `file.ats_coverage` |
| ATS parse check | NEXT | `file.ats_parse_ok` |
| Model provenance on generated question-answer drafts | SHIPPED 2026-12-08 | Persisted `job.drafts[]` with provider model, requested alias, source, résumé and generation time; `backlog-provenance.test.mjs` |
| Model version on current generated draft artifacts | IMPLEMENTED — pilot acceptance pending | `file.model`, `requestedModel`, `generatedAt`; persisted/downloadable `answer_draft` files; `contract.test.mjs`, `backlog-provenance.test.mjs`. External résumé/cover generators must supply provenance when using `file.put`. |
| Changelog of emphasis | NEXT | `file.changelog` |
| Tone / length / language variants | LATER | `file.tone`, `file.length`, `file.lang` |
| Templates, compression, gap narrative, A/B | LATER | `file.template_id`, `file.bytes_after`, `file.narrative_type`, `file.variant_id` |

### Application execution

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| CDP fill | SHIPPED | — |
| Extension fill, flagged | SHIPPED (read-only until G1) | `flags.json` |
| Resolver tier chain | SHIPPED | `selector.tier` |
| Claim gate | SHIPPED | `claim` table |
| Read-back verification | SHIPPED | `trace.event.ok` |
| Trace recording, redacted | SHIPPED | — |
| Attach resume, paste cover letter | SHIPPED | — |
| Manual takeover handoff | SHIPPED | `job.state = operator_filled` |
| Answer bank | SHIPPED | `answer` table |
| No-submit gate | SHIPPED | — |
| Fallback to CDP fill | SHIPPED | — |
| Pre-submit required assertion | IMPLEMENTED - live acceptance pending | Mapped required fields block basic preparation; Drive blocks unresolved required controls. Value-free runner `assert` trace; same-tab recovery fixture |
| Duplicate-application detection | IMPLEMENTED - live acceptance pending | Visible already-applied notices verified in Drive fixtures; `app.error_kind = duplicate` |
| Trace replay | NEXT | `trace.replayable` |
| Selector library healing | NEXT | `selector` table |
| Confidence scoring per field | NEXT | `selector.confidence` |
| Long-answer cache | NEXT | `answer.hash` |
| Multi-file attach, portfolio, transcript | LATER | `file.kind` |

### Accounts and auth

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Sign-in handoff | SHIPPED | `job.state = operator_filled` |
| Account creation (automated) | IMPLEMENTED - supported auth-only forms; real employer acceptance pending | `account-automation.mjs`, exact-tab and private-flow fixtures |
| Throwaway password | IMPLEMENTED | Encrypted task/origin-bound credential; attempt persisted before input; explicit copy action |
| Reset reminder | IMPLEMENTED | Seven-day reminder after possible attempt; attested reset and retryable encrypted-credential removal |
| IMAP code capture | IMPLEMENTED - real mailbox configuration and connection check pending | TLS/read-only, sender/recipient/origin and UID checkpoint, expiry/ambiguity/replay limits; `mailbox.test.mjs` |
| Persistent Google mailbox sign-in | IMPLEMENTED - local desktop client and actual consent pending | Same-tab PKCE callback, encrypted refresh, read-only IMAP verification and revocation; `google-mail-oauth.test.mjs`; `docs/verification/2026-12-09-google-mail-oauth.md` |
| Session persistence check | NEXT | `account.session_seen_at` |
| Local vault, rotation | LATER | `account.vault_ref`, `account.rotated_at` |

### Communication

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Desktop notifications | SHIPPED | `notify.channel = desktop` |
| Follow-up drafts day 7 / 14 / close | NEXT | `outreach` |
| Recruiter contact discovery | NEXT | `contact` |
| Thank-you notes | NEXT | `outreach.kind` |
| Mail-merge CSV export | NEXT | — |
| Referral request, warm intro | LATER | `contact.relationship`, `contact.path_degree` |
| Telegram / Slack, digest | LATER | `notify.channel`, `digest` |

### Pipeline and tracking

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| CSV source of truth | SHIPPED | — |
| States incl. HELD, operator_filled | SHIPPED | `app.state` |
| Needs Human, Blocked, Duplicate, and Drive Held | IMPLEMENTED — pilot acceptance pending | `funnel-drive.test.mjs`, `workstation-ops.test.mjs` |
| Needs Account | IMPLEMENTED — pilot acceptance pending | Explicit state; Resume, Park, exact-tab and restart checks in `account-handoff.test.mjs`; existing human-input column preserved |
| Queue that never idles | SHIPPED | — |
| Files and versions used | SHIPPED | `app.files_used[]` |
| Immutable `submitted_at` | IMPLEMENTED — shared contract verified | Store-owned `submittedAt` projected as read-only `submitted_at` through create/get/list/update/state; clone and forged-write checks in `contract.test.mjs` |
| Stale warning day 7, next action + due | NEXT | `app.next_action_due` |
| Screenshot at submit | NEXT | `file.kind = submit_shot` |
| Rejection reason capture | NEXT | `app.rejection_reason` |
| JSON export backup | NEXT | — |
| Deadline / interview countdown | LATER | `job.apply_by`, `interview.at` |
| Streak, offer comparison, comp calc | LATER | `metric`, `offer` |

### Research, interview, offer

All LATER, unchanged: company dossier and signals, Glassdoor summary, salary benchmark, highlight-and-explain; per-job brief, STAR stories, predicted questions, questions to ask, mock voice interview, debrief; negotiation script, comps, deadline. Reserved via `company.*`, `prep.*`, `interview.*`, `offer.*`.

### Learning and corpus

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Trace corpus | SHIPPED | — |
| Drift detection | SHIPPED | `trace.drift` |
| Failure taxonomy | SHIPPED | `app.error_kind` |
| Metrics per host, 429 telemetry | NEXT | `metric` |
| Outcome → score feedback | LATER | `app.outcome` |

### Data and portability

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| MCP contract v1 | SHIPPED | — |
| schema version on every record | SHIPPED | — |
| Filesystem storage | SHIPPED | `storage.provider` |
| Local backups | IMPLEMENTED — deployment/restore check pending | Encrypted, authenticated offline snapshots and atomic restore-to-new-directory; per-project retention; `backup.test.mjs`, `deployment.test.mjs` |
| Drive provider | NEXT | `storage.provider` |
| Migration runner | NEXT | `migration` |
| Audit log | NEXT | `event` |
| OneDrive / S3 / fileserver, MCP resources | LATER | `storage.provider`, `resource` |

### Operator UX

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Drawer | SHIPPED | — |
| Park this | SHIPPED | — |
| Takeover shortcut | SHIPPED | — |
| Popup queue | NEXT | — |
| One-line status per job | NEXT | — |
| Funnel import and Data & API screens | IMPLEMENTED — pilot acceptance pending | `public/funnel.html`, `funnel-workflow.test.mjs` |
| Connected Drive and Glance | IMPLEMENTED — pilot acceptance pending | `WORKSTATION-SPEC.md`, `funnel-workflow.test.mjs`; layout preserved |
| Flag inspector with resolved values | NEXT | — |
| Quiet hours | NEXT | `schedule.quiet` |

### Reliability and ops

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| HELD state and notify | SHIPPED | — |
| File input retry-once | SHIPPED | — |
| Generation never blocks parking | SHIPPED | — |
| Contract tests | SHIPPED | — |
| Claim TTL and reaper | SHIPPED 2026-12-08; basic writer and deployed shared extension verified under G1 | `claim.expires_at`, `extension-runtime.mjs` |
| Redaction test | SHIPPED 2026-12-08 for seeded trace-value redaction; reserved metadata remains additive | `contract.test.mjs` |
| Health endpoint | SHIPPED 2026-12-08 | `GET /api/health`, `tasks.test.mjs` |
| Quiet-hours scheduling | NEXT | `schedule.quiet` |

### Cut

Multi-user, mobile app, i18n beyond one language, cloud sync, browser-native AI, résumé design studio, gamification, blockchain anything.

### Stub rules

- Reserved fields are nullable, carry no logic, and are marked `reserved: true` so nobody deletes them as dead.
- Every stub gets a contract test asserting it round-trips.
- A stub unused for 90 days keeps its field; half-written code drops and its test with it.

### Reality check

~130 items, roughly 60% will never ship. The true NOW set is the OPEN rows plus G1–G3, and that already exceeds five days. NEXT is the only post-day-5 commitment. STUB is free insurance bought with a field name today.

---

## Decisions needed

1. **Global serialization.** The current spec and runner allow one preparation at a time across all hosts. The default is five starts per hour and this workstation is configured for ten. A per-host cap or parallel sessions remain a future throughput decision.
2. **Nebius picker.** Fix the answer shape to a select-with-options, or move the field to manual permanently?
3. **Extension shipping.** `Extension fill` is flagged and read-only until G1, but it still needs a store review window. Is the extension a this-week deliverable or next?

---

## Changelog — 2026-12-05

Unchanged from the prior record except where noted by an open defect above.

- `chrome.mjs` attaches over CDP, reports failures, separates disconnect from closing.
- `launch-chrome.ps1` starts the dedicated profile and checks the same endpoint.
- `package.json` exposes the launcher.
- `browser-gates.mjs` recognizes visible auth and verification screens.
- `pacing.mjs` spaces writes, persists start timestamps.
- `.env.example` documents rate, interval, alert settings.
- `browser-fields.mjs` keeps shadow-root lookup and keyboard input, guards newlines.
- `runner.mjs` coordinates CDP, context, pacing, handoffs, takeover, submission tracking.
- `tasks.mjs` persists page copies, resets interrupted actions.
- `server.mjs` wires settings, exposes handoff and tab controls.
- `public/index.html` shows handoff alerts, Continue, prepared-tab controls, saved text, next eligible start.
- `apply.mjs` routes CLI jobs through the queue, spaces writes.
- `assist.mjs` passes context to the planner, honors pacing.
- `collector.mjs`, `discovery.mjs` collect through the connected Chrome.
- `page-inventory.mjs` captures open shadow roots, produces visible text.
- `funnel.mjs` carries captures into tasks, records outcomes.
- `master.mjs` includes captures and feedback in the advisory request.
- `feedback.mjs` puts applicant flags first, retains resolved flags, surfaces at final review.
- `recorder.mjs`, `resolver.mjs` record events and redacted snapshots, support template promotion, send drift back.
- `workstation-contract.mjs`, `contract.test.mjs`, `flags.json` add fixtures and defaults.
- `application-entry.mjs` identifies six application URL families, keeps posting and form captures, uses the verified ATS URL.
- Tests: `collector`, `demo`, `funnel`, `tasks`, `contract`. 48 passing.
- `README.md` documents startup and controls. `TODO.md` records the audit.
