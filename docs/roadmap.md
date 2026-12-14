# Product roadmap

LucidLLM Memory’s product direction is to become the **Auditable Memory Store** for AI applications. Operators should be able to trace a fact to evidence, review what a correction or withdrawal will change, and verify the committed outcome. Start with reviewed source withdrawal because the shipped workflow already distinguishes a fact that loses its only source from one that still has independent evidence.

## Available in v1.2.0

LucidLLM Memory v1.2.0 supports self-hosted HTTP v1 on PostgreSQL 16 with schema revision 26. The GitHub release includes tagged source and verified TypeScript and Python SDK archives. Public npm and PyPI distribution require separate release decisions. Existing v1.1.1 installations follow the schema-11 backup, migration and recovery procedure. [GitHub release](https://github.com/LucidLLM/memory/releases/tag/v1.2.0) · [Upgrade and rollback](operations.md#upgrade-and-rollback) · [Release maintenance](../SECURITY.md#release-maintenance)

| Milestone | Verified release scope and remaining conditions |
| --- | --- |
| M1 · Readiness and verification | The measured healthy request path issues zero readiness SQL statements. Ordinary pushes to `main` run verification, and pull requests retain changed-source and browser checks. The GitHub release passed exact-source verification, isolated SDK installs and PostgreSQL 16 recovery. [Readiness benchmark](testing.md#concurrent-readiness-benchmark) · [Development checks](development.md#install-and-build) · [GitHub release checks](releasing.md#github-stable-releases) |
| M2 · Reviewed withdrawal | A reviewed source withdrawal preserves independently supported facts and commits its content-free audit event with the revocation and receipt. Operators can verify the receipt against an independently held checkpoint. [Withdrawal walkthrough](source-withdrawal-walkthrough.md) · [Offline withdrawal verification](operations.md#verify-a-withdrawal-against-an-independently-held-checkpoint) |
| M3 · Accountable writes | Named permissions, overlapping credentials, scoped auditor access and signed checkpoints support the documented mutation coverage. Two-person approval remains conditional on a named operator need and independently authenticated reviewers. [Credential rotation](operations.md#rotate-bearers-with-a-credential-file) · [Mutation coverage](operations.md#mutation-audit-coverage) · [Checkpoint signing](operations.md#sign-and-verify-withdrawal-checkpoints) |
| M4 · History and evidence lookup | Normalized revisions preserve legacy history defaults. Operators can opt in to point-in-time reads and a history read window, apply scoped holds and pruning, and erase one reviewed record from active storage. Evidence indexing remains deferred until a representative workload demonstrates complete scoped results and repeatable latency benefit. [Point-in-time reads](operations.md#enable-point-in-time-reads) · [Active-storage erasure](operations.md#erase-one-reviewed-record-from-active-storage) · [Evidence benchmark](testing.md#evidence-lookup-and-withdrawal-benchmark) |
| M5 · Recall receipts and audit export | Opt-in lexical search commits a receipt for the exact ordered result revisions before returning success. The consumer walkthrough shows how an application correlates the receipt with the ordered revisions it supplied to the model. An auditor can retrieve a bounded mutation range for an authorized workspace and user and verify it offline against independently held checkpoints. The in-repository conformance suite runs in CI. A cross-vendor suite remains conditional on a shared contract and a second implementation. [Lexical receipts](operations.md#enable-lexical-recall-receipts) · [Anchored exports](operations.md#share-an-anchored-mutation-range-with-an-auditor) · [Conformance](testing.md#audit-conformance) |
| M6 · Backup erasure | Deferred pending a named operator requirement, a defined backup inventory and an approved recovery design with independently durable erasure instructions and restore watermark checks. [Backup and restore](operations.md#backups-restores-and-retention) |

## Available in v1.1.1

The v1.1.1 baseline (commit `cebb5cf`) shipped a self-hosted HTTP v1 service on PostgreSQL 16 and schema revision 11, with TypeScript and Python SDKs. It supports scoped memory and lexical search, guarded edits, bounded revision history, content-free deletion markers, and durable create receipts. Core writes and default lexical retrieval run without model credentials. Operators can migrate, back up and restore the database. [Tagged source](https://github.com/LucidLLM/memory/tree/v1.1.1) · [Operations](operations.md) · [Supported operator profile](commercial-readiness.md#supported-operator-profile) · [Limitations](limitations.md)

Reviewed source withdrawal previews the effect of withdrawing an exact evidence ID for one workspace and user. After approval, facts supported only by that evidence leave recall, and facts with independent evidence remain. The service also provides evidence-linked profiles, reviewable exact-duplicate consolidation and optional semantic search with explicit, revision-bound indexing. [Withdrawal walkthrough](source-withdrawal-walkthrough.md) · [Profile refresh](api.md#refresh-a-derived-profile) · [Consolidation](api.md#preview-exact-duplicate-consolidation) · [Semantic search](api.md#optional-semantic-search)

## Proposed work

The milestone criteria record the delivery plan from the v1.1.1 baseline. M1 and M2 come first. M3 through M5 extend the guarantees after the pilot. M6 depends on an operator requirement and a validated recovery design. Assign release numbers after scope and migration design are settled. Preserve workspace and user scoping, guarded revisions, durable replay and the provider-free write and lexical retrieval paths.

### M1 · Establish the baseline and simplify readiness

Keep R1 and the R8 benchmark harness. Change R7 to verify ordinary main pushes while preserving the existing PR and release gates. Record the readiness decision in an architecture decision record. The tagged healthy readiness path issues eight statements, five of which probe table shape. That is a verified query count. The latency and saturation effects need a live baseline. [Readiness implementation](https://github.com/LucidLLM/memory/blob/v1.1.1/packages/server/src/database.ts#L79) · [PR workflow](https://github.com/LucidLLM/memory/blob/v1.1.1/.github/workflows/lucid-memory-phase-zero.yml)

**Acceptance criteria**

- A reproducible PostgreSQL 16 benchmark records the source revision, host and database configuration, fixture size, concurrency and repetitions. Capture throughput, p50/p95/p99, query counts, pool wait and error codes for point reads, search, guarded writes and withdrawal preview at single-client and concurrent load. Use the same setup for before and after. Set latency and error budgets from observed variance and operator needs before testing the change. Meet those budgets on the reference workload.

- Healthy memory operations issue zero readiness SQL statements on the request path. Startup remains unready until the first successful validation. Disposable PostgreSQL tests cover outages, old or incompatible schema, revoked privileges, recovery, and graceful shutdown. Exercise the documented freshness bound and immediate handling of real database operation failures.

- An ordinary main push runs its verification job. PRs retain changed-source coverage and the existing 1C demo and browser checks. Release candidates retain exact-source verification, isolated consumer installs and the Compose restore gate. Public registry publication has a separate release decision.

### M2 · Make a source withdrawal independently verifiable

Ship a bounded pilot of A1 and A2/R10. Record the authenticated credential’s stable principal identity separately from the caller’s actor assertion. Commit a content-free audit event with the withdrawal and its receipt. Anchor the audit chain outside the database and give the operator an offline verification procedure.

**Acceptance criteria**

- A runnable synthetic walkthrough previews and withdraws a source for one authorized workspace/user. The fact with only that source leaves recall, the independently supported fact survives, and verification checks affected retained revisions, lexical and configured semantic recall, a derived profile, and an untouched control scope.

- The mutation, revocation, original receipt and audit event commit together. A stale review, denied operation or rolled-back transaction leaves no committed mutation event. Concurrent identical approval, response loss and retries after restart or credential rotation yield the original outcome and exactly one event. Replay continues to require authorized access to the original scope.

- An operator can verify the receipt against a trusted checkpoint held outside PostgreSQL. Fixtures reject an altered event, omitted event within an anchored range, reordered events and wrong scope. Verification reports the anchored-through sequence, with newer entries shown as pending anchoring. The operator records whether the receipt answers who authorized the change, what changed and whether it committed.

- Use documented redaction rules for identifiers and caller assertions. Audit evidence contains no memory text, raw source payload, credentials or free-form reason text. Verify against synthetic canaries.

### M3 · Expand accountable writes and scoped access

Extend the pilot ledger to durable mutations. Complete named credentials, rotation and scoped authorization. Publish the audit event format, coverage and trust model. Make targeted SQL refactors as queries change.

**Acceptance criteria**

- A mutation coverage matrix names create, edit, delete, semantic indexing, consolidation, retention, withdrawal, and any newly introduced policy or pruning changes. Tests show one event per committed logical action, scoped to the subject and principal, and exercise failed transactions, no-ops, multi-record changes and receipt replay according to the matrix.

- Authorization tests cover every audited operation, including wrong workspace or user, insufficient permissions and rotation. Old and new credentials can overlap, removal takes effect as documented, and an invalid reload preserves the last valid configuration. Auditor credentials can retrieve authorized evidence and are denied memory content. Document the trusted host’s responsibility for asserting user identity.

- Define the checkpoint interval, outage behavior, lag reporting, signing-key rotation and independently distributed verification keys. Demonstrate verification across rotation and a checkpoint interruption, with the actual coverage boundary visible to operators.

- If a pilot requires A7, bind approval to two independently authenticated reviewers, the exact target set and revisions, scope and expiry. Tests reject the same reviewer using two keys, stale or expired review, and cross-scope approval. Already committed receipts retain their authorized replay semantics.

### M4 · Make retained history and evidence lookup reliable at scale

Normalize revision storage with legacy behavior first. Release expanded history as an opt-in policy after the migration passes. Index evidence queries if measured rollout workloads justify it. Define the meaning of a point-in-time result before extending it across the API.

**Acceptance criteria**

- A populated v1.1.1 schema-11 fixture upgrades with IDs, evidence, reasons, receipt replay and revision history intact. Verify legacy edit flags, deletion, withdrawal, revision races, both SDKs, and existing evidence cursor semantics, including limits on inspected rows, empty continuation pages and the 100-record complete-set withdrawal bound. A prior-image restore drill succeeds on a compatible backup. A resumable backfill, if needed, is exercised through interruption and retry. [Evidence lookup contract](api.md#find-records-that-reference-a-revoked-evidence-id) · [Migration compatibility check](https://github.com/LucidLLM/memory/blob/v1.1.1/packages/server/src/database.ts#L21)

- A labelled history fixture proves point-in-time record reads across edits, delete, withdrawal, retention expiry and erase. Document the adoption boundary for older records, time and tie ordering, and explicit outcomes for expired or erased content. Test cross-scope denial and operator-configured retention and holds, including concurrent destructive changes. Keep legacy history defaults on upgrade.

- For any new evidence index, publish representative plans and latency for sparse and dense matches at small and larger user scopes. Compare withdrawal results and apply behavior with the baseline fixtures. Introduce a separate documented contract if pagination changes to count matches.

### M5 · Verify recall receipts and export audit evidence

In opt-in audit mode, persist what the service returned before sending a successful response. Export a bounded, verifiable evidence bundle an auditor can read without accessing the service.

**Acceptance criteria**

- For every operation advertised as audited, a successful request maps to its principal, scope, request ID and the exact ordered revision IDs returned. Inject crashes around the durable write, database unavailability and response loss. Audit mode fails the request if the receipt cannot be committed. An optional best-effort mode reports drops and carries a distinct guarantee.

- An auditor verifies a filtered export offline using an independently trusted key or checkpoint. The bundle identifies its scope, time and sequence range, gaps, and anchor coverage. Fixtures reject byte changes, missing anchored data, a wrong signature, and unauthorized export requests. The default bundle excludes memory and query text.

- Show three outcomes in the consumer walkthrough. The service proves which revisions it returned, the consuming application correlates what it actually supplied to the model, and erased or expired revision content is reported as unavailable. Run the internal conformance suite in CI for every claim advertised by this milestone.

### M6 · Qualify backup erasure before shipping certificates

Keep this milestone conditional on an operator requirement and an approved recovery design. Define per-memory and whole-user erasure, which copies each covers, and how search derivatives, old plaintext, key backups and legal holds are handled. Track erasure operations in independently durable recovery evidence with a replay watermark. Signed chain heads verify an audit range. Recovery also needs the erasure instructions themselves. [PostgreSQL backup and WAL behavior](https://www.postgresql.org/docs/16/continuous-archiving.html)

**Acceptance criteria**

- Restoring each supported backup type, including any physical snapshots and WAL claimed in scope, leaves the service unready until the erasure watermark is reconciled. The drill verifies content, derived search data and recovery key state, then checks the reopened service with scoped reads. Publish the covered backup types and the rules for pre-encryption backups.

- Exercise an interrupted erase, concurrent write, stale restore, retry and key recovery. Demonstrate that per-record erasure leaves sibling records readable and that whole-user erasure covers the full declared scope. Select key granularity and storage design that support both verified outcomes.

- An offline verifier checks a signed certificate that identifies the completed operation, the attested event and the demonstrated coverage. The operator guide identifies separately managed application, provider and export copies and explains how certificate evidence survives content erasure.

## Disposition of the original proposals

| Item | Decision | Revised scope |
| --- | --- | --- |
| A1 · Tamper-evident ledger | Keep | Start with withdrawal in M2. Extend to committed mutations and independent checkpoint operations in M3. |
| A2 · Actor attribution and scoped keys | Change | Authenticate the principal. Record actor assertions separately. Complete least-privilege roles in M3. |
| A3 · Retention and point-in-time reads | Change | Ship opt-in retention after legacy migration parity. Define history coverage and outcomes after pruning, withdrawal and erase. M4. |
| A4 · Cryptographic erasure and certificates | Defer | M6 is gated by backup coverage, key lifecycle and an operator requirement. |
| A5 · Recall log | Change | Use durable receipts for audited reads. Attest to service responses and let hosts correlate model input. M5. |
| A6 · Auditor export and capability map | Change | Deliver verifiable content-free exports in M5. Publish any compliance mapping only after the capabilities ship and the mapping is reviewed. |
| A7 · Two-person approval | Defer | Start only for a named operator requirement and independently authenticated reviewers. Earliest in M3. |
| A8 · Bitemporal validity | Defer | Reopen after M4 with a consumer who needs both real-world validity and system history. |
| E1 · LangGraph and MCP | Defer | Choose one integration with a committed adopter. Start with scoped reads. Treat atomic writes as a separate API and schema change. |
| E2 · Governed extraction | Defer | Reopen after audited writes. Begin with explicit review, traceable evidence and withdrawal-before-approval tests. |
| E3 · Audit conformance | Change | Start black-box fixtures in M2. Defer the standalone cross-vendor suite until there is a common contract and a second participant. |

| Item | Decision | Revised scope |
| --- | --- | --- |
| R1 · Readiness | Keep | Baseline before removing repeated SQL. Verify startup, freshness, drift and recovery. M1. |
| R2 · pgvector | Change | Trigger on observed capacity failures or adopter demand. Evaluate an optional backend against exact scoring under real scope filters. |
| R3 · Lexical and hybrid ranking | Defer | Use the [provider-free lexical evaluation](testing.md#e08-lexical-retrieval-evaluation) as the baseline for optional match modes. Evaluate hybrid weighting only if the combined fixture shows a gain. |
| R4 · Indexed evidence lookups | Change | Ship against measured withdrawal or lookup workloads. Preserve documented pagination and review semantics. M4. |
| R5 · Normalized revisions | Change | Prove live storage parity, interrupted backfill where applicable, and earlier-image restore before enabling new history behavior. M4. |
| R6 · Composable SQL | Change | Refactor queries touched by the audit or history slice, with bound parameters and behavior parity. |
| R7 · CI and distribution | Change | Cover ordinary main pushes and retain PR browser checks in M1. Treat npm and PyPI publication as separate work. |
| R8 · Performance | Keep | Build the harness first, use real data to set budgets, and add metrics or tuning where the benchmark identifies a need. |
| R9 · Sustainability | Change | Keep short design records, a documented support policy and a second-person release drill when staffed. Add PostgreSQL majors only after candidate-specific verification. |
| R10 · Key rotation | Change | Fold into A2. Distinguish stable principal identity from key material and verify overlap, expiry and revocation. M2–M3. |

## Gates for deferred investments

- **Semantic scale.** The tagged implementation scores all eligible candidates up to 256 and returns a capacity conflict above that bound. Reopen R2 when representative users routinely hit it. Compare filtered recall@k and incomplete result rates against exact scoring, including high-selectivity scopes, revision and model changes, deletion and withdrawal races. The evaluation must cover existing vectors of 4,001–4,096 dimensions, since the proposed half-precision HNSW index supports at most 4,000. Keep lexical-only deployments available on plain PostgreSQL. If the coverage API moves from a bounded scan to exact counts, preserve the existing response semantics and offer exact counts through an additive contract. [Tagged search implementation](https://github.com/LucidLLM/memory/blob/v1.1.1/packages/server/src/storage.ts#L519) · [pgvector index limits](https://github.com/pgvector/pgvector#hnsw)

- **Integrations and extraction.** Require one installed adopter workflow for either LangGraph or MCP. A write adapter must prove namespace and user mapping, atomic upserts, attribution and deletion semantics. An extraction pilot must show that every applied fact links to source evidence and a versioned model and prompt, and that withdrawal cannot be bypassed by approving a pending proposal. Keep any model work outside the core write path. [LangGraph store behavior](https://www.langchain.com/blog/semantic-search-for-langgraph-memory)

- **Distribution and deployment.** Treat registry credentials, provenance, support scope and channel acceptance as a distinct release decision. Verify detached SDK installations, checksums and imports using the actual packages, including the npm client @lucidllm/memory. Test each new PostgreSQL major or managed deployment against the supported migration, restore and integration gates. [Client package manifest](../packages/client/package.json)

- **Market positioning.** Lead with the shipped evidence-withdrawal walkthrough and add audit claims as milestones pass. Compare products using the same test case with mixed evidence and an interrupted approval. Existing products already advertise parts of this workflow, including previewed erasure and actor-linked receipts. Publish the verified guarantees as the reason to adopt. [LucidLLM walkthrough](source-withdrawal-walkthrough.md) · [Hindsight privacy workflows](https://docs.hindsight.ai/enterprise/security/data-privacy/)

Versioned webhook delivery, graph projection and expanded identity integrations remain demand-driven. [Event delivery proposals](events-and-webhooks.md)

## Release evidence

For each milestone retain the tested revision, environment, fixtures, commands and results. Contract changes need generated-reference checks, shared HTTP fixtures and installed TypeScript and Python consumers. Durable state changes need disposable PostgreSQL and recovery verification. Keep browser acceptance, measured performance and any optional provider evaluation separately identifiable.
