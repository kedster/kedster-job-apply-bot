# Posting and draft provenance implementation plan

Goal: finish the open posting-text capture item and persist model provenance for generated question-answer drafts from TODO.md, supporting repository issue #4's reviewable research requirement.

Use the existing filesystem contract store for immutable posting_text artifacts. Successful discovery saves the observed description, source URL, capture time and truncation flag. Identical content/source reuses an artifact; changed content creates the next version. A job-record link downloads its latest text. URL edits clear the current pointer and retain historical files.

Keep draftAnswer's string interface for field filling. A metadata-returning variant captures the requested model before the API call and preserves the provider's returned model. Funnel drafting stores a separate draft record with question, source URL, selected résumé, answer and model metadata. A draft remains pending operator review and never automatically becomes a saved answer. Reject an in-flight result if its job context changes.

- [x] Reproduce missing posting_text artifacts and missing persistent draft provenance with focused tests.
- [x] Extend the file contract, discovery integration, download route and record link.
- [x] Add model-aware generation and persistent draft records, preserving legacy callers.
- [x] Verify dedupe/versioning, restart persistence, URL changes and stale generation.
- [x] Run the full suite and isolated Funnel workflow, review and prepare the verified backlog update for the guarded port-3002 release.

Preserve the approved Funnel board layout, private TODO edits and personal résumé files. File-level model provenance and live employer gates remain separate open items.

Verification: the new three-test regression file failed before implementation and passed afterward. Review found and fixed the absolute saved-text URL and an asynchronous stale-question race. Final `npm test`: **141 passed, zero failed**, including the full authenticated Funnel UI workflow and the saved-text link/download. Per file: demo 2, tasks 38, funnel 34, collector 7, contract 14, login 2, workstation-imports 3, workstation-ops 8, funnel-drive 14, funnel-workflow 1, backlog-provenance 3, claim-gateway 9, extension-runtime 3, extension-migration 2, deployment 1. The first full run exposed the saved-text URL bug and a tab-focus timing assertion; both were corrected and the complete suite rerun. Final independent review found no important remaining issues.
