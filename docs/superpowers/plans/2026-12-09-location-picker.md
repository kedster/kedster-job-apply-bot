# D1 location-picker correction

The archived Nebius task is from before current selector recovery and still has several required fields outstanding. Its saved profile has a two-component location. This work verifies and fixes picker mechanics; it does not assert that the old live application is complete or submitted.

Confirmed code gaps: exact whole-label matching rejects city/region answers when a country is added to the option; selected custom controls remain unknown required fields; a neighboring hint can incorrectly satisfy the existing read-back check.

Use a known configured country only to qualify matching city/region components. Require a unique scoped option, preserve exact matching for other dropdowns, and leave state/country conflicts and duplicate options for human review. Verify a Gravity picker from its own displayed value, and recognize its explicit option-text marker in inventory only when the control is closed and its placeholder is absent. Generic custom controls remain unknown.

1. Add isolated, fictional fixtures for qualified labels, wrong regions/countries, duplicates, read-back failure, cancellation and required-field validation.
2. Pass existing country context through both normal fill and assisted fill.
3. Verify a job through Queue and T1 Drive with a fully selected required location and no submission.
4. Run the complete suite, review, document the exact D1 scope, preserve private local changes, commit/push and deploy only idle port 3002.

Public source references: [Nebius posting/control](https://careers.nebius.com/job?gh_jid=4875906101) and [Gravity SelectControl](https://github.com/gravity-ui/uikit/blob/main/src/components/Select/components/SelectControl/SelectControl.tsx). Only structural markup informs the fixture; no employer page assets or applicant data are copied.
