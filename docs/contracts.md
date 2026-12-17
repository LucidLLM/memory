# LucidLLM Memory v1 contracts

This document governs contract ownership and conformance for the planned SDKs and service. [The API reference](api.md) specifies the endpoints and wire semantics. The service uses the TypeScript runtime validators and publishes generated references and shared synthetic vectors. SDK adapters are scheduled for Phase 1B.

## Ownership and generation

| Layer | Planned owner | Responsibility |
| --- | --- | --- |
| HTTP operation and payload validation | [`packages/contracts`](../packages/contracts/README.md) | Define typed runtime validators, route metadata, JSON constraints, and a single registry of stable wire errors. |
| Published language-neutral specification | [`docs/schemas`](schemas/README.md) | Generate [OpenAPI 3.1](schemas/openapi.json) and reusable [JSON Schema Draft 2020-12](schemas/memory.schema.json) from the contract sources with stable names and deterministic order. |
| Persistence and invariants | [`packages/core`](../packages/core/README.md) and [`packages/server`](../packages/server/README.md) | Enforce scope, transactions, pagination, rank and replay behavior that require runtime context. |
| TypeScript API | [`packages/client`](../packages/client/README.md) | Encode typed inputs, validate wire responses, and map explicitly between camelCase public types and snake_case wire DTOs. |
| Python API | [`packages/python`](../packages/python/README.md) | Maintain idiomatic public models and HTTP transport with conformance against the generated language-neutral schemas and shared vectors. |
| Examples | [Node](../examples/plain/README.md) and [Python](../examples/python/README.md) | Exercise published SDK entry points against the real service with equivalent input and observable outcomes in both languages. |

TypeScript runtime validators are authoritative for the generated schema documentation. The JSON Schema and OpenAPI output captures serializable shapes and individual value constraints. Database checks, authentication, cross-field relationships, and cursor ownership belong to application code and conformance tests. Keep their prose explanation beside the endpoint behavior.

Assign stable schema IDs and operation IDs. Compose reusable schema objects and references so collection items, details, and error responses cannot drift independently. The OpenAPI description includes request locations, media types, Bearer authentication, path-level security exceptions, response statuses, request ID, and idempotency header semantics where applicable. Bundle schemas for isolated offline validation. Avoid a generator that requires service startup, a database, a provider key, or package registry access.

Each boundary has an explicit unknown-field policy. Validate inputs at ingress according to their closed or open schema. Decode compatible responses with published required fields, preserve metadata as JSON data, and tolerate additive response fields where the version policy permits it. Do not recursively recase user-supplied metadata, guess default fields, coerce strings to numbers, or erase the distinction between omission and explicit null. Public response models can retain supported wire fields without exposing raw envelopes as the SDK abstraction.

## Change workflow

1. Update the canonical TypeScript runtime contract and [API behavior](api.md) together. Document the intended HTTP error, scope rules, and affected public SDK surfaces.
2. Add or amend deterministic vectors at `tests/fixtures/contracts/`. Use synthetic values and fixed timestamps. Add request and response pairs where practical, plus invalid requests and malformed responses.
3. Regenerate OpenAPI and JSON Schema with `npm run generate:contracts`. `npm run check:contracts` generates in memory and compares both tracked references without mutating them. Unit tests validate the OpenAPI document and check shared vectors against the runtime and generated JSON Schema. UTF-8 byte ceilings, malformed Unicode, metadata depth and canonical byte limits receive additional runtime checks.
4. Validate the generated schemas and examples in CI. Exercise the same vectors in the Express HTTP boundary, TypeScript request/response adapters, and Python transport/model tests. Exercise live state transitions separately against PostgreSQL.
5. Run isolated archive install checks and both SDK examples. Record any public API or wire changes in release notes and in the compatibility section of the API reference.

The generated files are release artifacts checked into source after generation exists. Review diffs for required fields, nullability, status codes, path names, auth methods and reference resolution. Never edit generated output manually. Require CI to fail on unexplained generated drift and fixture divergence.

## Required conformance vectors

| Area | Minimum coverage |
| --- | --- |
| Authentication and scope | Unauthenticated health and readiness. Missing and invalid Bearer credentials return `401`. A credential below the operation's required role returns `403 forbidden` before validation and replay. Every valid operation binds caller-derived workspace and explicit user. Same memory ID under another user or workspace produces the documented missing-resource result. |
| Mapping and optionality | CamelCase TypeScript properties map to snake_case wire keys. Nested user metadata keys preserve exact case. Unicode text, absent versus null versus empty fields, invalid scalars, extra request keys, and unknown additive response keys have specified outcomes. |
| Requests | All valid route/method combinations, URL encoding for user and path params, content-type validation, malformed JSON, bounds, and unsupported top-level fields. |
| Responses | Success and pagination envelopes, empty collection, cursor round-trip and wrong-scope rejection, structured error with `code`, `message`, and `request_id`, matching `x-request-id` header, invalid JSON, invalid response field, and empty delete response. |
| Search metadata equality | The optional `metadata_equals` is a closed string pair. A literal top-level property must have a JSON string equal to the supplied value, including the empty string. The response shape and prior omission behavior stay compatible. |
| Search cutoff | The optional `created_from` is a UTC instant with three fractional digits, applied inclusively to persisted creation time. It composes with the exact source filter. Omission preserves the existing request and response shapes. |
| Audit event range | Canonical exclusive and inclusive sequence strings, a bounded complete set for a subject-bound auditor, and strict per-operation effect tuples. SDK decoders check count, sequence order, user and single-workspace consistency. |
| Withdrawal attribution | Optional bounded actor assertion on apply. The bearer supplies principal and workspace, and the trusted host supplies the authorized user. The first commit fixes attribution and authorized replays preserve it. Earlier receipts retain their outcome. |
| Add replay | Identical canonical requests preserve the original `201` receipt under repeat and concurrent submission. The receipt contains only `id` and `created_at`. Changed payload with the same key conflicts. A retry after deletion does not create a replacement or change the old receipt. A different scope cannot observe another scope's replay. |
| Guarded edits | Match the revision of the inspected record, reject a stale guarded write without changing the record, and keep missing and inaccessible records indistinguishable. |
| Revision history | Scope-bound reads, an ordered array limited to five snapshots, a revision precondition for opt-in history and consistent validation of conflicting flags in both SDKs. |
| Revision evidence | Ordered, distinct arrays with bounded opaque IDs. Attach and replace with a current revision guard, inspect from live and retained projections, and verify that create replay includes the submitted array. |
| Evidence lookup | Exact evidence ID, independent live and retained membership, current revision, bounded scan, and a scope- and ID-bound cursor that can continue an empty page. |
| Semantic index coverage | Strict scoped query or JSON selector, bounded scan and match counts, and a checked overflow flag. Projection counts use the configured identity and current live revision. |
| Consolidation discovery | Scoped query, exact live text and JSON metadata, disjoint UUID groups from at most 256 records, and explicit overflow. |
| Consolidation preview | Distinct case-insensitive UUIDs, server-scoped pair, required typed revisions and optional opaque evidence in the preview response. Decoders reject mismatched IDs. |
| Expired history pruning | Admin-only scoped request with an explicit replay key. The durable count ranges from 0 to 100. Both SDKs reuse the original count and reject malformed receipts. |
| Retention apply | One to 100 distinct reviewed IDs with current revision guards, atomic scoped purge, a content-free replay marker, and a receipt belonging to the exact approved set. |
| Retention preview | Inclusive UTC cutoff and strict filters, stable oldest-first order, scope and deletion boundaries, bounded items with required current revisions and an overflow flag. Opt-in continuation binds to the selector and both scope boundaries. |
| Consolidation decision | Explicit decision and both reviewed revisions, scoped atomic approval or durable rejection, content-free replay and history lineage. |
| Profile refresh | One to 16 distinct literal keys, ordered typed attributes from live scoped metadata, current revision evidence, and strict binding to the requested sequence in SDK response decoders. |
| Retry behavior | Simulated transport interruption, cancellation, bounded deadlines, retryable and terminal responses, explicit-key replay and one generated key per add call, and zero automatic update/delete retries by default. |
| Browser routing | Browser transport targets the same-origin host path, uses the host session and CSRF policy, and supplies zero service key material to the browser bundle or logs. |

Give fixtures stable semantic names such as `add-explicit-fact`, `idempotency-conflict`, and `list-next-page`. Keep contract vectors deterministic and runnable offline. Live state checks use independent test workspaces and synthetic users so ordering and existence results stay meaningful.

## Assistant payloads

The development service and both server-side SDKs support [assistant key resolution](api.md#resolve-an-assistant-key) and [applying a reviewed change](api.md#apply-a-reviewed-preference) on schema 27. Apply requires an explicit `Idempotency-Key` and uses the existing schema 27 transaction. All four definitions appear in the generated references.

- `AssistantResolveInput` requires a user, namespace and lowercase UUIDv4 key. Only a live `AssistantResolveResult` carries a record ID and revision. A retired key cannot be reused.
- `AssistantApplyInput` adds the host’s actor assertion and UTC expiry. A put requires text and either an absence guard or an exact ID and revision. A delete requires the pair and forbids text. All four payloads reject extra fields, including workspace and principal assertions.
- Parse the request and `AssistantApplyReceipt` before calling `matchesAssistantApplyReceipt(request, receipt)`. The helper compares record UUIDs case-insensitively. A create starts at the record ID, a correction changes the reviewed revision on the same record and a deletion returns the removed revision.

The [shared vectors](../tests/fixtures/contracts/assistant.json) distinguish shape checks from request and receipt comparisons. Runtime validation also enforces UTF-8 limits, nonblank strings, the signed 64-bit sequence ceiling and equality of the initial revision and ID. Expiry validation checks syntax only. The service authorizes the scope, checks replay and enforces the time window after locking.

The contracts package includes four conflict codes for [reviewed preference changes](decisions/0003-reviewed-assistant-writes.md#transaction-and-recovery). This expands the TypeScript `ErrorCode` union. Update exhaustive mappings when upgrading the package. The generated `x-knownCodes` list is descriptive. HTTP v1 still accepts unfamiliar error strings. [Shared SDK fixtures](../tests/fixtures/contracts/sdk-http.json) exercise these responses through mock transports, including correlation, message redaction and a single attempt.

The [Node client](sdk-typescript.md#apply-a-reviewed-preference) maps `userId` and `expiresAt` to `user_id` and `expires_at`. Both [Python clients](sdk-python.md#apply-a-reviewed-preference) take those wire names directly. Both SDKs send the caller’s request key only in the header and reject mismatched receipts.

## Compatibility

Track HTTP majors, persisted database migration versions, and package versions independently. `/v1` is the native Memory API. Treat renames, incompatible auth changes, new required fields, changed cursor semantics, and changed success or error behavior as compatibility decisions. Define forward compatibility for additive response properties and unknown error code strings while preserving established behavior and required fields. A v1 client must be able to report an unfamiliar structured error safely.

Use the documented HTTP v1 authentication, methods, scopes, and package names. Other API formats require a separately tested compatibility adapter or migration tool.
