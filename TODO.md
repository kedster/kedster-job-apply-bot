# Workstation acceptance checklist

| Requirement | Before | Current implementation |
| --- | --- | --- |
| Browser connection | FAIL. `Runner.#ensureBrowser` used a Puppeteer launcher, and the collector, discovery, and CLI could launch separate browsers. | [x] `chrome.mjs:connectChrome` attaches to the running Chrome at `http://localhost:9222`. The project launcher uses port 9222 and `data/chrome-cdp`. A failed connection points to the launcher. Shutdown disconnects. |
| Human control | PARTIAL. `Runner.#approveThenSubmit` waited for approval and then clicked Submit. Verification and stalled email codes had no dedicated handoff. | [x] `Runner.#prepareForManualSubmission` leaves the prepared tab open and tracks the operator's submission confirmation. Verification, sign-in, CAPTCHA, and mouse activity hand off the current tab. Other jobs can advance. Continue resumes the same tab after verification, and late email verification raises an alert. |
| Pacing | PARTIAL. `Runner.#loop` serialized jobs, with neither a field delay nor a rolling hourly limit. | [x] `Runner.#loop`, `ApplicationPacer.claim`, and `fieldPacer` enforce one preparation at a time, a configurable field interval, and a persistent rolling hourly limit (5 by default). A handoff resumes in its original slot. |

## Site-specific checks

- [x] Started the dedicated Chrome, attached at port 9222, disconnected, and verified that the launcher finds the still-running browser.
- [x] Passed all 46 automated tests after adding CDP traces and drift mapping, including the rolling limit, mouse handoff, late email alert, and manual submission confirmation.
- [ ] Verify on the real employer flow when the operator is ready to sign in, handle verification, and submit. Local fixture tests use a fake employer and a real Chrome CDP connection.
- [ ] For an employer confirmation the workstation cannot recognize, verify it in Chrome and mark the funnel job submitted manually.
  - Regression coverage verifies that manual confirmation updates the linked task and prevents it from being queued again.

## Changes — 2026-12-05

- `chrome.mjs` attaches over CDP, reports connection failures, and separates disconnect from closing a test browser.
- `launch-chrome.ps1` starts the dedicated Windows Chrome profile and checks the same loopback endpoint the Node client uses.
- `package.json` exposes the Chrome launcher.
- `browser-gates.mjs` recognizes visible authentication and verification screens.
- `pacing.mjs` spaces writes and persists application start timestamps.
- `.env.example` shows the rate, field interval, and verification alert settings.
- `browser-fields.mjs` keeps open shadow-root lookup and keyboard-based input, and guards against newlines in single-line fields.
- `runner.mjs` coordinates CDP, browser context, field pacing, nonblocking handoffs, mouse takeover, and manual submission tracking.
- `tasks.mjs` persists page copies and resets interrupted actions for a fresh browser tab.
- `server.mjs` wires the settings and exposes handoff and Chrome tab controls.
- `public/index.html` shows handoff alerts, Continue, prepared-tab controls, saved page text, and the next eligible start time.
- `apply.mjs` routes CLI jobs through the workstation queue and spaces configured field writes.
- `assist.mjs` passes captured context to the field planner and honors field pacing.
- `collector.mjs` and `discovery.mjs` collect results and rendered form context through the connected Chrome.
- `page-inventory.mjs` captures open shadow roots and produces the task's visible text copy.
- `funnel.mjs` carries browser captures into tasks and records preparation and submission outcomes.
- `master.mjs` includes task captures and feedback in its advisory request.
- `collector.test.mjs`, `demo.test.mjs`, `funnel.test.mjs`, and `tasks.test.mjs` cover collection, Chrome attachment, handoffs, pacing, retained tabs, and operator submission.
- `README.md` documents startup, controls, and expected outcomes.
- `TODO.md` records the audit and remaining live-site verification.
- Nebius follow-up in `page-inventory.mjs`, `runner.mjs`, `discovery.mjs`, `public/index.html`, and `tasks.test.mjs` excludes site navigation from correction and discovery, skips old site-search corrections, and flags the required city picker for manual review.
- Browser-first review in `runner.mjs`, `server.mjs`, `discovery.mjs`, `funnel.mjs`, and `public/index.html` uses the user's existing Chrome session, keeps one visible review tab per inspected job, stores blocked-page captures, and defers a site after HTTP 429. `funnel.test.mjs` verifies the retained tab and retry window, and `README.md` explains the new control.
- Feedback priority in `feedback.mjs`, `master.mjs`, `runner.mjs`, `server.mjs`, `assist.mjs`, `apply.mjs`, and `public/index.html` puts applicant flags first in agent context, retains resolved flags for rechecks, and surfaces them during final review. `tasks.test.mjs` verifies the master and fill handoffs.
- CDP recording in `recorder.mjs`, tiered resolution in `resolver.mjs`, and Trace review in `runner.mjs`, `server.mjs`, and `public/index.html` capture application events and redacted snapshots, support explicit template promotion, and send drifted mappings back to the operator. `page-inventory.mjs`, `assist.mjs`, and `browser-fields.mjs` supply field descriptors for the configured and AI-assisted paths. `.gitignore`, `README.md`, and `tasks.test.mjs` cover local trace storage, usage, and verification.
- Store contract work in `workstation-contract.mjs`, `contract.test.mjs`, `package.json`, and `flags.json` adds the app-side tool fixtures and defaults. `funnel.mjs`, `funnel.test.mjs`, `runner.mjs`, `server.mjs`, `apply.mjs`, `assist.mjs`, and `recorder.mjs` wire dedupe, claims, notifications, file records, and traces into the basic path. `README.md` and `TODO.md` record the remaining transport and migration work. All 48 tests passed.
- ATS routing in `application-entry.mjs`, `discovery.mjs`, `assist.mjs`, `funnel.mjs`, `server.mjs`, and `public/index.html` identifies six application URL families, keeps the employer posting and form captures, and uses the verified ATS URL for filling. `funnel.test.mjs` covers the URL rules and a cross-origin Chrome fixture. `README.md` explains the routing and operator boundary. The public [ApplyPilot workflow overview](https://github.com/Pickle-Pixel/ApplyPilot#how-stages-work) informed the site-routing approach.

## Parallel-track rules

1. **Basic path first, always.** Fancy work never edits a file the basic path depends on without running the basic tests.
2. **The basic app writes every record shape, even unused ones.** It records traces it can't replay, writes `claim` even when it's the only writer, and calls `notify` even when only the drawer shows it. Data has to exist for the fancy app to consume.
3. **The fancy app earns the claim.** It passes the same contract tests before it fills a live tab. Until then it's read-only.
4. **Version every record.** `schema: 1` on write. When the contract changes, migrate; never edit history.
5. **Stagger the days.** The 5-day plan is the basic path. The fancy app gets its own timeline, and when they collide the basic path wins that day.

## What to watch

- **Both apps will want to own `job.create` logic.** Keep dedupe in the store, only there.
- **The fancy app will be tempting to start live too early.** Read-only until contract tests pass is the guardrail.
- **Flags left on after debugging.** Log every flag read with the resolved value so you can see what actually ran.

## MCP contract v1

```text
Two apps, one store. Both talk only to the MCP server; neither talks to
the other.

Contract v1 is the MCP tool set below, versioned, additive only:
job.create, job.get, job.canonicalize, job.state, file.put, file.get,
file.list, trace.open, trace.append, trace.close, claim.acquire,
claim.release, answer.get, notify, flag.get

Rules:
- One writer per tab. claim.acquire arbitrates, recorded in the store.
- Basic app holds the claim by default; the fancy app only when
  extension.fill is on for that host.
- Duplicate checking lives only in job.create.
- file.get resolves reuse pointers server-side.
- Every record carries schema: 1.

Flags in flags.json, all false, runtime read, one gate per call site. The
basic path never imports a flagged module.

The basic app writes all record shapes even when it cannot use them,
including traces it cannot replay.

Fancy app is read-only until it passes the shared contract tests, then it
may claim.

Build the contract tests first: one fixture per tool, run against the
store, run by both apps.
```

### Basic app implementation

- [x] App-side fixtures cover all 15 v1 tool names. Run `npm run test:contract`.
- [x] The basic runner records tab claims, drawer notifications, attachments, and versioned traces. The funnel owns the canonical URL guard and the 180-day window.
- [ ] Run the shared contract through Kedster MCP and the extension. Extension claims stay disabled until both clients pass.
- [ ] Finish the record migration and any reserved shapes outside the fixture coverage. Keep existing history intact.

## Feature inventory

Statuses: NOW this week · NEXT after day 5 · LATER · STUB reserve the shape now so it stays buildable · CUT not worth keeping alive.

The stub column is the answer to your MCP question: each future feature keeps a field or table reserved now, so the feature can land later without a migration.

### Capture and entry

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| URL paste | NOW | — |
| Bookmark button | NOW | `job.create.source` |
| URL canonicalization | NOW | — |
| Duplicate guard, 180d | NOW | `job.dedupe`, `prior_job_id` |
| Screenshot of posting at capture | STUB | `file.kind = posting_shot` |
| CSV of links import | NEXT | `job.create.batch` |
| Email-in address | LATER | `job.create.source = email` |
| Mobile share sheet / bookmarklet | LATER | same source enum |
| OCR a posting screenshot | LATER | `file.kind = posting_shot` |
| Browser side panel instead of popup | NEXT | — |

### Discovery and sourcing

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Existing collector and discovery | NOW | — |
| Greenhouse, Lever, Ashby board APIs | NEXT | `job.source_board` |
| RemoteOK, WeWorkRemotely RSS | NEXT | same |
| HN "Who is hiring" | LATER | same |
| LinkedIn / Indeed saved searches | LATER | `job.source = linkedin` |
| Query builder | NEXT | `search_profile` table |
| Scheduler with per-run cap | NEXT | `run` table |
| Cross-board dedupe by company+title | NEXT | `job.fingerprint` |
| Job ID mapping across boards | STUB | `job.external_ids[]` |
| Repost detection | NEXT | `job.repost_count` |
| Ghost-job detection | NEXT | `job.repost_count`, `job.posted_at` |
| Posting diff between reposts | LATER | `job.snapshot_hashes[]` |
| Deadline extraction | NEXT | `job.apply_by` |
| Referral link detection | LATER | `job.referral_url` |
| Company blacklist | NEXT | `company.blacklisted` |

### Matching and scoring

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Score 0–100 | NEXT | `job.score`, `job.score_parts` |
| Red-flag detection | NEXT | `job.flags[]` |
| Triage APPLY NOW / MAYBE / SKIP | NEXT | `job.triage` |
| Salary floor filter | NEXT | `job.salary_min/max/currency/period` |
| Remote / hybrid / onsite parse | NEXT | `job.work_mode` |
| Seniority normalization | NEXT | `job.seniority` |
| Skill taxonomy mapping | LATER | `job.skills[]` |
| Visa / sponsorship filter | NEXT | `job.sponsorship` |
| Cert requirement flags | LATER | `job.certs[]` |
| Clearance requirement | LATER | `job.clearance` |
| Staffing agency detection | NEXT | `job.is_agency` |
| Multi-profile personas (IC vs manager) | LATER | `profile.variant_id` |

### Generation

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Resume generation | NOW | — |
| Cover letter generation | NOW | — |
| Uncapped generation | NOW | — |
| Resume reuse on similarity | NEXT | `file.reused_from, file.similarity` |
| Versioning with rollback | NEXT | `file.version` |
| Changelog of emphasis | NEXT | `file.changelog` |
| Truthfulness guard | NEXT | `file.facts_used[]` |
| Tone variants | LATER | `file.tone` |
| Length variants | LATER | `file.length` |
| Language variants | LATER | `file.lang` |
| Company-specific templates | LATER | `file.template_id` |
| Plain-text resume variant | NEXT | `file.kind = resume_txt` |
| docx output | NEXT | `file.format` |
| Compression to size limit | LATER | `file.bytes_after` |
| ATS keyword coverage | NEXT | `file.ats_coverage` |
| ATS parse check | NEXT | `file.ats_parse_ok` |
| Gap explanation drafts | LATER | `file.narrative_type` |
| Career-change framing | LATER | same |
| Return-to-work framing | LATER | same |
| A/B test resume variants | LATER | `file.variant_id, app.outcome` |

### Application execution

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| CDP fill | NOW | — |
| Extension fill, flagged | NOW | — |
| Resolver tier chain | NOW | `selector.tier` |
| Claim gate | NOW | `claim table` |
| Read-back verification | NOW | `trace.event.ok` |
| Trace recording | NOW | — |
| Attach resume | NOW | — |
| Paste cover letter | NOW | — |
| Manual takeover handoff | NOW | `job.state = operator_filled` |
| Trace replay | NEXT | `trace.replayable` |
| Selector library healing | NEXT | `selector table` |
| Confidence scoring per field | NEXT | `selector.confidence` |
| Answer bank | NOW | `answer table` |
| Long-answer cache | NEXT | `answer.hash` |
| Multi-file attach | LATER | `file.kind enum` |
| Portfolio / writing sample / transcript | LATER | same |
| No-submit gate | NOW | — |

### Accounts and auth

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Account creation | NOW | `account table` |
| Throwaway password | NOW | `account.password_mode` |
| Reset reminder | NOW | `account.reset_due` |
| IMAP code capture | NOW | `mail table` |
| Session persistence check | NEXT | `account.session_seen_at` |
| Optional local vault | LATER | `account.vault_ref` |
| Credential rotation | LATER | `account.rotated_at` |

### Communication

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Follow-up drafts day 7 / 14 / close | NEXT | `outreach table` |
| Recruiter contact discovery | NEXT | `contact table` |
| Referral request drafts | LATER | `contact.relationship` |
| Warm-intro path detection | LATER | `contact.path_degree` |
| Thank-you notes | NEXT | `outreach.kind` |
| Mail-merge CSV export | NEXT | — |
| Telegram / Slack notify | LATER | `notify.channel` |
| Desktop notifications | NOW | `notify.channel = desktop` |
| Daily digest | LATER | `digest table` |

### Pipeline and tracking

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| CSV source of truth | NOW | — |
| States incl. HELD and operator_filled | NOW | `app.state enum` |
| Queue that never idles | NOW | — |
| Stale warning at day 7 | NEXT | `app.next_action_due` |
| Next action with due date | NEXT | same |
| Screenshot at submit | NEXT | `file.kind = submit_shot` |
| Which files and versions used | NOW | `app.files_used[]` |
| Rejection reason capture | NEXT | `app.rejection_reason` |
| Deadline countdown | LATER | `job.apply_by` |
| Interview countdown | LATER | `interview.at` |
| Streak / goal tracking | LATER | `metric table` |
| Offer comparison | LATER | `offer table` |
| Total comp calculator | LATER | `offer.components` |
| Export JSON backup | NEXT | — |

### Research and intel

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Company dossier | LATER | `company.dossier` |
| Funding / headcount trend | LATER | `company.signals` |
| Layoff history | LATER | `company.signals` |
| Glassdoor summary | LATER | `company.reviews_summary` |
| Salary benchmark from collected data | LATER | `job.salary_* already collected` |
| Highlight-and-explain on a posting | LATER | — |

### Interview

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Per-job brief | LATER | `prep table` |
| STAR stories from work history | LATER | `prep.star` |
| Predicted questions | LATER | `prep.questions` |
| Questions to ask them | LATER | `prep.ask_them` |
| Asked-question tracking | LATER | `interview.questions_asked` |
| Mock interview, voice | LATER | `interview.mode` |
| Post-interview debrief | LATER | `interview.debrief` |

### Offer and negotiation

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Negotiation script | LATER | `offer.script` |
| Comp benchmarks | LATER | `offer.comps` |
| Deadline tracking | LATER | `offer.expires_at` |

### Learning and corpus

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Trace corpus | NOW | — |
| Drift detection | NOW | `trace.drift` |
| Outcome → score feedback | LATER | `app.outcome` |
| Metrics per host | NEXT | `metric table` |
| Failure taxonomy | NOW | `app.error_kind` |

### Data and portability

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| MCP tool contract v1 | NOW | — |
| schema version on every record | NOW | — |
| Filesystem storage | NOW | `storage.provider` |
| Drive provider | NEXT | same |
| OneDrive / S3 / fileserver | LATER | same |
| Migration runner | NEXT | `migration table` |
| Audit log | NEXT | `event table` |
| MCP resources for other agents | LATER | `resource definitions` |

### Operator UX

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| Drawer | NOW | — |
| Popup queue | NEXT | — |
| "Park this" button | NOW | — |
| Takeover shortcut | NOW | — |
| One-line status per job | NEXT | — |
| Flag inspector showing resolved values | NEXT | — |
| Quiet hours | NEXT | `schedule.quiet` |

### Reliability and ops

| Feature | Status | Keeps alive via |
| --- | --- | --- |
| HELD state and notify | NOW | — |
| File input retry-once | NOW | — |
| Generation never blocks parking | NOW | — |
| Fallback to CDP fill | NOW | — |
| Rate-limit telemetry per host | NEXT | `metric.host_429` |
| Health endpoint | NEXT | — |
| Backups | NEXT | — |
| Contract tests | NOW | — |

### Cut

Multi-user, mobile app, i18n beyond one language, cloud sync, browser-native AI, résumé design studio, gamification, blockchain anything.

### Stub rules

- Reserved fields are nullable and carry no logic until the feature lands.
- Every stub gets a contract test asserting it round-trips.
- Stubs are declared in the schema with a reserved: true marker so nobody deletes them as dead.
- If a stub survives 90 days unused, keep the field and drop any half-written code.

### Reality check

That's about 130 items. Roughly 60% will never ship. The NOW set is 38 of them and already fills your five days — so treat NEXT as the only thing you commit to after day 5, and STUB as free insurance you get by typing a field name today.

### Scope and implementation notes

- This inventory records target statuses. Implementation and acceptance are tracked in the workstation checklist.
- The Kedster MCP extension is a separate track. Its NOW entry does not authorize live writes before the shared contract tests pass.
- Reconcile the Accounts and auth entries with the basic app’s manual sign-in and verification boundary before implementing them.
- The current basic app keeps its existing store until the shared store contract and migration path are verified.
