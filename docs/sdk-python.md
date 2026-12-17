# Python SDK

If you installed a private preview, install the renamed distribution and update your imports to `lucidllm_memory`. Existing HTTP v1 deployments and stored records use the same protocol and schema.

The `lucidllm-memory` distribution supplies synchronous and asynchronous HTTP clients for the same self-hosted service as the [TypeScript SDK](sdk-typescript.md). Python 3.12 is the baseline. Use `uv` for repository development and install the tested wheel or source distribution into a clean consumer.

After a registry release, install with `python -m pip install lucidllm-memory` or add the distribution with `uv add lucidllm-memory`. During development test the locally built wheel in an isolated environment.

## Client setup

Import `MemoryClient` and `AsyncMemoryClient` from `lucidllm_memory`. Pass keyword-only `base_url`, `api_key` and optional `timeout` in seconds. Both clients use the same HTTPX async transport and shared request builders, validation and typed results.

Construction validates configuration. Use `with MemoryClient(...)` or `async with AsyncMemoryClient(...)` to close owned HTTPX connections. The synchronous client drives a private asyncio runner and must be called and closed on one thread outside a running event loop. Use the async client within one event loop. For injection, pass either an HTTPX `AsyncBaseTransport` as `transport` or an `AsyncClient` as `client`, unused on a different event loop. The caller owns injected handles and the transport must honor cancellation. A borrowed HTTPX client retains the caller's logging policy. Use the owned transport or transport injection to keep full request URLs out of HTTPX logs. Application-enabled HTTPcore DEBUG diagnostics can include upstream response headers.

A downstream app reads service URL and key from its secret configuration, authorizes the user in the application's own scope, and passes a user ID explicitly for each protected operation. The host maps the Bearer credential to a workspace. Try this sequence with a local key and synthetic preference in the [Python example](../examples/python/README.md). Keep the service key in server processes, including when Python serves a browser's BFF.

## Public methods and models

| Method | Inputs | Return |
| --- | --- | --- |
| `health()` | Optional per-call deadline options. | Typed process liveness response. |
| `ready()` | Optional per-call deadline options. | Typed service readiness response. |
| `resolve_assistant_key(...)` | Keyword-only `user_id`, `namespace` and lowercase UUIDv4 `key` with an `assistant_writer` credential. | [`AssistantResolveResult`](api.md#resolve-an-assistant-key) with state `absent`, `retired` or `live`. |
| `apply_assistant_write(...)` | [Reviewed change](#apply-a-reviewed-preference) with an explicit `idempotency_key`. | `AssistantApplyReceipt` with outcome, ID, revision and decimal sequence string. |
| `get_audit_event_range(...)` | Keyword-only `user_id`, exclusive `start_sequence` and inclusive `end_sequence` as decimal strings and a subject-bound auditor bearer. | Ordered `list[AuditEvent]` with header fields, approval digest and content-free effects. [HTTP contract](api.md#read-a-bounded-audit-event-range) |
| `get_audit_event_header(...)` | Keyword-only `user_id`, `sequence` as a positive decimal string and a subject-bound auditor bearer on the client. | `AuditEventHeader` with scope, UTC `occurred_at`, mutation principal, operation and hashes. [HTTP contract](api.md#read-one-audit-event-header) |
| `add(...)` | Keyword-only `user_id`, `text`, optional `metadata`, `source_ref`, `evidence_refs` and `idempotency_key`. | Typed receipt with `id` and `created_at`. |
| `list(...)` | Keyword-only `user_id`, optional `limit` and `cursor`. | `items` and opaque `next_cursor` in a typed page. |
| `search(...)` | Keyword-only `user_id`, `query`, optional `limit`, `source_ref`, `created_from`, `metadata_equals` and `explain`. | Ordered `items` and an optional `SearchExplanation`. |
| `discover_consolidation_candidates(...)` | Keyword-only `user_id`. | `ConsolidationCandidates` with disjoint ID groups, examined-record count and overflow. |
| `preview_consolidation(...)` | Keyword-only `user_id`, `keep_id` and `remove_id`. | `ConsolidationPreview` with reviewed IDs, revisions, evidence, and proposed replacement. |
| `prune_history(...)` | Admin credential, keyword-only `user_id` and caller-supplied `idempotency_key`. | `HistoryPruneReceipt` with the original `pruned_count`. |
| `set_history_hold(...)` | Admin credential, keyword-only `user_id`, boolean `held` and caller-supplied `idempotency_key`. | `HistoryHoldReceipt` with the original `held` state. [HTTP contract](api.md#set-or-release-a-history-hold) |
| `apply_retention(...)` | Keyword-only `user_id`, `created_through`, selected `items`, optional `source_ref` and `metadata_equals`. | `RetentionApplyReceipt` with sorted `deleted_ids`. |
| `refresh_profile(...)` | Keyword-only `user_id` and ordered `keys`. | `DerivedProfile` with typed attributes and `ProfileEvidence`. |
| `lookup_evidence(...)` | Keyword-only `user_id`, exact `evidence_ref`, optional scan `limit` and `cursor`. | `EvidenceLookupPage` with typed matches and `next_cursor`. |
| `preview_evidence_withdrawal(...)` | Keyword-only `user_id` and exact `evidence_ref`. | `EvidenceWithdrawalPreview` with the complete reviewed set, proposed actions, retained-revision counts and an opaque `review_token`. |
| `apply_evidence_withdrawal(...)` | Keyword-only `user_id`, exact `evidence_ref`, all reviewed `items` as `{"id": id, "revision": revision}` mappings and the preview's `review_token`. | `EvidenceWithdrawalReceipt` with `deleted_ids` and `kept_ids`. |
| `preview_retention(...)` | Keyword-only `user_id`, `created_through`, optional `limit`, `source_ref`, `metadata_equals` and `cursor`. | `RetentionPreview` with typed candidates, `has_more` and `next_cursor`. |
| `decide_consolidation(...)` | Keyword-only `user_id`, `keep_id`, `remove_id`, `keep_revision`, `remove_revision` and `decision`. | Content-free `ConsolidationDecisionReceipt`. |
| `get(...)` | Keyword-only `user_id` and memory `id`. | Typed memory. |
| `previous(...)` | Keyword-only `user_id` and memory `id`. | `PreviousResult` with `current_revision` and optional retained snapshot. |
| `history(...)` | Keyword-only `user_id` and memory `id`. | `RevisionHistoryResult` with `current_revision` and up to five typed predecessors, newest first. |
| `update(...)` | Keyword-only `user_id`, memory `id`, and a patch containing `text` or `metadata` or both. Supplied metadata replaces the full object. Optional `if_revision` guards the edit with the inspected memory's `revision`. | Updated typed memory. |
| `delete(...)` | Keyword-only `user_id` and memory `id`. | `None` upon successful response validation. |

Use idiomatic snake_case field names. Separate transport decoding from public models so a well-formed future optional server property can be accepted without becoming an accidental public method or property. Represent partial updates with a typed omission sentinel or an equally precise option model. Omit unsupplied keys and reject explicit `None` for `text` and `metadata`. Decode UTC RFC 3339 timestamps into timezone-aware `datetime` values in public models. A typed memory includes `id`, `user_id`, `text`, `metadata`, `created_at`, and `updated_at`. Its optional `source_ref` and `revision` fields are `None` when their wire properties are absent. Omit the add keyword for a record with no source reference. A create request with `source_ref` needs E01 or later. On E04 or later, use `client.search(user_id=user_id, query=query, source_ref=reference)` for exact, case-sensitive filtering in either client. On E09 or later, pass `created_from` as an exact UTC millisecond string such as `2026-04-01T12:00:00.001Z` to include memories created at or after that instant. It combines with `source_ref`. Earlier services return a validation error for the new field. On E11 or later, either client also accepts `metadata_equals={"key": "Ticket.Label", "value": "ready"}`, which uses the public `MetadataEquals` type. An empty string is an exact value. Omit a filter keyword when unused. Validate dates, JSON objects, and status-dependent envelopes in one decoding path. Reuse published contract examples to validate successful shape and error payloads. Preserve arbitrary JSON metadata keys and values exactly.

Export `MemoryApiError` for expected operation errors, with status, string code and request ID when available, plus SDK-derived retry classification. The name is distinct from the Python built-in `MemoryError`. Network, timeout, redirect, malformed response and HTTP failures have separate kinds. Async caller cancellation propagates as `asyncio.CancelledError`. Preserve the package's approved exception chaining without embedding auth headers, user content or raw bodies in exception messages or repr output. A caller can correlate an operation with service logs by request ID.

Inspect an audit range with the subject-bound client. The async client accepts the same arguments. The response models convert timestamps to `datetime` and effects to tuples. Use the [raw HTTP capture](operations.md#share-an-anchored-mutation-range-with-an-auditor) to prepare the offline evidence file.

```python
events = auditor_client.get_audit_event_range(user_id="example-user", start_sequence="0", end_sequence="3")
```

## Resolve an assistant key

On the development service with schema 27, configure a separate client for the exact user and namespace. Both clients send one request, reject extra response fields and propagate an unsupported route as an error. Only a live result supplies an ID and revision. Both fields are `None` otherwise.

```python
result = assistant_client.resolve_assistant_key(user_id=user_id, namespace="preferences", key=key)
```

Use `await` with the same arguments on `AsyncMemoryClient`.

## Apply a reviewed preference

Use the development SDK and a schema 27 service that supports [apply](api.md#apply-a-reviewed-preference). Keep the dedicated writer credential in the trusted host. After [explicit confirmation](decisions/0003-reviewed-assistant-writes.md#who-can-approve-a-change), dispatch the saved fields. For a correction, use the exact reviewed `AssistantTarget` mapping.

```python
receipt = assistant_client.apply_assistant_write(
    user_id=user_id, namespace="preferences", key=key, actor=actor,
    expires_at=expires_at, idempotency_key=idempotency_key, action="put",
    expected={"id": record_id, "revision": revision}, text=text,
)
```

Use `await` with the same arguments on `AsyncMemoryClient`. Keep the logical `key` stable and save a separate fresh request key per review. Pass expiry as a UTC string with milliseconds ending in `Z`. To create, use `expected="absent"` with a put. To delete, use `action="delete"` with the exact ID and revision and omit `text` entirely.

Both clients make one attempt and check the receipt against the action and guard. A timeout, lost reply, cancellation after dispatch, invalid receipt or 5xx leaves the outcome uncertain. [Recover](decisions/0003-reviewed-assistant-writes.md#transaction-and-recovery) only with current authority in the same session and all the original arguments, including the request key and expiry. An expired review can still recover a committed receipt. An older service may return 404. Never fall back to ordinary memory writes.

## Explain a search

Use `client.search(user_id=user_id, query=query, explain=True)` with either client on E06 or later. The returned `SearchExplanation` exposes `mode`, `matched_on` and `source_filter_applied`. The same criteria describe the completed search with or without results. Ordinary calls and calls with `explain=False` send the established request and set the result's `explanation` to `None`. A missing, malformed or inconsistent requested descriptor produces a response error. Older services surface their validation error after one request.

## Discover exact duplicate candidates

`MemoryClient.discover_consolidation_candidates(user_id=...)` and the async method return `ConsolidationCandidates` with `groups`, `scanned_count` and `truncated`. Pass two IDs to `preview_consolidation` to inspect current revisions and evidence before deciding. Use scoped list pages to audit older records when `truncated` is true. [HTTP behavior](api.md#discover-exact-duplicate-candidates).

## Preview exact duplicates

Call `client.preview_consolidation(user_id=user_id, keep_id=keep_id, remove_id=remove_id)` or await the same method on `AsyncMemoryClient`. Its `keep` and `remove` records expose the IDs and revisions observed during the read. The `replacement` exposes the proposed text and metadata. Each object also exposes `source_ref` and `evidence_refs` when available. The [preview contract](api.md#preview-exact-duplicate-consolidation) defines exact matching and evidence ordering.

The read-only preview makes one request. Both clients raise `MemoryApiError` with `consolidation_conflict` for an ineligible pair or `not_found` for a missing or inaccessible candidate. They reject successful responses that assign the requested IDs to the wrong roles.

## Decide on the reviewed duplicate

After reviewing the preview, call `decide_consolidation` with its IDs and revisions and pass `decision="approve"` or `decision="reject"`. Both clients return a `ConsolidationDecisionReceipt` with the decision, both IDs and the resulting `keep_revision`. Repeat the same request after an ambiguous outcome. If a live revision changed before a new decision, inspect a fresh preview. An approval exposes `consolidated_from` on the survivor’s previous revision in `history`. See the [decision contract](api.md#approve-or-reject-a-consolidation) for other conflicts and deletion behavior.

## Preview scoped retention

Call `client.preview_retention(user_id=user_id, created_through="2026-01-02T03:04:05.678Z", limit=10)` or await the same method on `AsyncMemoryClient`. The inclusive cutoff uses original creation time. Each `RetentionCandidate` carries `id`, `revision` and UTC-aware `created_at`. `has_more` indicates additional eligible records. See the [HTTP preview](api.md#preview-scoped-retention) for filters and bounds.

Pass `cursor=None` explicitly to opt in on the first request. In either client, pass the returned `next_cursor` string with the same cutoff and filters to inspect the next page. Stop when `next_cursor` is `None`. Omitting the cursor requests a single batch. [Pagination contract](api.md#continue-a-retention-review).

Call `client.apply_retention(user_id=user_id, created_through=cutoff, items=approved)` or await the async equivalent on a schema-10 service. Build `approved` as `[{"id": item.id, "revision": item.revision} for item in selected]` from the candidates you reviewed. Pass any preview filters again. Retry the same reviewed pairs after an ambiguous outcome. If the server reports a conflict, preview the current set before submitting new revisions. See the [apply contract](api.md#apply-reviewed-retention).

## Manage a scoped history hold

Call `client.set_history_hold(user_id=user_id, held=True, idempotency_key=key)` or await the async equivalent with an admin credential. Use `held=False` and a new key for a release. The application stores the key with the instruction and reuses the original input to recover a lost response. The receipt describes that instruction even after later changes. [Operator procedure](operations.md#set-or-release-a-scoped-history-hold)

## Prune expired history

Call `client.prune_history(user_id=user_id, idempotency_key=key)` or await the same method on `AsyncMemoryClient` with an admin credential and schema revision 24 or later. The receipt's `pruned_count` comes from the original batch. Retry with the same explicit key and user ID after a lost response. Use a fresh key for each new batch. [Pruning API](api.md#prune-expired-history)

## Erase a reviewed memory

With a schema-25 or newer service and an admin credential, call `client.erase_memory(user_id=user_id, id=id, if_revision=revision, idempotency_key=key)` or await the same method on `AsyncMemoryClient`. The method returns `None`. Reuse the exact request after a lost response. [Erasure API](api.md#erase-a-reviewed-memory)

## Refresh a derived profile

Call `client.refresh_profile(user_id=user_id, keys=["meeting_format", "send_digest"])` on `MemoryClient` or await the same method on `AsyncMemoryClient`. `DerivedProfile.attributes` contains `ProfileAttribute` objects with a `key`, a string, number or boolean `value`, and a `ProfileEvidence` with the winning ID, revision and optional source and evidence references. Call again after changing the contributing memories. See the [HTTP contract](api.md#refresh-a-derived-profile).

## Guard an edit

```python
record = client.get(user_id=user_id, id=memory_id)
if record.revision is not None:
    changed = client.update(user_id=user_id, id=record.id,
                            patch={"text": "A reviewed fact.", "if_revision": record.revision})
```

On an enabled service, pass `as_of="2026-01-02T03:04:05.678Z"` to either client's `get` for a retained revision. Handle `404 not_found` when the selected time is outside available coverage. [Point-in-time API](api.md#read-one-memory-at-a-point-in-time)

When a guarded write receives `409 revision_conflict`, fetch the current record and review it before deciding whether to resubmit. Both synchronous and asynchronous clients expose the same error fields and treat the conflict as terminal for that request.

## Inspect several revisions

Use `retain_history=True` in a patch that carries the current `if_revision`. Both clients expose `history(user_id=user_id, id=memory_id)`. The result has `current_revision` and an `items` list of `PreviousVersion` values in newest-first commit order. Supply `change_reason` on the guarded update to explain why the previous version was replaced. The corresponding history item carries the reason, or `None` when the caller omitted it. Read or compare a version before copying its values into another guarded PATCH. See the [history contract](api.md#bounded-revision-history) for the cap, reset behavior and compatibility.

### Recover a retained revision

After reviewing the current record and selecting a retained snapshot, pass its values to `update`. This example assumes `client`, `user_id`, `memory_id` and the selected historical token `selected_revision` are supplied by the caller.

```python
live = client.get(user_id=user_id, id=memory_id)
history = client.history(user_id=user_id, id=memory_id)
if history.current_revision != live.revision:
    raise ValueError("The history and live revision differ. Review the current record again.")
snapshot = next((item for item in history.items if item.revision == selected_revision), None)
if snapshot is None:
    raise ValueError("The selected revision is no longer retained.")

# Confirm these reviewed values before sending the update.
restored = client.update(user_id=user_id, id=memory_id, patch={
    "text": snapshot.text,
    "metadata": snapshot.metadata,
    "evidence_refs": snapshot.evidence_refs or [],
    "if_revision": history.current_revision,
    "retain_history": True,
    "change_reason": "Restored the reviewed values.",
})
```

Use the same arguments with `await` on `AsyncMemoryClient`. A conflict calls for a fresh review. The returned `restored.revision` identifies the new live version. See the [recovery rules](api.md#recover-retained-values).

### Trace a revision to its evidence

Both clients accept `evidence_refs=["Ticket.42", "Message.13"]` on add. A live memory or retained version exposes `evidence_refs`, with `None` representing an absent field. Pass `if_revision` and the complete new list in a patch, or use an empty list to clear it. Retention flags preserve the old evidence in the snapshot. See the [evidence contract](api.md#revision-evidence).

Call `client.lookup_evidence(user_id=user_id, evidence_ref="Ticket.42", limit=100)` or await the same method on `AsyncMemoryClient`. Each `EvidenceMatch` carries `id`, `current_revision`, `live` and `retained`. Follow every non-`None` `next_cursor`, including across empty pages. Send each cursor with the same user and evidence ID. See the [HTTP lookup contract](api.md#find-records-that-reference-a-revoked-evidence-id).

### Review and withdraw an evidence ID

Both clients expose `preview_evidence_withdrawal(user_id=user_id, evidence_ref=evidence_ref)` on schema 11 or later. Review each item's `action`, `remaining_evidence_refs`, `retained_removed` and `retained_updated`. After approval, pass the complete list `[{"id": item.id, "revision": item.revision} for item in preview.items]` as `items` to `apply_evidence_withdrawal` with `review_token=preview.review_token`, the same user and the same evidence ID.

On schema 12, the trusted host may supply `actor="operator:reviewer-17"` in either client. Omit it when calling an older service. The SDK sends one approval attempt. On an interrupted response, explicitly replay the original approval. If the reviewed set no longer matches, handle `409 evidence_withdrawal_conflict` by preparing a fresh preview for review. Use a fresh evidence lookup, recall query and profile refresh to check what changed. [HTTP contract](api.md#preview-and-apply-an-evidence-withdrawal)

## Inspect a previous version

Set `retain_previous=True` in a patch that includes `if_revision`. Both client classes expose `previous(user_id=user_id, id=memory_id)` for explicit inspection. The result has a current revision and either `None` or a typed snapshot of the prior text, metadata, revision and UTC last-update time. Use the current revision to associate the snapshot with the displayed record.

## Retry and lifecycle behavior

Each operation sends one attempt. Both paths share a total deadline covering HTTP dispatch and response body reads. The default is 10 seconds. `timeout` accepts 0.001 through 120 seconds at construction or per call. A transient read failure may be marked `retryable` for application policy. Send the required `Idempotency-Key` on every add. Generate one key per call when omitted. An add replay requires the same key and canonical payload. Persist and supply your own key for operations that may be retried across separate calls. A replay returns the documented original receipt even when the corresponding memory was subsequently deleted. A key reused for a different canonical payload is a terminal conflict. Update and delete use one attempt by default. Handle missing-auth, invalid-scope and validation errors as terminal. Both clients reject redirects. The bearer is attached only to protected routes. Owned clients ignore ambient proxy and credential settings. Keep tracing and log outputs safe by construction.

Tests verify proper closing of owned handles, no closing of caller-owned injection, cancelled async work, deadline exhaustion, invalid or missing response bodies, strict method and query encoding, and the same error classes and stable codes as TypeScript.

## Call the local service

```python
import os

from lucidllm_memory import MemoryClient

with MemoryClient(
    base_url=os.environ.get("MEMORY_BASE_URL", "http://127.0.0.1:8787"),
    api_key=os.environ["MEMORY_API_KEY"],
) as client:
    receipt = client.add(
        user_id="demo-user",
        text="A synthetic meeting preference.",
        source_ref="Notebook.Page-12",
        idempotency_key="local-python-smoke-1",
    )
    record = client.get(user_id="demo-user", id=receipt.id)
```

## Source and distribution checks

Use `packages/python/pyproject.toml` and a `src/lucidllm_memory/` package layout. Include package type information if exported annotations are part of the public API. Keep development/test dependencies outside the base install. Build a wheel and source distribution, install each into a clean virtual environment, and verify the documented environment-variable flow and public imports. Run the Python example and both public client classes against a service built from the release candidate.

Keep Python imports independent of the TypeScript workspace, shell scripts, and a provider or PostgreSQL connection. Contract fixtures and generated schemas are conformance test inputs. They do not create a Node runtime dependency for installed Python customers. Treat changes to return models, exception properties, and default transport behavior as public compatibility decisions independently of HTTP version.

## Semantic retrieval

Call `client.index_memory(user_id=user_id, id=record.id, if_revision=record.revision)` using the revision from a scoped read. Then call `client.search(user_id=user_id, query=query, mode="semantic", explain=True)`. `AsyncMemoryClient` accepts the same keyword arguments and both calls are awaitable there. Indexing returns a `SemanticIndexReceipt`. Search returns the normal `SearchResult` with `matched_on="live_embedding"` when explained.

Call `client.semantic_index_coverage(user_id=user_id)` or await the same method on the async client. `SemanticIndexCoverage` exposes `scanned_count`, `indexed_count` and `truncated`. The database-only read works during a provider outage when semantic search is configured. For a selected group, call `client.filtered_semantic_index_coverage(user_id=user_id, source_ref=source_ref, metadata_equals={"key": "group", "value": "active"})`. The optional `created_from` uses the same inclusive UTC cutoff as search. The returned `FilteredSemanticIndexCoverage` adds `matching_count` and counts indexed projections within the matches. Both sync and async clients expose the read. [Coverage contract](api.md#inspect-semantic-index-coverage).

Omit `mode` for lexical search. Both modes accept the same filters. A scoped indexing request is single-attempt, and a caller can explicitly repeat the same revision. See the [semantic contract](api.md#optional-semantic-search) for provider configuration, ranking and errors.
