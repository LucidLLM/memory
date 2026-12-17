# Changelog

## Unreleased

- Added [reviewed preference changes](docs/api.md#apply-a-reviewed-preference) to HTTP v1. **Existing `assistant_writer` credentials now have write access.** [Review them before upgrading](docs/operations.md#upgrade-and-rollback). The service uses [four new conflict codes](docs/contracts.md#assistant-payloads). TypeScript consumers with exhaustive `ErrorCode` mappings need to handle the added values.

- Added [scoped assistant key resolution](docs/api.md#resolve-an-assistant-key) to HTTP v1 and the Node and Python clients. It requires schema 27, refreshed grants and a dedicated credential. Trusted hosts can apply explicitly confirmed changes through [Node](docs/sdk-typescript.md#apply-a-reviewed-preference) and [sync or async Python](docs/sdk-python.md#apply-a-reviewed-preference). Dashboard confirmation remains pending.

- Documented how to replay and verify confirmed single-record erasures on an isolated logical restore before reopening traffic. [Reviewed erasure recovery](docs/operations.md#reconcile-reviewed-erasures-after-a-logical-restore)

## 1.2.0

The service and SDKs use version 1.2.0 with HTTP v1 and PostgreSQL 16. Before upgrading from schema 11, stop writes, retain the previous service image, and take a verified backup. Apply the explicit migrations to schema 26 and refresh runtime grants before reopening traffic. [Upgrade and rollback](docs/operations.md#upgrade-and-rollback)

- The 1.1.x line stops receiving fixes when 1.2.0 ships. The 1.2.x line receives security fixes and critical bug fixes until the next stable minor or major release. [Release maintenance](SECURITY.md#release-maintenance)

- Refresh Debian glibc and util-linux in the Linux amd64 Memory image and glibc and OpenSSL in the PostgreSQL image.

- The Compose lock verifier rejects mismatched workspace dependency specifiers, including stale version pins with the correct local link target. [Container build lock](docs/releasing.md#refresh-the-container-build-lock)
- A subject-bound auditor can retrieve one complete mutation range in HTTP v1 and inspect it through the direct TypeScript and both Python clients. The content-free response works with the offline verifier and independently held checkpoints. [Audit event range](docs/api.md#read-a-bounded-audit-event-range)

- Package one scoped mutation range and verify its exact sequence coverage offline against independently held checkpoints. [Anchored mutation bundles](docs/operations.md#share-an-anchored-mutation-range-with-an-auditor)
- PostgreSQL schema revision 26 adds opt-in lexical search receipts. The service commits the scoped principal, request ID and ordered result revisions before returning success. [Lexical recall receipts](docs/operations.md#enable-lexical-recall-receipts) · [Consumer walkthrough](examples/plain/README.md#correlate-a-lexical-recall-receipt-with-a-model-invocation)
- PostgreSQL schema revision 25 adds reviewed record erasure for an admin. The revision-guarded request removes live and retained content, records a content-free audit event and supports exact replay after a lost response. [Reviewed erasure](docs/operations.md#erase-one-reviewed-record-from-active-storage)
- PostgreSQL schema revision 24 adds admin-controlled pruning for up to 100 expired predecessors per authorized scope and batch. A nonempty batch records the removed revision IDs in the audit ledger and can replay its original count. Active holds block new batches. [Scoped history pruning](docs/operations.md#prune-expired-retained-revisions)

- PostgreSQL schema revision 23 adds an admin-controlled hold for one workspace and user. Holds protect retained history across edits and destructive operations. Hold changes are audited, and ambiguous submissions can replay their original receipts. Upgrade withdrawal clients and the offline verifier before enabling expanded history. [Scoped history holds](docs/operations.md#set-or-release-a-scoped-history-hold)

- Reviewed evidence withdrawal checks the affected snapshots of records with point-in-time history, even when the live revision is unchanged. Committed approvals still replay from their original receipts. [Reviewed evidence withdrawal](docs/api.md#preview-and-apply-an-evidence-withdrawal)

- PostgreSQL schema revision 22 adds optional history capture on every accepted edit, with a persisted read deadline for each predecessor. Existing installs keep flag-driven history by default. [History retention settings](docs/operations.md#configure-a-history-read-window)

- PostgreSQL schema revision 21 adds an opt-in point-in-time read for a single memory. Historical coverage starts at a tracked write. Existing history flags, scoped reads and deletion behavior carry forward. [Point-in-time reads](docs/api.md#read-one-memory-at-a-point-in-time)

- PostgreSQL schema revision 20 stores retained revisions in scoped rows and preserves existing HTTP history behavior and receipts. Stop the service and take a compatible backup before upgrading. [Upgrade and rollback](docs/operations.md#upgrade-and-rollback)

- A subject-bound `auditor` credential can read one ledger event header without access to memory operations. The trusted TypeScript client and both Python clients expose this scoped read. [Audit event header](docs/api.md#read-one-audit-event-header)
- PostgreSQL schema revision 19 commits one content-free audit event with the first successful scoped retention batch. The event records the authenticated principal and all reviewed revisions. Earlier batch receipts and authorized replays carry forward without appending events. [Mutation audit coverage](docs/operations.md#mutation-audit-coverage)
- PostgreSQL schema revision 18 commits one content-free audit event with the first approval or rejection of a reviewed consolidation. The event records the authenticated principal and the two revision effects. Earlier receipts and authorized replays carry forward without appending events. [Mutation audit coverage](docs/operations.md#mutation-audit-coverage)
- PostgreSQL schema revision 17 commits a content-free audit event for each changed semantic projection. Reindexing the same revision with the same model identity and normalized vector leaves the projection and ledger unchanged. [Mutation audit coverage](docs/operations.md#mutation-audit-coverage)
- PostgreSQL schema revision 16 records one content-free audit event with the first committed direct DELETE of a live memory. It records the authenticated principal and deleted revision. Repeating DELETE preserves the tombstone and adds no event. [Mutation audit coverage](docs/operations.md#mutation-audit-coverage)
- The current service records a content-free audit event for each committed PATCH. The event identifies the authenticated principal and the previous and resulting revisions. Retrying an unguarded edit after a successful commit creates a separate revision and event. [Mutation audit coverage](docs/operations.md#mutation-audit-coverage)

- Documented scoped PostgreSQL capture of bounded withdrawal ranges, with snapshot lag reporting and recovery from missed checkpoint publication. [Bounded withdrawal exports](docs/operations.md#continue-from-a-trusted-checkpoint)
- Documented which mutations have ledger evidence and how their committed actions, retries and no-ops affect audit coverage. [Mutation audit coverage](docs/operations.md#mutation-audit-coverage)
- Added offline signing and verification of bounded withdrawal exports from independently held checkpoints, with historical verification across key rotation. [Bounded withdrawal exports](docs/operations.md#continue-from-a-trusted-checkpoint)
- Added Ed25519 signing and verification for scoped withdrawal checkpoints, with an operator procedure for independent key distribution, rotation and publication outages. [Signed withdrawal checkpoints](docs/operations.md#sign-and-verify-withdrawal-checkpoints)

- Added an offline command for bounded verification of schema-13 withdrawal chains and their receipts against an independently held checkpoint. [Withdrawal verification](docs/operations.md#verify-a-withdrawal-against-an-independently-held-checkpoint)
- PostgreSQL schema revision 14 atomically records a content-free create event, including the authenticated principal and initial revision. Existing create receipts and withdrawal checkpoints carry forward. [Mutation audit coverage](docs/operations.md#mutation-audit-coverage)
- PostgreSQL schema revision 13 records one scoped, content-free audit event in the transaction that first commits a reviewed evidence withdrawal. HTTP v1 keeps the existing receipt and replay behavior. [Withdrawal audit ledger](docs/operations.md#withdrawal-audit-ledger)
- PostgreSQL schema revision 12 records the authenticated service principal and an optional caller-asserted actor on the first committed withdrawal. Earlier withdrawal receipts still replay. [Withdrawal attribution](docs/api.md#preview-and-apply-an-evidence-withdrawal)
- Standalone credential files can grant read, write or admin access. Insufficient operation permissions return `403 forbidden`. Existing credentials without a role retain full workspace authority. HTTP v1 carries forward. [Credential roles](docs/api.md#credential-roles)
- Direct standalone Linux installs can overlap and reload digest-only API credentials for the same workspace principal without restarting. Expired and retired credentials return `401`. See [credential file rotation](docs/operations.md#rotate-bearers-with-a-credential-file).
- Enabled the 1C verification gate on ordinary pushes to `main`, including installed SDK, PostgreSQL, demo and browser checks. See [developer verification](docs/development.md#install-and-build).
- The standalone service validates PostgreSQL in the background. Healthy memory requests issue zero readiness SQL statements. The host opens admission after validation and closes it when shutdown starts. See [operator readiness and failure behavior](docs/operations.md#health-failures-and-shutdown).
- In a disposable PostgreSQL 16 benchmark with 16 clients, median round point-read latency fell from 70.05 to 23.84 ms at p50 and from 126.25 to 36.83 ms at p95 across three 1,024-request rounds, and every measured candidate round met the frozen comparison budgets. [Concurrent readiness benchmark](docs/testing.md#concurrent-readiness-benchmark)

## 1.1.1

- Corrected the supported schema revision to 11 across the operator and test guides, and clarified the Compose upgrade sequence. HTTP v1 and PostgreSQL schema revision 11 carry forward from 1.1.0.
- Pinned the Linux amd64 Compose service to the authenticated Node.js 24.24.0 binary with embedded Zstandard 1.6.0. The container builder uses pinned native pnpm 12.28.0 with a frozen dependency graph derived from the npm lockfile.

## 1.1.0

- Added reviewed withdrawal by exact evidence ID on PostgreSQL schema revision 11. Preview the affected revisions before approval. Apply the complete reviewed set to remove unsupported memories, preserve independently supported facts and prevent the withdrawn ID from being attached again in that workspace and user.
- Added withdrawal preview and approval to the TypeScript and Python SDKs, with a walkthrough that verifies recall and derived profiles after approval. See [reviewed evidence withdrawal](docs/api.md#preview-and-apply-an-evidence-withdrawal).

The private release coordinates TypeScript and Python SDK version 1.1.0 with HTTP v1. Back up existing installations and follow the [schema 11 upgrade and rollback procedure](docs/operations.md#upgrade-and-rollback).

## 1.0.0

First stable release of LucidLLM Memory, prepared for private distribution. The TypeScript and Python packages are both version 1.0.0. This release keeps HTTP v1 and PostgreSQL schema revision 10. The stable release is distributed as source and SDK archives through the private GitHub repository. See the [installation instructions](docs/getting-started.md#install-candidate-packages) and [supported operator profile](docs/commercial-readiness.md#supported-operator-profile).

- Explicit saves, scoped keyword recall and revision-guarded corrections with optional provenance and retained history.
- Optional local Ollama semantic recall with explicit per-revision indexing.
- Evidence-linked profiles from live structured data, reviewed exact-duplicate consolidation, and scoped retention preview and apply.

Back up existing installations and follow the [upgrade and rollback guide](docs/operations.md#upgrade-and-rollback).

## dev16 private preview

The coordinated npm versions are `0.1.0-dev.16` and the Python version is `0.1.0.dev16`. The archives include this repository's project NOTICE. This preview uses HTTP v1 and PostgreSQL schema revision 10. Back up an existing installation before applying the explicit migration. See the [upgrade and rollback procedure](docs/operations.md#upgrade-and-rollback).

- Added refreshable derived profiles with up to 16 requested scalar fields and links to the current supporting revisions.
- Added scoped discovery of exact duplicate groups within the newest 256 live records, with a flag when older records fall outside the window.
- Use the `@lucidllm` npm scope and the `lucidllm-memory` Python distribution, imported as `lucidllm_memory`. Update imports if you used the former `@lucidnodes` scope or `lucidnodes_memory` module.
- Added filtered semantic index coverage over the newest 4,096 scoped live records. The HTTP v1 read and both SDKs distinguish an empty selector from incomplete indexing and work during a configured provider outage. Schema revision 10 supports the read.

- Added a compact reverse evidence lookup to HTTP v1, both SDKs and the demo host. The read reports current and retained membership with a signed continuation and uses the existing schema 10.
- Added opt-in pagination for compact retention previews through HTTP v1, both SDKs and the demo host. The cursor is bound to the workspace, user, cutoff and filters. This read uses the existing schema 10.
- Added guarded retention apply through HTTP v1, both SDKs and the demo host. Schema revision 10 stores a content-free marker for each completed batch. The service checks every approved revision and atomically deletes only the supplied, eligible records.
- Added a read-only retention preview through HTTP v1, both SDKs, and the demo host. An inclusive creation-time cutoff and optional exact filters select a bounded batch of scoped IDs and current revisions in schema revision 9.

- Added opt-in semantic search through a local Ollama embedding model. Schema revision 9 stores one vector for an explicitly indexed live revision, and edits and deletes purge superseded vectors. Existing lexical requests stay provider-free.
- Added revision-checked approval and rejection of exact-duplicate consolidation in schema revision 8. Approval atomically records survivor lineage and tombstones the duplicate. Repeating either decision returns a content-free receipt.
- Added exact-duplicate consolidation previews to HTTP v1, the TypeScript and Python SDKs, and the demo proxy. Review two current revisions and their proposed combined evidence without modifying either record. The preview uses schema revision 7.
- Added optional revision evidence references for explicit creates, guarded edits, and live and retained reads in schema revision 7.

- Added optional correction reasons on guarded edits that retain revision history. Schema revision 6 keeps existing snapshots readable and stores reasons with the versions each edit replaced.

- Added explicitly retained, guarded revision history to the service and both SDKs. Schema revision 5 preserves the schema-4 predecessor and stores up to four older snapshots. The new history endpoint returns up to five prior versions on an authorized live record.

## Earlier candidates

- Prepared local candidate versions npm `0.1.0-dev.14` and Python `0.1.0.dev14` with refreshed notices and package metadata verification.

- Updated the contracts runtime to Zod 4.6.7 to address [a resource-exhaustion advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5). Updated the Ajv contract-test and Vite development tools to patched releases.
- Prepared candidate versions npm `0.1.0-dev.13` and Python `0.1.0.dev13` for HTTP v1 and PostgreSQL schema revision 4.

- Added a dashboard action to recheck retained previous text, then load it into a clean edit draft for an explicit guarded save.
- Prepared npm `0.1.0-dev.12` and Python `0.1.0.dev12` prerelease candidates with schema revision 4.

- Added a single optional exact top-level metadata string filter to lexical search in the service, both SDKs and the dashboard.
- Prepared npm `0.1.0-dev.11` and Python `0.1.0.dev11` candidates with schema revision 4.

- Added an offline Python example command to check a private version-1 Memory export against the expected user declaration.
- Prepared npm `0.1.0-dev.10` and Python `0.1.0.dev10` candidates with schema revision 4.

- Added an optional inclusive creation-time cutoff for lexical search in the service, TypeScript and Python SDKs, and dashboard.
- Prepared npm `0.1.0-dev.9` and Python `0.1.0.dev9` prerelease candidates with schema revision 4.

- Added a reproducible PostgreSQL lexical retrieval evaluation with scoped fixtures, ordered-result checks and local latency observations.
- Prepared npm `0.1.0-dev.8` and Python `0.1.0.dev8` candidates with schema revision 4.

- Added a Python example command that exports up to 100 scoped live memories to a new private versioned JSON file.
- Prepared npm `0.1.0-dev.7` and Python `0.1.0.dev7` candidates with schema revision 4.

- Added opt-in lexical search explanations in the API, both SDKs and the dashboard. Explanations identify the live-text criterion and whether the exact source filter applied.
- Prepared npm `0.1.0-dev.6` and Python `0.1.0.dev6` prerelease candidates with schema revision 4.

- Added explicit dashboard context assembly for up to three selected memories. The preview checks each approved revision and shows only the current text and IDs.
- Prepared npm `0.1.0-dev.5` and Python `0.1.0.dev5` candidates with schema revision 4.

- Added exact source-reference filtering to lexical recall in the API, both SDKs and the dashboard.
- Prepared npm `0.1.0-dev.4` and Python `0.1.0.dev4` candidates with schema revision 4.

- Added opt-in retention and scoped inspection of one previous memory version in the API, SDKs and dashboard.
- Added schema revision 4 and coordinated npm `0.1.0-dev.3` and Python `0.1.0.dev3` prerelease candidates.

- Added optional revision-guarded memory edits across the API, TypeScript and Python SDKs, with draft-preserving conflict review in the dashboard.
- Added schema revision 3 and coordinated npm `0.1.0-dev.2` and Python `0.1.0.dev2` candidates.

- Added an optional source reference on explicit memory creation and scoped reads in the API, both SDKs and the dashboard. Deletion clears the reference while replay preserves the original creation receipt.
- Added an explicit upgrade to schema revision 2 and coordinated npm `0.1.0-dev.1` and Python `0.1.0.dev1` candidates.

- Added a source-built Compose install with private PostgreSQL 16, explicit migration and separate runtime database privileges.
- Added a tested retention and restore runbook, dependency notices in the SDK artifacts and an exact-archive GitHub prerelease gate.

- Added the Memory browser dashboard with two isolated demo identities, scoped record management, selected context preview and separate read and write recovery.
- Added runnable TypeScript, Python and React integrations, plus a Chromium gate through the Express host, Memory service and PostgreSQL.

- Added typed Node, same-origin browser, and Python sync and async clients for the v1 memory API, with bounded deadlines, redirect rejection and safe structured errors.
- Added React provider and search hooks with cancellation and session-aware results, plus clean installed SDK verification against one live service.

- Added a source-built PostgreSQL 16 HTTP service for scoped memory creation, reads, updates, deletion and lexical search. Creation receipts survive restarts and allow safe same-key replay.
- Added an explicit migration and database status CLI, liveness and readiness probes, and generated OpenAPI and JSON Schema references.

- Added a locked Node.js 24 workspace and Python 3.12 scaffold with public import paths, TypeScript declarations and Python typing metadata.
- Added a credential-free verification command and CI job for builds, unit coverage, local documentation links and clean installs of locally packed scaffolds.

- Defined the service, TypeScript and Python SDKs, React integration, demo and standalone examples.
- Defined the first HTTP contract, deterministic search and PostgreSQL persistence model.
- Added the `dev0` implementation checkpoints, acceptance criteria, and development guide.
