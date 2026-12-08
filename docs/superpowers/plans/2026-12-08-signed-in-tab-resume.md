# Signed-in application tab recovery

**Goal:** Continue in the authenticated application tab, including after an app restart, without revisiting its original sign-in page.

**Confirmed gaps:** manual-login task tabs and Funnel review tabs have separate caches; only writer claims persist a task's CDP target; an unstarted Drive always navigates its open action even when a manual-login tab is registered. The browser uses `data/chrome-cdp`, separate from ordinary Chrome.

1. Reproduce login/review mismatch, restart persistence loss and initial Drive navigation rewind in local Chrome tests.
2. Persist `task.browserTargetId` and recover it independently of claims, respecting other-job ownership. Share the task tab with Funnel review and persist its review target.
3. Reuse a known application tab at Drive startup; skip redundant navigation only when it matches the intended application. Preserve changed-job and missing-tab guards.
4. Add clear Workstation browser/profile guidance, keeping the Funnel board intact. Do not switch accounts, copy passwords/cookies, submit, or assert unknown employer outcomes.
5. Run the full suite, review, deploy only to idle port 3002, commit/push and verify the running SHA. Preserve private local files.

The dedicated browser currently exposes two New Tab pages and lacks all previously saved review targets. The user's real signed-in application has not been located; identifying the job and still-open tab remains necessary for live acceptance. No credentials were read or changed.

## Implementation and verification

Manual login persists the exact Chrome target independently of writer claims. Funnel review prefers the linked task's tab, and initial Drive checks application identity before reusing the current screen without navigation. Same-job popups can become the task tab while the operator is signing in; expired writer review and submission states retain their original target. Explicit URL edits invalidate the binding without closing the previous tab. Internal recognized same-job application URL transitions preserve it.

Regression coverage includes authenticated retry, reconnect without a claim, popup identity/expired-review guards, explicit versus internal URL updates, and repeated Continue on a mismatched generic posting. Review identified and corrected action-completion and URL-transition gaps. Workstation now names its Chrome profile and explains profile separation; the Funnel board layout is unchanged.

Upstream `7af4918` was reviewed and fast-forward merged, adding board URL normalization, direct Indeed result recognition and CSV column ordering. Private local changes were preserved. Live employer acceptance gates G2 and G3 remain open.

Final verification on 2026-12-08: `npm test`, **137 passed, zero failed** — demo 2, tasks 38, funnel 34, collector 7, contract 14, login 2, workstation-imports 3, workstation-ops 8, funnel-drive 14, claim-gateway 9, extension-runtime 3, extension-migration 2, deployment 1. Independent final review found no remaining important issues; `git diff --check` passed. Local fixtures exercised real Chrome without submitting any employer application.
