# Shared claim gateway implementation plan

> For agentic workers: use superpowers:executing-plans to implement this plan task by task.

**Goal:** Give an authenticated Chrome extension access to the workstation's existing claim store, with a real browser test proving exclusion across Chrome and CDP handles.

**Spec:** TODO.md, G1 and Contract v1. G1 remains open until the deployed Kedster client uses this path; its current store has incompatible tab keys, a 120-second lease, and no renewal.

**Architecture:** One HTTP gateway calls the same WorkstationContract instance as Runner. The canonical tab handle remains the CDP target; a validated extension binding records its Chrome tab handle and extension identity alongside the stable job ID. The gateway accepts only claim operations, a pinned extension origin, and a separate bearer credential. It is disabled unless explicitly configured. Existing Funnel markup remains untouched.

**Tech stack:** Node HTTP, existing Puppeteer/CDP, native MV3 extension API, node:test.

## Task 1: Authenticated gateway and bound claim ownership

- [x] Add failing tests in `claim-gateway.test.mjs`: absent configuration denies requests; wrong bearer/origin/version cannot change claims; acquisition requires an existing Queued job and matching live target; basic/extension conflicts share one store; renewal and release reject another binding.
- [x] Implement `createClaimGateway({contract, runner, funnel, extensionId, token, available})` in `claim-gateway.mjs`, handling only `claim.acquire`, `claim.renew`, and `claim.release` with v/schema 1 envelopes. Require a 32-character credential and 32-letter Chrome extension ID. Never return credentials in status or errors.
- [x] Add the opt-in route `/api/extension-claims` to `server.mjs`; configure with `WORKSTATION_CLAIM_EXTENSION_ID` and `WORKSTATION_CLAIM_TOKEN` only. Keep this separate from import credentials. Disallow generic contract invocation.
- [x] Extend internal `WorkstationContract.call` options with trusted `extensionClientId` and `clientTabId` context. Untrusted `writer: extension` alone remains forbidden. Store that context on extension claims; renew/release require the same context.
- [x] Run the new tests and existing contract/Drive tests. Verify no tokens appear in public claim projections.

## Task 2: Native Chrome second-client fixture

- [x] Implement `createExtensionClaimClient({endpoint, token, chromeApi})` in `extension-claims.mjs`. Resolve `chrome.debugger.getTargets()` without attaching a debugger; map a numeric Chrome tab ID to its target ID. Send only the pinned claim gateway requests, with redirect rejection and bounded timeouts.
- [x] Test against real temporary Chrome and an unpacked extension. Exercise both acquisition orders on one page with genuinely different handles, job conflicts on a second page, successful release/reacquire, renewal, and stale/foreign bindings. Verify no field was filled or submitted.
- [x] Include `claim-gateway.test.mjs` in `npm test`. Run the complete suite.

## Task 3: Evidence and delivery

- [x] Update README, `.env.example`, and TODO with the gateway setup, client contract, test counts, and remaining deployment gap. Keep the Kedster client's independent store explicitly open.
- [x] Review the complete diff with the existing reviewer; fix important findings with regression tests.
- [x] Restart only the idle app on port 3002; verify app, Funnel, and Workstation health. Keep the gateway disabled without configuration.
- [x] Commit and push completed verified project work, excluding the user's pre-existing TODO detail and personal resumes; verify remote SHA.

## Review focus

Cross-origin and bearer bypass; client identity spoofing on renew/release; URL or target mismatch; race between competing writers; default-disabled behavior; token leaks; accidental debugger attachment; no G1 closure based solely on a fixture.

## Execution record

- Baseline: `dada576`, full suite 111 passed in the preceding increment. Existing TODO detail and four personal resumes remain local.
- Ruling: add a compatible gateway in this repository rather than editing or restarting the separately deployed KedsterMCP service. It provides a reviewable integration boundary while preserving the current service; G1 stays open until that client migrates.

- Verification: gateway acceptance tests 7/7; final full `npm test` 118/118. Initial UI search timeout passed in isolation and the final full run. Static independent review found no critical or important issues; reviewer Chrome verification was limited by the sandbox account.
- Deployment: only the idle port-3002 app restarted; Funnel and Workstation returned HTTP 200, 2 tasks and 75 jobs preserved, gateway returned configured-disabled HTTP 403. Installed extension and KedsterMCP unchanged.
