# Operational release implementation plan

> For agentic workers: use superpowers:executing-plans and test-driven development. Work continuously through the tasks; use one independent final review.

**Goal:** Deliver and verify the current workstation release, close G1 with the actual Chrome client, and prepare G2/G3 employer acceptance for operator completion.

**Scope authority:** TODO.md acceptance gates G1 → G2 → G3, WORKSTATION-SPEC.md, and the user's request for functional completion and deployment. Preserve the loved Funnel board. Application submission remains operator-controlled.

## Tasks

1. Preserve the cancelled Process Maps dependency edits under ignored `data/`, and remove only those known edits from the release candidate. Preserve the original TODO D1 detail and four personal resumes.
2. Extend the shared claim API with acquisition by the canonical URL of an existing queued Funnel job. The store still arbitrates by its stable job ID and canonical CDP target. Add authenticated review-on-release/abandon semantics so extension activity cannot leave an auto-retryable filled job.
3. Implement `withSharedTabClaim` in a project-owned extension runtime. Use the existing gateway adapter, bounded requests, 30-second renewal, absolute expiry, and an extension-isolated permit checked before each write. Failed cancellation must retain the lease until expiry; failed renewal must never fall back to the separate MCP claim store.
4. Add a narrowly scoped migration/deployment tool for the existing client at `D:/CoverLetterAI/extension`: back up and hash its exact affected files, add the runtime/adapter, replace only `withTabClaim` and its two writer guards/call sites, and add the debugger permission needed for ID resolution. Preserve every unrelated file and existing local edit. Store the migration implementation in this repository; do not commit the other repository's staged/private files.
5. Verify the actual migrated client in temporary Chrome against this server: both writer acquisition orders, conflicting job/tab handles, normal handoff to review, renewal, cancellation and expiry. Then configure the pinned installed extension and a separate random credential locally, install/reload that client in the dedicated workstation Chrome, and verify deployed claims without touching an employer form. G1 closes only on this evidence.
6. Complete missing local release contract handlers and operational diagnostics needed by the TODO, with meaningful regression coverage. Run the full suite and the existing Kedster integration. Review the complete changes, restart only idle port 3002, verify health/features, commit/push only verified project work and check remote SHA.
7. Once G1 passes, inspect the existing employer records and prepare the live acceptance flow. Stop at required operator login/verification/submission, with the original tab and reviewable form ready. Record actual evidence for G2/G3; never replace live acceptance with fixture results.

## Initial state and rulings

- Base `632543a`; upstream current. Last committed suite: 118 tests passed. Live port 3002 idle with 2 done tasks and 75 jobs. Other services on 3000/3001 remain running.
- The installed client is `eilgkpmmnpjmjbebdmpmeklehhblpkfl`, path `D:/CoverLetterAI/extension`. The dedicated Chrome currently has the Login Recorder only. Migration must be verified in the dedicated browser before employer work.
- KedsterMCP and CoverLetterAI have extensive unrelated uncommitted/staged work. Their repositories must not be reset, broadly staged, committed, pushed, or restarted by this task.
- The cancelled Process Maps request left only a Mermaid dependency/lockfile change; server changes and new map files have already been removed outside this turn. Preserve a backup before removing that dependency-only diff.

## Execution evidence

- Tasks 1–4 complete: cancelled dependency edits backed up/restored; URL-to-existing-job binding, review handoff, shared lifecycle and guarded five-file migration implemented with regression coverage.
- Task 5 complete: actual copied client and native popup passed both acquisition orders, renewal and cancellation; actual migrated field writers reject inactive, expired and foreign permits. Installed extension migrated with backup `data/extension-backups/2026-12-08T20-09-11-634Z-36fb4201-23ef-4541-86a3-71690bdb8a89`. Dedicated Chrome started with the one-time deployment option. Deployed opposing-writer verification passed; persisted production pairing was read back, and production authentication rejected an unknown fixture job with 404. Employer records unchanged.
- Task 6 complete: four missing contract handlers and /api/health implemented. Full suite 130/130 passed. Existing Kedster integration and actual shared-client integration passed. Review findings fixed: recheck/answer edits stranding operator review, and restart ignoring extension claims. Logon task installed and its already-running guard returned 0. Runtime release `933497a5499dbccfb87045467938699f6df94438` was pushed and remotely verified; port 3002 restarted on PID 85660 and health reported that exact SHA. Funnel and Workstation returned HTTP 200. All 75 jobs were preserved; a separate failed task created during the session before deployment was left untouched.
- Task 7 pending operator outcome: asynchronous question asks whether the existing prepared Nebius application was submitted, not submitted, or another existing job should be used. No employer retry, login, submission or manual outcome assertion has been made. G2/G3 remain open.
- Fixture diagnostic: after native popup use, background extension pages pause animation-frame polling. Explicit timer polling fixed an integration wait that showed `holding:true`, completed MCP `job.get`, and one valid claim; runtime behavior was correct.
- Preservation: external KedsterMCP/CoverLetterAI repositories have not been broadly staged, reverted, committed, pushed or restarted. Only the five migrated installed-extension files were changed, with exact originals backed up. Personal TODO D1 detail and four resumes remain local and uncommitted.
- Final deployment review found and fixed a cleanup edge: unsuccessful navigation/original-connection reads cannot clear a pairing; restoration requires a captured snapshot and an attempted temporary write. The installed-client verifier passed again. The logon task's already-running guard was exercised; `LastTaskResult` is 0.
