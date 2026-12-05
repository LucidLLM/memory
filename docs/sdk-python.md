# Python SDK

If you installed a private preview, install the renamed distribution and update your imports to `lucidllm_memory`. Existing HTTP v1 deployments and stored records use the same protocol and schema.

The `lucidllm-memory` distribution supplies synchronous and asynchronous HTTP clients for the same self-hosted service as the [TypeScript SDK](sdk-typescript.md). Python 3.12 is the baseline. Use `uv` for repository development and install the tested wheel or source distribution into a clean consumer.

After a registry release, install with `python -m pip install lucidllm-memory` or add the distribution with `uv add lucidllm-memory`. During development test the locally built wheel in an isolated environment.

## Client setup

Import `MemoryClient` and `AsyncMemoryClient` from `lucidllm_memory`. Pass keyword-only `base_url`, `api_key` and optional `timeout` in seconds. Both clients use the same HTTPX async transport and shared request builders, validation and typed results.

Construction validates configuration. Use `with MemoryClient(...)` or `async with AsyncMemoryClient(...)` to close owned HTTPX connections. The synchronous client drives a private asyncio runner and must be called and closed on one thread outside a running event loop. Use the async client within one event loop. For injection, pass either an HTTPX `AsyncBaseTransport` as `transport` or an `AsyncClient` as `client`, unused on a different event loop. The caller owns injected handles and the transport must honor cancellation. A borrowed HTTPX client retains the caller's logging policy. Use the owned transport or transport injection to keep full request URLs out of HTTPX logs. Application-enabled HTTPcore DEBUG diagnostics can include upstream response headers.

A downstream app reads service URL and key from its secret configuration, authorizes the user in the application's own scope, and passes a user ID explicitly for each protected operation. The host maps the Bearer credential to a workspace. Teach this sequence using a local key and synthetic preference in the planned Python example. Keep the service key in server processes, including when Python serves a browser's BFF.

## Public methods and models

| Method | Inputs | Return |
| --- | --- | --- |
| `health()` | Optional per-call deadline options. | Typed process liveness response. |
| `ready()` | Optional per-call deadline options. | Typed service readiness response. |
| `add(...)` | Keyword-only `user_id`, `text`, optional `metadata`, `source_ref` and `idempotency_key`. | Typed receipt with `id` and `created_at`. |
| `list(...)` | Keyword-only `user_id`, optional `limit` and `cursor`. | `items` and opaque `next_cursor` in a typed page. |
| `search(...)` | Keyword-only `user_id`, `query`, optional `limit`, `source_ref`, `created_from`, `metadata_equals` and `explain`. | Ordered `items` and an optional `SearchExplanation`. |
| `get(...)` | Keyword-only `user_id` and memory `id`. | Typed memory. |
| `previous(...)` | Keyword-only `user_id` and memory `id`. | `PreviousResult` with `current_revision` and optional retained snapshot. |
| `update(...)` | Keyword-only `user_id`, memory `id`, and a patch containing `text` or `metadata` or both. Supplied metadata replaces the full object. Optional `if_revision` guards the edit with the inspected memory's `revision`. | Updated typed memory. |
| `delete(...)` | Keyword-only `user_id` and memory `id`. | `None` upon successful response validation. |

Use idiomatic snake_case field names. Separate transport decoding from public models so a well-formed future optional server property can be accepted without becoming an accidental public method or property. Represent partial updates with a typed omission sentinel or an equally precise option model. Omit unsupplied keys and reject explicit `None` for `text` and `metadata`. Decode UTC RFC 3339 timestamps into timezone-aware `datetime` values in public models. A typed memory includes `id`, `user_id`, `text`, `metadata`, `created_at`, and `updated_at`. Its optional `source_ref` and `revision` fields are `None` when their wire properties are absent. Omit the add keyword for a record with no source reference. A create request with `source_ref` needs E01 or later. On E04 or later, use `client.search(user_id=user_id, query=query, source_ref=reference)` for exact, case-sensitive filtering in either client. On E09 or later, pass `created_from` as an exact UTC millisecond string such as `2026-04-01T12:00:00.001Z` to include memories created at or after that instant. It combines with `source_ref`. Earlier services return a validation error for the new field. On E11 or later, either client also accepts `metadata_equals={"key": "Ticket.Label", "value": "ready"}`, which uses the public `MetadataEquals` type. An empty string is an exact value. Omit a filter keyword when unused. Validate dates, JSON objects, and status-dependent envelopes in one decoding path. Reuse published contract examples to validate successful shape and error payloads. Preserve arbitrary JSON metadata keys and values exactly.

Export `MemoryApiError` for expected operation errors, with status, string code and request ID when available, plus SDK-derived retry classification. The name is distinct from the Python built-in `MemoryError`. Network, timeout, redirect, malformed response and HTTP failures have separate kinds. Async caller cancellation propagates as `asyncio.CancelledError`. Preserve the package's approved exception chaining without embedding auth headers, user content or raw bodies in exception messages or repr output. A caller can correlate an operation with service logs by request ID.

## Explain a search

Use `client.search(user_id=user_id, query=query, explain=True)` with either client on E06 or later. The returned `SearchExplanation` exposes `mode`, `matched_on` and `source_filter_applied`. The same criteria describe the completed search with or without results. Ordinary calls and calls with `explain=False` send the established request and set the result's `explanation` to `None`. A missing, malformed or inconsistent requested descriptor produces a response error. Older services surface their validation error after one request.

## Guard an edit

```python
record = client.get(user_id=user_id, id=memory_id)
if record.revision is not None:
    changed = client.update(user_id=user_id, id=record.id,
                            patch={"text": "A reviewed fact.", "if_revision": record.revision})
```

When a guarded write receives `409 revision_conflict`, fetch the current record and review it before deciding whether to resubmit. Both synchronous and asynchronous clients expose the same error fields and treat the conflict as terminal for that request.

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
