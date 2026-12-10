# Signup and IMAP automation implementation plan

> **For agentic workers:** Use `superpowers:executing-plans` inline with test-first changes. The user explicitly confirmed signup and IMAP automation must be implemented before mapping/pilot testing; no further design approval is required.

**Goal:** Automate recognized applicant signup and bounded email-code verification while preserving exact-tab ownership, private credentials and the application no-submit gate.

**Architecture:** A local account settings store controls approved hosts and TLS-only IMAP with encrypted write-only credentials. A dedicated account automation service runs inside the runner's existing renewable writer lease and privacy boundary. Signup and verification submissions are distinguished structurally from job-application submission. Unsupported/ambiguous forms, consent, CAPTCHA and unknown outcomes fall back to human review. Fixtures prove the complete registration → IMAP → application preparation path without real accounts, inbox access or employer submission.

**Tech stack:** Existing Node/Puppeteer/DPAPI plus ImapFlow and MailParser, using their documented APIs. Real local IMAP protocol fixtures; no model calls.

**Spec:** `TODO.md` Accounts and auth OPEN rows, `WORKSTATION-SPEC.md`, user clarification on 2026-12-09 requiring these before pilot.

## Constraints and review focus

- Only recognized account/code forms on the original task origin; never application Submit, CAPTCHA, legal-consent checking or arbitrary email links.
- T0 stays read-only. Account actions share the existing renewable lease, cancellation/deadline and global writer serialization; no independent writer is introduced.
- Store random temporary passwords in DPAPI, bind to task+origin, persist attempt before click, never duplicate an uncertain registration after failure/restart.
- Pause screencast, recorder, inventory and page copies through the entire private flow. Do not put passwords, codes or email bodies in jobs, traces, notifications, logs or API settings responses.
- IMAP uses TLS with certificate verification, read-only mailbox access, exact configured sender/recipient scope, current challenge time and bounded messages/bytes/time. Reject stale, ambiguous and consumed codes. No Seen/Deleted flags, mail sending, links or attachments are needed.
- Leave useful visible controls for configuration, retry, reveal/copy of a temporary password by explicit operator action, reset reminders and the manual fallback.
- Actual mailbox credentials and live employer acceptance are external setup/pilot evidence, never fabricated by fixtures.

## Task 1: Mailbox configuration and code retrieval

Files: new `mailbox.mjs`, `mailbox.test.mjs`, `integration/fixtures/imap-server.mjs`; `package.json`/lock.

- [x] Add failing tests for encrypted write-only settings, TLS configuration, real IMAP read-only fetch, matching sender+recipient+time, MIME code extraction, ambiguity/stale/consumed code rejection, caps, connection/auth failure and disconnect/cancellation.
- [x] Implement validated versioned local settings and ImapFlow adapter. Store only consumed-message identity/hash metadata; never message bodies or code values.
- [x] Verify with local protocol fixtures and record API/source references and limits.

## Task 2: Guarded signup and verification

Files: new `account-automation.mjs`, `account-automation.test.mjs`; `runner.mjs`, `login-workflow.mjs`, `server.mjs`.

- [x] Add failing real-browser fixtures for supported signup, password confirmation/policy, required unknown/consent and CAPTCHA, ambiguous buttons, cross-origin actions, existing attempted signup, cancellation/lease expiry and T0.
- [x] Persist generated credential reference and temporary-password/reset metadata before account submission. Require unique recognized fields/button and no unresolved required controls, then click only the signup control.
- [x] Handle email-code gate through the scoped mailbox service while the current claim is active; fill/verify one recognized code field, persist consumed identity before verification click, recheck the exact form and preserve the original page.
- [x] Bound waits and hand off on unsupported, missing configuration or uncertain outcome. Continue can retry supported gates but cannot duplicate a recorded signup attempt.

## Task 3: Usable setup and reset reminders

Files: `server.mjs`, `public/funnel.html`, `public/index.html` if necessary, UI fixtures, README, `.env.example` only if required.

- [x] Add local GET/PATCH settings with write-only password/token, connection check and clear status. Show account automation enablement, approved hosts, sender allowlist and IMAP configuration in Data & API without changing the board layout.
- [x] Show temporary-password/reset status on the job record, explicit copy/reveal action, and reset-completed action that invalidates saved temporary credentials. Make missing setup visible and preserve manual controls.
- [x] Verify real UI configuration round-trip and no secret read-back/persistence in localStorage.

## Task 4: End-to-end readiness

- [x] Run signup → real local IMAP code retrieval → verify → required-field validation → prepared application; assert zero employer-application submissions and exact tab continuity.
- [x] Record variation matrix and reusable template, update TODO to actual implementation status, run the full suite and independent review, resolve important findings with red/green tests.
- [ ] Merge/push/deploy with guarded encrypted backup. Verify health SHA, actual isolated restore of live stores and unchanged live outcomes. Surface any external credentials still missing; keep G2/G3 for the following pilot phase.

## Execution ledger

Implementation and independent review corrections are verified: final suite 214/214, no skipped tests. The user identified PopCleanup as the reference for Gmail and clarified the repeated-window defect is in Funnel. Source inspection confirmed IMAP/XOAUTH2 and process-local authorization; no existing sharing bridge. Concurrent Chrome-profile setup reproduced five tabs and now coalesces to one; focused recovery checks passed. Reusable setup and variation record: `docs/templates/signup-mail-acceptance.md`. Live mailbox setup and G2/G3 remain external acceptance prerequisites; automatic OAuth refresh and a cross-app credential bridge are not claimed.

Ruling: account automation is a prerequisite, based on the user's explicit answer. Keep the existing manual handoff as a fallback rather than expanding automation into CAPTCHA, consent decisions or application submission. Missing IMAP credentials must be entered through the app's write-only setup, never inferred from Chrome's Google sign-in.
