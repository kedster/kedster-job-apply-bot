# Build: Workstation — unattended browser orchestration console

This specification describes the Workstation requirements and its integration with the Funnel.

The [release gates in TODO.md](TODO.md) apply in order. G1 covers shared claims and expiry recovery. Once G1 closes, G2 verifies a real employer flow with operator submission, followed by G3 for the manual confirmation fallback. The advanced autonomy tiers, canary-gated healing, and watchdogs below are target requirements. Current Chrome submission is operator-controlled.

## Posture
The operator walks away. The console must run for hours, heal known drift silently, and stop loudly on anything new. Every design choice serves glanceability, remote legibility, and bounded autonomy.

## Layout
Full-screen route `#/drive/:id`. Six regions, CSS grid, no overlap at 1024px or up.

```
┌────────────────────────────────────────────────────────────────────┐
│ HEADER  back · job identity · TIER BADGE · state · elapsed ·       │
│         attempts 1/3 · Take over · Pause · Stop · Abort · Theater  │
├──────┬────────────────────────────────────────┬────────────────────┤
│ STEP │ STAGE                                  │ TELEMETRY          │
│ RAIL │  canvas (16:10, screencast)            │  budget meters     │
│ 220  │  ─────────────────────────────────     │  host stats        │
│      │  FIELD BAR: label · value · tier · ✓   │  heal journal      │
│      │  escalation overlay when tripped       │  selector ladder   │
├──────┴────────────────────────────────────────┴────────────────────┤
│ ESCALATION TRAY — all jobs, collapsible, 3 rows max, newest first  │
└────────────────────────────────────────────────────────────────────┘
```

Header: 56px, sticky. Tier badge is a filled block, not a pill — `T2 RETRY` in 11px caps on a 2px left rule, because tier is the single most important fact about a run.

Step rail: one row per plan step, 24px, glyph + label. Glyphs: `·` pending, `▸` active, `✓` verified, `↻` healed (with tier letter), `!` escalated, `–` skipped. Healed rows carry the tier that succeeded, muted. Done steps collapse into a summary row after 5.

Stage: `#06080A`, 1px border that takes the state color — neutral running, amber awaiting, red escalated. Field bar directly under the canvas: field label, the literal value being written in mono, the tier used, and a verify glyph that flips to `✓` only on confirmed read-back. Verify glyph is the trust signal; it must animate nothing.

Telemetry panel, top to bottom:
1. Budget meters — attempts this step (1/3), re-resolves this job (0/2), host strike count (0/3). Horizontal bars, 6px.
2. Host stats — clean runs, heals today, escalations today, last heal tier. Mono numerals.
3. Heal journal — append-only, live, one line per heal: step, old selector → new selector, tier, verified. Scrolls.
4. Selector ladder — the current field's tier chain with the active rung marked and the ones tried struck.

Escalation tray: the away-from-desk surface. One row per escalated job across all runs: job, reason code, elapsed since trip, and three buttons — Fix now, Skip field, Park job. Collapsed to a count chip when empty.

**Glance mode** (`G`): full-bleed wall, one 180px block per active job, ordered red-amber-green. Block is a 4px left rule, the company in 20px, one 13px reason line, and elapsed. No controls except Park and Fix. Designed for a phone and for 1080p-over-VNC.

## Look
Cool near-black: ground `#0A0C0F`, panels `#11151A`, rules `#1F262E`, text `#D5DCE4`, muted `#8592A0`.
States: running `#3B82F6`, verified `#22C55E`, healed `#A78BFA`, awaiting `#F59E0B`, escalated `#EF4444`, parked `#64748B`.
Type: 14px base for anything status-bearing, 12px detail, 11px caps for badges with 0.06em tracking. Machine values — selectors, URLs, values, timers — in mono with tabular figures. 20px gutters, 8px rhythm, 6px radius, 1px rules only.
Flat. No gradients, no glass, no shadows except a single 2px lift on the tray. Motion 120ms on state change only, `prefers-reduced-motion` respected.
Never color alone: every state carries a glyph or word. Minimum 4.5:1 on all text. Nothing thinner than 1px. No hover-only affordances — this will be operated from a phone.

## Autonomy tiers — per host, earned
- **T0 OBSERVE** — never writes, records only.
- **T1 HEAL** — resolves through the ladder, writes, verifies.
- **T2 RETRY** — T1 plus automatic re-snapshot and retry on DOM and validation failures.
- **T3 SUBMIT** — T2 plus clicking submit unattended.

A host starts at T0. Promotion requires 3 consecutive clean verified runs with no escalation for that tier. Two consecutive failures demote one tier. Tier is per host and stored, never per job.

## Resolver ladder
Ordered, each rung scored:
1. exact stored selector for this fingerprint
2. `autocomplete` token
3. `name` / `id`
4. `aria-label` / `aria-labelledby`
5. `label[for]` text match
6. placeholder
7. ordinal within the enclosing fieldset
8. nearest-heading proximity

A rung is accepted only if **all** hold: the read-back value matches, the input type is compatible, and the rung's historical success on that host is ≥ 0.8. Otherwise try the next. Exhausted ladder → escalate `no_selector`.

## Heal acceptance
A successful heal is written to the selector library keyed by `(host, form_fingerprint, field_fingerprint)`. Promotion to a stable rung needs 3 consecutive verified successes. Demotion after 2 consecutive failures. The library is inspectable and each entry is revocable from the telemetry panel.

**Canary gate.** A fixture set of 12 saved forms runs on any library write. A heal that regresses a canary fixture is rejected and the field escalates instead.

## Failure classification
- **transport** (timeout, 429, 5xx) → backoff 2s→64s full jitter, 3 tries
- **DOM** (selector miss, detached node) → re-snapshot, re-resolve, one retry at next tier
- **validation** (inline error after write) → re-fill once, then escalate `validation`
- **gate** (auth wall, captcha, challenge) → handoff, do not retry
- **fatal** (404, "no longer accepting") → close tab, job to `Blocked`

## Always escalate — the "unless something changes" set
New host · unseen form fingerprint · required-field count changed · new required field appeared · ladder exhausted · 2 re-resolves on one job · step timeout · any gate · 3 consecutive jobs failing the same way (circuit breaker: pause the host, not the run).

## Watchdog
Per-step timeout 45s. Per-job budget 8 min. Stall detector: no mutation and no network for 12s → `stalled`. Navigation-hang: no `Page.frameNavigated` for 20s after a click → `nav_hang`. Every trip escalates with a screenshot and the last three journal lines. No watchdog trips silently.

## Escalation overlay
On trip: stage border goes red, the failing selector gets a 1px box with its label, and a 3-button bar appears in the field bar — Fix now · Skip field · Park job. Screenshot captured to the trace. Journal records reason code, tier history, and elapsed.

## Return-from-absence digest
On refocus after >10 minutes, a summary sheet: submitted (count), healed (count, with the tier used), escalated (count, linking the tray), parked. **Hold rule:** any submission where a heal touched a required field is held for review unless the host is T3 and the heal succeeded at tier 1 or 2. Confidently-wrong submissions are the main risk of self-healing, and this is the brake.

## Light footprint
Event-driven off CDP events, never a poll loop faster than 250ms. Screencast at 5fps unwatched, 10fps when the stage is visible, stopped when theater is closed. Screenshots only on escalation, submit, and the return digest — not per step. One browser, one tab, one active session. Selector library and host stats are the only growing stores, both bounded with 90-day decay.

## Acceptance
- Layout holds at 1024, 1280, 1920 with zero overlap and zero clipped text
- Every state distinguishable without color, at 100% zoom, in greyscale
- Ladder exhausts to escalation rather than guessing
- A regressing heal is rejected by the canary gate
- Circuit breaker pauses a host after 3 identical failures and leaves other hosts running
- Kill mid-heal, restart: no duplicate writes, library intact, job resumes at the same step
- Return digest fires correctly and holds the healed-required-field case
- Idle CPU under 2%, memory flat over 8 hours

## Connection to the Funnel

### Routes and ownership

| Route | Responsibility |
| --- | --- |
| `#/funnel` | Owns job state and renders board columns, filters, and selection. All Queue actions live here and write through `job.state`. |
| `#/drive/:id` | Shows exactly one job's session on a dedicated full-screen route. |
| `#/glance` | Projects the same active runs and escalation state onto the full-bleed wall. Enter through the Funnel or Drive and return to the originating surface. Its only job actions are Park and Fix. A direct visit without an originating surface returns to the Funnel. |
| `#/job/:id` | Shows the job record, including its Drive action, claim history, and escalation history. |

Start a Drive session only from a Queued job, using its Funnel card or job record. On entry call `claim.acquire` with the job ID. If someone already holds the claim, show a lock with the owner's name in its tooltip and disable Queue and Drive. Make the same owner detail available by keyboard or touch. A Drive deep link without a session redirects to the job record with a notice.

Leaving Drive keeps the session running. The application header and its target card show a live chip with the host tier, elapsed time, and state glyph. Browser Back restores the exact Funnel scroll position, column, filters, and selection.

### Session events and job state

Drive writes job outcomes through `job.state`. The Funnel derives the card's column from that state, with session details projected onto the target card.

| Session event | Funnel state or effect |
| --- | --- |
| Session armed | Running |
| Verification fails and the ladder retries | Keep Running and record a strike. |
| Session escalates | Needs Human, pinned at the top of the column. |
| Stop | Queued, with saved progress available on the next run. |
| Abort | Manual review, with the reason recorded. |
| Submission confirmed | Submitted, with an immutable confirmation timestamp. |
| Duplicate response | Duplicate |
| Posting gone | Blocked |
| Host circuit breaker trips | Move every Queued job on that host to Held and show a host banner. |

### Board, escalations, and digest

Keep Running expanded. Keep Needs Human and Held visible to the left of the other exception columns. Show each escalated job's reason and age at the top of Needs Human, with Fix now, Skip field, and Park job. Derive the Workstation tray from the same Needs Human jobs and make additional rows reachable by scrolling. Fix now opens the attached Drive session. Skip field and Park job write their outcomes through `job.state`.

Show the host tier in monospace on every card. Show a 96px last-frame thumbnail on the running session's target card only, refreshing every ten seconds. The dedicated Drive route hosts the live canvas. Give each active host breaker a visible banner with a Resume host action.

Link the submitted, healed, escalated, and parked entries in the return digest to their respective prefiltered Funnel views.

### Queue safeguards

Bulk Queue skips claimed or escalated jobs, jobs on hosts with a tripped breaker, and jobs on T0 hosts. Show the reason on every skipped row. Warn when the bulk action targets more than ten jobs on one host. Enforce host admission so at most one session on a host can run above the threshold.

### Import and Data/API settings

Expose an Import entry from the Funnel with visible routes to CSV import, Kedster import, and auto-import. Provide a visible Data/API settings entry for source configuration and write-only tokens. Accept a token for storage or replacement and keep its stored value out of the settings UI and responses.

### Integration acceptance

- Follow the Funnel card and job record routes to Drive, verify claim conflicts and sessionless redirects, and navigate back with the original board state restored.
- Observe a run from the Funnel and Glance while the session continues. The same job state, live chip, and escalation appear wherever relevant.
- Exercise every session event in the table and verify the resulting column, progress or timestamp, and escalation or breaker details.
- Verify the target card's thumbnail cadence, the persistent exception columns, the tray actions, and each digest filter.
- Verify the individual Bulk Queue skip reasons, the host warning, and the host admission limit.
- Open the three import paths and verify source configuration and token replacement from Data/API settings.
