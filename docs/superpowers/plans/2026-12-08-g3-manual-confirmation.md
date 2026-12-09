# G3 manual-confirmation readiness

The user explicitly prioritized G3. G2 and G3 live acceptance remain separate from fixture coverage. Current live records have no confirmed submission, so no live job will be marked submitted without observed employer evidence.

Implement the missing fallback in the current Funnel job record. An operator records a confirmation note and optional receipt URL and attests that the employer confirmed this job. The API stores a versioned resolution record, updates the linked task, preserves the first submittedAt, makes repeated submitted acknowledgements idempotent, and prevents resolving a job with an active writer or missing task. The legacy API remains compatible; legacy acknowledgements are labeled as having no supplied evidence.

Automate redirected opaque receipts, same-URL foreign-language receipts, and app restart before manual confirmation using an isolated browser and fictional employer. Verify no automatic confirmation, exactly one local submission, required operator attestation, durable evidence, duplicate acknowledgement, immutable timestamp and rejection of retry/reversal. Add direct guard cases for bad evidence, dangling tasks and live claims.

Save reusable scenario JSON plus a Markdown acceptance-record template containing runtime/job/browser identity, observed receipt, before/after state, variation checklist, evidence paths and remaining gaps. Keep G3 OPEN until a real employer confirmation can be verified; fixture readiness is reported separately. Preserve private local work and the approved board layout.

Implemented and verified: direct job-record confirmation, required attestation/note, saved resolution metadata, JSON download, positive and negative two-store recovery with newer-run protection, and immediate UI refresh. All five browser variations and five guard/recovery tests pass. Final full suite: **151 passed, zero failed**. The [readiness report](../../verification/2026-12-08-g3-readiness.md) and [acceptance template](../../templates/G3-acceptance-record.md) distinguish these results from live G3 sign-off.
