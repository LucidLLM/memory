# lucidllm-memory

The typed package exports `MemoryClient`, `AsyncMemoryClient`, response models and `MemoryApiError`. See [workspace verification](../../docs/development.md#install-and-build).

Python 3.12+ HTTP SDK for connecting to the same Memory v1 service as Node applications. The distribution imports as `lucidllm_memory`.

## Public surface

- `MemoryClient` and `AsyncMemoryClient`, with context managers and explicit close behavior.
- `MemoryApiError`, with status and request ID when present, machine-readable code and local retry classification, and a diagnostic category.
- Typed health, readiness, add, list, search, get, update and delete results and idiomatic snake_case input models. Pass `created_from` to search from an inclusive UTC millisecond cutoff on E09 or later. On E11 or later, use `metadata_equals` for single-key exact metadata string filtering.

- Use `retain_history=True` with `if_revision` to retain several predecessors. `history(user_id=..., id=...)` returns them through either client. Schema revision 6 accepts optional `change_reason` and returns it on the snapshot that the update replaced. See the [history contract](../../docs/api.md#bounded-revision-history).
- In the development version, [resolve a preference key](../../docs/api.md#resolve-an-assistant-key) with a dedicated `assistant_writer` credential. Both clients expose `resolve_assistant_key(user_id=..., namespace=..., key=...)` and return `AssistantResolveResult`. After confirmation, call [`apply_assistant_write`](../../docs/sdk-python.md#apply-a-reviewed-preference) with the saved review and an explicit `idempotency_key`.
- With an admin credential, use `erase_memory(user_id=..., id=..., if_revision=..., idempotency_key=...)` in either client with schema 25 or later. [Erasure API](../../docs/api.md#erase-a-reviewed-memory)
- With an admin credential, use `prune_history(user_id=..., idempotency_key=...)` in either client on a schema-24 or later service to remove one batch of expired predecessors. Reuse the key after a lost response. [Pruning API](../../docs/api.md#prune-expired-history)
- Use `evidence_refs` on create or guarded edit to associate application-owned IDs with a revision. Both clients return them on live records and retained versions. See the [evidence contract](../../docs/api.md#revision-evidence).
- Call `discover_consolidation_candidates(user_id=...)` through either client for grouped IDs and an explicit overflow flag. [Discovery contract](../../docs/api.md#discover-exact-duplicate-candidates).
- Call `preview_consolidation(user_id=..., keep_id=..., remove_id=...)` through either client for a scoped exact-duplicate preview. See the [preview contract](../../docs/api.md#preview-exact-duplicate-consolidation).

The caller supplies HTTPS host configuration and a backend-only API key, or uses the documented local loopback host for development. Each operation that touches memory takes an explicit application-authorized `user_id`. Expose the same route and error semantics as TypeScript. Keep the public package independent of the Node toolchain and service internals after installation. See the [Python SDK guide](../../docs/sdk-python.md) for request behavior, versioning and lifecycle.

- An opted-in schema-9 service accepts `index_memory(user_id=..., id=..., if_revision=...)` and `search(user_id=..., query=..., mode="semantic")` through both clients. Use `semantic_index_coverage(user_id=...)` to inspect projection counts on the coverage-enabled service. Pass the search selectors to `filtered_semantic_index_coverage` for coverage of one group. See [semantic retrieval](../../docs/sdk-python.md#semantic-retrieval).

## Repository layout and release

Use `pyproject.toml` and `src/lucidllm_memory/`. Place owned tests under this package and reuse cross-language contract fixtures in the repo test suite. Document source commands using the repo's `uv` workflow. Verify the published wheel and source distribution from independent virtual environments with no workspace imports. Import each documented class from the package root, type-check a consumer example, confirm sync and async behavior against a running service, and include applicable license/notice material in the package artifact.

Call `lookup_evidence(user_id=..., evidence_ref=...)` through either client to find current and retained references to an exact evidence ID. Follow `next_cursor` until it is `None`, even after an empty page. See the [lookup contract](../../docs/api.md#find-records-that-reference-a-revoked-evidence-id).

Use `preview_evidence_withdrawal(user_id=..., evidence_ref=...)` to review the effect of withdrawing one exact evidence ID. Each item shows the reviewed revision, whether the record would be kept or deleted, its remaining evidence and the number of affected retained versions. After review, pass `preview.review_token` as `review_token` and every approved `{"id": item.id, "revision": item.revision}` to `apply_evidence_withdrawal` with the same user and evidence ID. On schema 12 you can include an opaque `actor` assertion in the approval. The receipt lists the deleted and kept IDs. See [evidence withdrawal](../../docs/api.md#preview-and-apply-an-evidence-withdrawal).

Call `preview_retention(user_id=..., created_through=...)` through either client to review scoped IDs and revisions at or before a UTC cutoff. The typed result carries `items`, `has_more` and `next_cursor`. Pass `cursor=None` explicitly to start paging and use the returned cursor with the same scope and filters. Submit the approved ID and revision dictionaries through `apply_retention` to receive the sorted `deleted_ids`. See [reviewed retention](../../docs/api.md#preview-scoped-retention).

Use `refresh_profile(user_id=..., keys=[...])` through either client to derive typed scalar attributes from live scoped memory metadata. Each attribute identifies its supporting revision. Repeat the call after updating or deleting the source records. [Profile contract](../../docs/api.md#refresh-a-derived-profile).
