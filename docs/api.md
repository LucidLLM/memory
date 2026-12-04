# Phase 1 HTTP API

The Phase 1A service implements this v1 HTTP surface. The [runtime contracts and generated schemas](contracts.md) define executable shapes and document the additional limits enforced by the service.

## Authentication and scopes

`GET /health` and `GET /ready` take no query parameters and expose only a minimal `{"status":"ok"}` response when healthy or ready. A not-ready result uses `503` and the standard error envelope. Network policy should expose readiness only where operators and load balancers need it. All memory routes require `Authorization: Bearer <key>`. The server maps the credential to its trusted workspace. The bootstrap credential represents a trusted application able to act for users in that workspace. `user_id` is explicit for every memory operation in the indicated location. Any accepted cursor is scoped to that workspace and user. By-ID access to a nonexistent or out-of-scope record has the same response.

Use JSON for JSON requests, reject unknown request fields and validate responses in both SDKs. JSON object output metadata is present even when empty. An ID is a server-assigned UUID. Timestamps use UTC RFC 3339 with three fractional digits and a `Z` suffix. The database stores ordering timestamps at millisecond precision so a cursor can carry the exact value. UUID order breaks ties.

## Routes

| Method and path | Query or request body | Success |
| --- | --- | --- |
| `GET /health` | None | `200`, liveness status |
| `GET /ready` | None | `200`, readiness status |
| `POST /v1/memories` | Body `{user_id,text,metadata?}`, header `Idempotency-Key` required | `201`, `{id,created_at}` receipt |
| `GET /v1/memories` | Query `user_id`, optional `limit` and `cursor` | `200`, `{items,next_cursor}`. Cursor is a string or `null`. |
| `POST /v1/memories/search` | Body `{user_id,query,limit?}` | `200`, `{items}` from the scoped search |
| `GET /v1/memories/{id}` | Query `user_id` | `200`, Memory record |
| `PATCH /v1/memories/{id}` | Query `user_id`, body `{text?,metadata?}` with at least one field | `200`, updated Memory record |
| `DELETE /v1/memories/{id}` | Query `user_id` | `204`, empty response |

A Memory record has `id`, `user_id`, `text`, `metadata`, `created_at` and `updated_at`. Empty search results return `{"items":[]}`. Internal scope IDs, receipts, ranking implementation details and tombstone state stay inside the service.

## Validation and ordering

- Treat `user_id` as an opaque, case-sensitive caller identifier. Require a nonempty value that is within 256 UTF-8 bytes, excluding control characters and leading and trailing whitespace. Keep the exact accepted value.
- Treat memory text as UTF-8 data. Require at least one non-whitespace character and allow up to 32 KiB on create or update. Preserve accepted text, including whitespace. Reject characters the storage driver cannot represent, including U+0000 and unpaired surrogates. These constraints apply to string fields before persistence.
- Metadata is a JSON object with string keys and JSON values. Default to `{}` when omitted on create. Bound canonical metadata to 16 KiB and depth 16. Keep reserved plumbing outside caller metadata. Reject unsafe ambiguity such as non-finite numbers and an integer outside the interoperable IEEE 754 safe range. Do not merge caller objects into trusted configuration.
- PATCH preserves omitted fields and replaces supplied fields, with full replacement of metadata. Reject `null` and an empty patch. Apply the change atomically to the scoped row. Concurrent valid writes have last committed update semantics. Conditional update and history are later contracts.
- The body size ceiling is 64 KiB for UTF-8 JSON. Return a stable error if it is exceeded. Use a default list and search limit of 20 and allow integers from 1 to 100. Reject duplicate query parameters or values that fail parsing.
- Require a nonblank query of up to 1,024 UTF-8 bytes. Phase 1 uses PostgreSQL `plainto_tsquery` with `simple` tokenization on memory text and orders by `ts_rank_cd DESC, created_at DESC, id DESC`. A tokenless accepted query returns an empty collection. Search returns one bounded page and does not expose internal relevance scores.
- List sorts by `created_at DESC, id DESC`. Its opaque, versioned HMAC-signed cursor contains the exact position, scope binding and enough information to reject reuse under another list scope. The cursor encodes the minimal position and a keyed scope digest. Treat it as opaque and keep it out of logs. Tie the cursor to path and scope, excluding limit so the page size can change. Use a stable key across restarts. A key rotation can invalidate earlier cursors. Document that writes between pages can change what a traversal sees.

## Add replay

The key is a case-sensitive opaque string, limited to 128 characters from `[A-Za-z0-9._~-]`. Generate it with a cryptographically strong source if the caller omitted the SDK option. Scope uniqueness to workspace and user. Request identity is the validated values of user ID, text and metadata with defaults applied. Canonical serialization sorts object keys by UTF-16 code units, preserves array order and uses ECMAScript JSON primitive encoding. The fingerprint is SHA-256 over the prefix `lucid-memory:add:v1`, one NUL byte and the UTF-8 canonical JSON bytes. Stable fixtures verify the format. Treat fingerprints as sensitive internal records. Keep numeric representations within the serializer's portable domain. Tests compare omission with explicit empty metadata, reordered keys and changed nested arrays.

- Same key and canonical input return the original `201` and `{id,created_at}`, including after the memory was updated or deleted.
- Same key and changed canonical input return `409 idempotency_conflict`.
- Concurrent matching submissions write one memory.
- A timed-out caller may replay the original request using the same key. SDK defaults send one request. A new SDK invocation without a caller key is a new submission.
- A scoped delete returns `204` and clears active content. Repeating delete on its existing scoped tombstone returns `204`. Get and patch on a tombstone return `404`. A replay of the original add receipt leaves the tombstone intact.

## Errors and request correlation

```json
{"error":{"code":"validation_error","message":"Check the request fields.","request_id":"a-generated-request-id"}}
```

Return `X-Request-Id` on each response. Use a service-generated value and preserve it in the error envelope. Keep error messages bounded and safe. Both SDKs expose the code, status and request identifier and preserve well-formed unfamiliar codes as strings. Retry classification is SDK behavior.

| HTTP status | Stable code | Meaning |
| --- | --- | --- |
| `400` | `validation_error`, `invalid_cursor` | Malformed JSON, malformed inputs or invalid pagination state |
| `401` | `unauthenticated` | Missing or invalid Memory bearer |
| `404` | `not_found` | Unknown route or inaccessible record |
| `409` | `idempotency_conflict` | Previously accepted key with changed input |
| `413` | `payload_too_large` | Request body passed its size ceiling |
| `415` | `unsupported_media_type` | JSON media type required |
| `500` | `internal_error` | Unexpected service failure with safe response |
| `503` | `unavailable` | Dependency or readiness failure |

Add versioned contract and parity cases when new statuses are introduced. Enforce deadlines and cancellation at transport boundaries. Any optional GET retry stays inside the original deadline. Update, deletion and default add use one attempt. See the [TypeScript SDK](sdk-typescript.md) and [Python SDK](sdk-python.md) for caller behavior.
