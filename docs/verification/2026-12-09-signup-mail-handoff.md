# Signup and mailbox automation: work in progress

Recorded December 9, 2026. This is a handoff record, not a completion certificate.

## Location and deployment

- Implementation workspace: `.worktrees/readiness`, branch `codex/pilot-readiness`.
- Recovery and core readiness checkpoint: `247d82e`.
- Signup, mailbox automation, and subsequent review corrections remain uncommitted in that worktree.
- Last recorded deployed main commit: `d14fa077a3151437b70ca38a5a93c23074f8d712`. Current deployed health has not been rechecked during this blocked phase.
- Preserve the main checkout's private `TODO.md` edit and four untracked resume files. Do not stage them with this implementation.

## Verification evidence and limits

- Core readiness checkpoint: full suite, 183 tests passed.
- Initial signup implementation: full suite, 198 tests passed before review corrections.
- After the main review corrections: combined account and mailbox focused suite, 28 tests passed.
- Two subsequently added focused cases passed: code-widget automatic submission, and capture privacy epochs.
- The reviewed full-suite result has now been collected: **213 passed, 0 failed, 0 skipped**, saved in the main checkout at `data/signup-mail-reviewed-suite.log`. The subsequent required-field assertion and concurrent profile-setup correction have focused passing tests; their final full-suite run is tracked in `data/signup-mail-final-suite.log`.
- Browser and mailbox tests used isolated local fixtures. No real employer account, application submission, or real mailbox connection has been demonstrated.

## Remaining work

1. Read the final suite result and resolve failures, if any.
2. Finish and test the mapped-required-field pre-submit assertion and sanitized trace event.
3. Update the public TODO, README, implementation plan, verification record, and reusable signup/mail acceptance template to match verified behavior.
4. Commit only completed, verified project changes; safely integrate them while preserving the main checkout's private work.
5. Install the matching dependencies, run the guarded port 3002 restart, verify health and deployed features, and exercise encrypted backup/restore against the actual project stores without modifying live records.
6. Push authorized verified changes and compare the remote commit SHA.
7. Configure and test a real mailbox connection before claiming signup/email readiness for the pilot. Never record credentials in this file or chat.

## PopCleanup investigation

The user supplied `https://github.com/kedster/PopCleanup#walkthrough` and clarified that the repeated-window problem occurs in Funnel on port 3002. PopCleanup's source uses IMAP with Google OAuth/XOAUTH2 or an app password and keeps authorization in process memory. There is no existing Funnel sharing bridge. Concurrent Funnel Chrome-profile requests reproduced five setup tabs; those requests now share one tab, verified by an isolated regression. The reported employer crash still needs live acceptance. See the newer [readiness record](2026-12-09-signup-mail-readiness.md) and [workflow template](../templates/signup-mail-acceptance.md).

## Resolved tooling interruption

Automatic approval review previously failed because its usage quota was exhausted. The requested inspection command was not executed. On the following turn, the same escalation mechanism accepted the required instruction read and subsequent inspection/test commands. Work resumed through that approval path. This is no longer the current blocker.
