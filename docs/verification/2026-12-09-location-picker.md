# D1 location-picker mechanics — 2026-12-09

The archived Nebius task predates selector recovery and has several required fields outstanding. Its prepared location string is not evidence of a selected picker option. This increment fixes and tests the picker mechanics; the archived task still needs live review. No live task, applicant answer or submission outcome was changed.

## Corrections

Location answers containing city and region can now match a longer option only when its city, region and configured country agree and the scoped list contains one match. Optional county components are supported. United States country aliases normalize together; other country names match literally after whitespace/case normalization. Region abbreviations are not inferred. Missing country context, conflicting regions/countries and duplicate matches remain manual review. Native selects and other dropdowns retain their existing matching behavior.

Both mapped fills and assisted fills supply the existing country context. The helper searches by city, waits for a stable scoped option list, clicks one unambiguous option and reads the value back. For Gravity controls, nearby text cannot substitute for the control's own value. Inventory recognizes a closed Gravity Select with a visible `g-select-control__option-text` and no visible placeholder as filled. Required placeholders remain missing; explicit invalid state is preserved; generic custom controls remain unknown.

The fixture uses structural markup from the [public posting](https://careers.nebius.com/job?gh_jid=4875906101) and the [Gravity SelectControl source](https://github.com/gravity-ui/uikit/blob/main/src/components/Select/components/SelectControl/SelectControl.tsx). All locations and applicant values in tests are fictional. Public HTML was read without signing in; testing used isolated headless Chrome, local pages and temporary stores.

## Reuse and verification

Run `node --test location-picker.test.mjs` for the focused checks, or `npm test` for the full suite. No model request is required.

| Case | Focused result |
| --- | --- |
| City/region with country-qualified option; wrong region and country present | PASS |
| Missing country, wrong region/country, city boundary mismatch, duplicate options | PASS |
| Neighboring hint without committed value | PASS — rejected |
| Inline control label and matching placeholder without commitment | PASS |
| City key, US alias, county component, cancellation | PASS |
| Closed committed marker, open picker, invalid state, unknown generic control | PASS |
| Assisted mapping uses configured country | PASS |
| Discovery → Ready → Queue → T1 Drive with required location | PASS — prepared, no submit |

The original regression checks failed before the production correction. Fixture setup was then corrected to isolate repeated script execution and account for per-keystroke search events. Review caught whole-button text readback failing for an inline label; its regression failed before the marker-specific correction and passed afterward. All eight focused tests pass. The end-to-end fixture supplies no discovery override: normal discovery resolves the button, Queue/Drive fill it and required-field validation accepts its committed value. The fixture counts submissions and requires zero.

Final `npm test`: **159 passed, 0 failed, 0 skipped**, about 98 seconds. Per file: demo 2, tasks 38, funnel 34, collector 7, contract 14, login 2, workstation-imports 3, workstation-ops 8, funnel-drive 14, funnel-workflow 1, backlog-provenance 3, location-picker 8, manual-confirmation 10, claim-gateway 9, extension-runtime 3, extension-migration 2, deployment 1. Full log: ignored `data/d1-location-suite-final.log`. Independent review found no further important issues after the marker-specific readback correction; `git diff --check` passed.

Deployment uses `deploy/start-workstation.ps1 -Port 3002 -Restart`, which waits for runner work and extension claims before restarting only this app. The pre-deployment baseline contains 75 jobs and 3 tasks; its private outcome snapshot is ignored at `data/d1-live-baseline.json`. Health must report the committed build SHA and outcomes must still match after restart. G2/G3 remain OPEN; a synthetic selected location is not a live employer receipt or proof that all fields in the archived application are ready.
