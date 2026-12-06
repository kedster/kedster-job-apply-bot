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
