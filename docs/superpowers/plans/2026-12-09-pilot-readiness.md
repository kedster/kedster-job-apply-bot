# Pilot readiness implementation plan

> **For agentic workers:** Use `superpowers:executing-plans` to implement this plan task by task. The user has authorized autonomous implementation, review, push and deployment. Workflow mapping and live pilot testing follow this implementation phase.

**Goal:** Close the remaining core operational gaps and produce an evidence-based implementation checklist for the pilot.

**Architecture:** Keep the existing Node stores, shared contract, operator-controlled submission and Funnel design. Add encrypted offline snapshots to guarded deployment, project shared read metadata from store-owned values, distinguish account gates using the existing handoff, and remove the pacing/claim naming collision. Reconcile stale TODO implementation claims without fabricating live acceptance.

**Tech stack:** Node ESM, native crypto/filesystem, Windows DPAPI, PowerShell deployment and isolated Puppeteer fixtures.

**Spec:** `TODO.md` OPEN requirements and `WORKSTATION-SPEC.md`. NEXT/LATER, T2/T3 autonomy, canary healing and watchdog acceptance retain their stated roadmap scope.

## Constraints and review focus

- Preserve the Funnel layout and all local private notes and résumé files.
- No real employer account creation, credential email access or application submission during fixture verification. G2/G3 remain pending the user-requested pilot phase.
- Backups must recover app stores, profile, attachments and traces together, exclude the running Chrome profile and test/cache/backup trees, encrypt secrets and reject traversal, symlinks, corruption and overwrites.
- Guarded restart must restart this app even if backup fails; report that failure rather than presenting a successful backup.
- Shared submission time is a read-only alias of the first store-owned timestamp; file reuse retains original provenance.
- An account gate must retain its exact task/tab and route to human input; it cannot accidentally become retryable or claimable.
- Test real persistence and local browser behavior; use no paid models or employer writes.

## Task 1: Encrypted, recoverable local snapshots

Files: new `backup.mjs`, `backup.test.mjs`, `deploy/backup-workstation.mjs`; reuse DPAPI from `login-vault.mjs`; modify `deploy/start-workstation.ps1`, `package.json`, README.

- [ ] Write failing archive/restore tests: all selected stores and secrets round-trip, Chrome/cache excluded, plaintext secrets absent, corruption/traversal/duplicate entries and existing restore destination rejected, symlinks rejected, bounded retention, Windows production encryption round-trip.
- [ ] Implement `createBackup({projectRoot,destination,profilePath,dataFile,traceRoot,keep})`, `verifyBackup(path)` and `restoreBackup(path,target)`; protect a random AES-GCM key with CurrentUser DPAPI, gzip the versioned file manifest, publish atomically and prune only recognized verified archives after success.
- [ ] Wire offline CLI and normal guarded restart. Backup only after the app has stopped; always restart on a failed snapshot and surface the failure. Provide verify and restore-to-new-directory commands.
- [ ] Run focused tests and restore an actual encrypted snapshot to an isolated directory before claiming recoverability.

## Task 2: Shared history and provenance

Files: `workstation-contract.mjs`, `contract.test.mjs`, applicable attachment/draft integration.

- [ ] Write failing tests for immutable shared `submitted_at` across get/list/state, transitions and reload; invalid timestamp writes rejected.
- [ ] Project the alias from Funnel `submittedAt` without adding a second mutable store.
- [ ] Write failing tests for generated file model metadata validation, persistence and reuse. Preserve original source metadata when reusing bytes; do not label uploaded files as generated.
- [ ] Implement the minimal producer integration supported by current generation code; explicitly record any unsupported artifact producer instead of closing it falsely.

## Task 3: Account handoff and pacing clarity

Files: `funnel.mjs`, relevant `server.mjs` guards, `public/funnel.html` status mapping (no layout changes), `funnel-drive.test.mjs`, `pacing.mjs`, `runner.mjs`, `tasks.test.mjs`.

- [ ] Write failing isolated tests for signup gate → Needs Account, exact-tab Continue, no submit, queue rejection, restart recovery and claim contention.
- [ ] Add account state through existing handoff and projection. Keep signup, CAPTCHA and verification operator-controlled until an explicit account automation workflow exists.
- [ ] Rename pacing `claim()` to `reserve()` with existing persisted rolling-limit behavior. Do not implement a refund that would erase a real application start.
- [ ] Run relevant basic and contract tests.

## Task 4: Reconcile, verify and deploy

- [ ] Audit all OPEN entries against actual producers, endpoints, UI and existing/new fixture tests. Distinguish implemented, missing configuration, live acceptance and future work; retain historical evidence and private edits.
- [ ] Record per-file counts, reusable verification commands, any unimplemented OPEN items and a precise implementation/pilot boundary in Markdown.
- [ ] Run full `npm test`, request one independent branch review, resolve important findings with red/green tests and verify the full suite.
- [ ] Safely merge, push and verify remote SHA. Restart only idle port 3002, verify health SHA, encrypted backup/restore and unchanged job/task outcomes.

## Execution ledger

Pre-flight: Task 2 consumes Funnel's existing `submittedAt`; Task 3 consumes existing `awaiting_approval` and handoff history; Task 1 is offline and does not add a live writer. No new dependencies.

Ruling: use the existing stack and an isolated checkout; the user has already delegated routine implementation decisions and asked to defer mapping and pilot testing. The archive excludes Chrome cookies/profile, whose live locking and account portability are different from app-store recovery; the restored application names the existing dedicated Chrome separately.

Checkpoint: Tasks 1–3 implementation and fixture verification complete; actual live-store recovery/deployment remains in Task 4. Final reviewed suite: `npm test` → 183/183 passed, 0 skipped. Review findings fixed: dependency completeness, ancestor links, atomic publication, offline listener detection, per-project retention, GCM tag length, immutable creation results, basic account Resume/Park and terminal cached-session recovery. Details and per-file counts: `docs/verification/2026-12-09-pilot-readiness.md`.

Ruling: the user explicitly requires signup and IMAP automation before the pilot. Continue in `2026-12-09-signup-mail-automation.md`; combine deployment after that implementation so the running application receives a single reviewed update. G2/G3 remain live acceptance work.

Deployment completed with the signup/mail phase at runtime commit `8abfd05`. Full suite: 214/214. Guarded restart, actual encrypted backup verification, isolated restored-app startup and unchanged 147 job / 3 task outcomes passed. Runtime commit pushed and remote SHA verified. Real mailbox setup is still required; G2/G3 are not closed. See `docs/verification/2026-12-09-signup-mail-readiness.md` for the final evidence and the reusable workflow template.
