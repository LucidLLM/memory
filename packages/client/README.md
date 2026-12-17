# @lucidllm/memory

The root entry exports `createMemoryClient` and the browser entry exports `createHostMemoryClient`. Both expose typed memory operations and `MemoryApiError`. Imports remain inert. See [workspace verification](../../docs/development.md#install-and-build).

TypeScript HTTP SDK for using a self-hosted Memory service. Two ESM entry points let a Node host use a service credential and a browser use its application session.

| Entry | Exports | Intended audience |
| --- | --- | --- |
| `@lucidllm/memory` | `createMemoryClient`, `MemoryApiError`, public input and result types | Node 24 application backends, workers, and dashboard BFF. |
| `@lucidllm/memory/browser` | `createHostMemoryClient`, safe host client type, public browser error shape | Applications with a same-origin session-aware BFF. |

Depend on [contracts](../contracts/README.md) for wire validation. Map request and response keys at explicit transport boundaries. Preserve user metadata as supplied JSON. Importing the SDK starts no work. The Node client takes an injected service URL and key. The browser constructor takes a same-origin relative path and uses host session credentials.

The initial SDK supports health, readiness, add, list, search, get, update and delete. All native memory operations receive the authorized application user explicitly. App-facing inputs are idiomatic TypeScript. Pass `createdFrom` to search from an inclusive UTC millisecond cutoff on E09 or later. Pass `metadataEquals` for single-key exact metadata string filtering on E11 or later. Errors expose structured diagnostics without provider credentials or record contents. The [SDK guide](../../docs/sdk-typescript.md) defines method intent, error handling, retries, cancellation and browser integration.

Use `retainHistory: true` on a guarded edit and `history({ userId, id })` to inspect up to five predecessors. Set optional `changeReason` on the guarded edit to explain why the previous revision was replaced. Reasons require schema revision 6. The browser host forwards the scoped history route. See the [history contract](../../docs/api.md#bounded-revision-history).

In the development version, use a dedicated `assistant_writer` credential and `resolveAssistantKey({ userId, namespace, key })` from a trusted Node host to [resolve a preference key](../../docs/api.md#resolve-an-assistant-key). After confirmation, call [`applyAssistantWrite`](../../docs/sdk-typescript.md#apply-a-reviewed-preference) with the saved review and an explicit `idempotencyKey`. The browser client omits both methods.

With an admin credential, call `eraseMemory({ userId, id, ifRevision, idempotencyKey })` from a trusted Node application with schema 25 or later. [Erasure API](../../docs/api.md#erase-a-reviewed-memory)

In a trusted Node application with an admin credential, call `pruneHistory({ userId, idempotencyKey })` on a schema-24 or later service to remove one batch of expired predecessors. Reuse the key after a lost response. [Pruning API](../../docs/api.md#prune-expired-history)

Use `evidenceRefs` on create or guarded edit to record the application-owned IDs that support that revision. Read them on live records and retained snapshots. See the [evidence contract](../../docs/api.md#revision-evidence).

Call `discoverConsolidationCandidates({ userId })` for compact candidate ID groups. Inspect `truncated` and run pair preview before deciding. [Discovery contract](../../docs/api.md#discover-exact-duplicate-candidates).

Call `previewConsolidation({ userId, keepId, removeId })` to review a scoped exact-duplicate pair and its proposed replacement. See the [preview contract](../../docs/api.md#preview-exact-duplicate-consolidation).

The published archive includes ESM, declarations, this README and required license/notice material. Validate exports after installing the actual archive. Run a production browser build of the public browser entry and a standalone Node HTTP integration before release.

The schema-9 service supports optional semantic retrieval. Call `indexMemory({ userId, id, ifRevision })` with the live revision, then `search({ userId, query, mode: "semantic" })`. Omit the mode for ordinary lexical retrieval. Use `semanticIndexCoverage({ userId })` to inspect projection counts on the coverage-enabled service. Pass the search selectors to `filteredSemanticIndexCoverage` for coverage of one group. See [semantic retrieval](../../docs/sdk-typescript.md#semantic-retrieval).

Call `lookupEvidence({ userId, evidenceRef })` through either factory to find current and retained references to an exact evidence ID. Follow `nextCursor` until it is null, even after an empty page. See the [lookup contract](../../docs/api.md#find-records-that-reference-a-revoked-evidence-id).

Call `previewEvidenceWithdrawal({ userId, evidenceRef })` to review the effect of withdrawing an evidence ID. After approval, pass the preview's `reviewToken` and the complete list of reviewed `{ id, revision }` pairs to `applyEvidenceWithdrawal` with the same scope and evidence ID. On schema 12 you can include an opaque `actor` assertion in the approval. If the service reports a conflict, refresh the preview and review it again. See [evidence withdrawal](../../docs/api.md#preview-and-apply-an-evidence-withdrawal).

Call `previewRetention({ userId, createdThrough })` through either factory to review the oldest scoped memory IDs and current revisions at or before the cutoff. Pass selected ID and revision pairs to `applyRetention` to atomically delete that batch and receive the sorted `deletedIds`. Pass `cursor: null` to start paging and follow `nextCursor` with the same scope and filters. See [reviewed retention](../../docs/api.md#preview-scoped-retention).

Use `refreshProfile({ userId, keys })` through either factory to derive scalar attributes from live scoped memory metadata. Each attribute identifies its supporting revision. Repeat the call after updating or deleting the source records. [Profile contract](../../docs/api.md#refresh-a-derived-profile).
