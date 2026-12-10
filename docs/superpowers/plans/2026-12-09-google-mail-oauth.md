# Persistent Google mailbox authorization implementation plan

> **For agentic workers:** Use superpowers:executing-plans inline. The user has delegated routine decisions and asked to continue toward an operational workflow. Preserve private main-checkout files; use the existing isolated worktree.

**Goal:** Let the user authorize Gmail from Funnel once and retain encrypted refresh authorization for bounded verification-code retrieval.

**Architecture:** A small Google OAuth module owns one expiring, PKCE-bound authorization request and fixed Google endpoints. Mailbox stores the authorization inside its existing DPAPI credential binding, refreshes access tokens with compare-and-swap persistence, and verifies read-only IMAP access before saving a new Google connection. Data & API uses same-window navigation and a local callback, without starting workstation Chrome.

**Tech stack:** Existing Node fetch/crypto, DPAPI, ImapFlow, local HTTP server and plain frontend; no new dependencies or model calls.

**Spec:** User's operational completion request, PopCleanup reference and the existing signup/mail plan. Google native-app OAuth and Gmail XOAUTH2 documentation were checked on December 9, 2026.

## Constraints and review focus

- Keep the approved Funnel board and application no-submit behavior. Mail authorization does not start a job or change sender rules/signup approval.
- Google endpoints and mail scope are fixed. Use PKCE S256, random state, exact loopback callback and a ten-minute one-use pending request. Reject duplicate callback parameters, missing scope/refresh authorization and stale callbacks.
- Verify the requested mailbox through read-only IMAP before replacing saved authorization; failure must preserve existing settings. Disconnection/settings changes must revoke in-flight exchange and refresh without restoring an old credential.
- Access/refresh tokens, client secret and callback code stay out of responses, traces, logs and localStorage. Bound token response size and time. Encrypt token/client details using the existing account/host binding.
- Same-window authorization; no popup launch loop. Disposable browser tests close in teardown. Actual Google consent requires the user's account and desktop OAuth client, never fabricated fixture proof.

## Task 1: OAuth and mailbox lifecycle

- [x] Add failing tests for authorization URL/PKCE, one-use and expired state, cancellation, malformed/duplicate callback, scope/refresh refusal, unchanged settings after failure, encrypted restart persistence, refresh rotation/single-flight, and configuration revocation during exchange/refresh.
- [x] Add `google-mail-oauth.mjs` for fixed-endpoint bounded token requests and pending authorization. Extend `mailbox.mjs` with internal Google credential verification, encrypted persistence and refresh while preserving configuration revision for an ordinary token renewal.
- [x] Run focused red/green tests, including existing mailbox cases.

## Task 2: UI, operational verification and deployment

- [x] Wire begin/callback/status routes in `server.mjs`; add same-window Google connection controls in Data & API, excluded from autosave; optional desktop client JSON import stays in the form and is cleared before navigation.
- [x] Exercise the callback and UI with fictional OAuth/IMAP adapters, proving no workstation browser launch, no secret persistence and preserved sender/approval settings.
- [x] Run the relevant/full suite and one independent branch review. Resolve important findings with focused regressions; update the reusable workflow and verification notes.
- [x] Integrate safely, push and verify remote SHA; use guarded restart on idle port 3002 and verify health/UI. Preserve private TODO/resume files. Record remaining actual client/consent requirements without claiming a live Gmail connection.

## Execution ledger

Ruling: add persistent OAuth within Funnel rather than extracting PopCleanup's in-memory authorization. This follows the inspected connection pattern while keeping app ownership explicit. Google desktop client details may be reused if the user supplies them locally; the project currently has no matching Google client environment variables. Sender allowlists and job approval remain separate operator settings.

Review fix pass: three important findings received, reproduced and corrected: cancellation ownership immediately before credential publication, authoritative UI reconciliation after Enter-save/disconnect, and independent cancellation for refresh waiters. A delayed caller now reuses an already renewed credential. Authorization replacement serializes its revision snapshot with mailbox persistence; publication linearizes at the final cancellation check before rename. Shutdown blocks new mailbox clients. No second review requested; regressions and the final full suite establish the corrected behavior.

Final evidence: 229/229 tests, no skipped cases. Runtime commit `f7df2ca9fb6e1cb6d0584153a427bbfa6c952383` is merged, deployed and pushed; remote SHA and live health matched. Guarded backup/isolated restored-app checks preserved 147 jobs and 3 tasks. Deployed Google controls verified in a disposable browser that closed afterward. Real Google client configuration and consent remain required; no real mailbox authorization is claimed.
