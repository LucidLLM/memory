# LucidLLM Memory v1 HTTP API

The Phase 1A service implements this v1 HTTP surface. The [runtime contracts and generated schemas](contracts.md) define executable shapes and document the additional limits enforced by the service.

## Authentication and scopes

`GET /health` and `GET /ready` take no query parameters and expose only a minimal `{"status":"ok"}` response when healthy or ready. A not-ready result uses `503` and the standard error envelope. Network policy should expose readiness only where operators and load balancers need it. All memory routes require `Authorization: Bearer <key>`. The server maps the credential to its trusted workspace. The bootstrap credential represents a trusted application able to act for users in that workspace. `user_id` is explicit for every memory operation in the indicated location. Any accepted cursor is scoped to that workspace and user. By-ID access to a nonexistent or out-of-scope record has the same response.

Use JSON for JSON requests, reject unknown request fields and validate responses in both SDKs. JSON object output metadata is present even when empty. An ID is a server-assigned UUID. Timestamps use UTC RFC 3339 with three fractional digits and a `Z` suffix. The database stores ordering timestamps at millisecond precision so a cursor can carry the exact value. UUID order breaks ties.

## Routes

| Method and path | Query or request body | Success |
| --- | --- | --- |
| `GET /health` | None | `200`, liveness status |
| `GET /ready` | None | `200`, readiness status |
| `POST /v1/memories` | Body `{user_id,text,metadata?,source_ref?}`, header `Idempotency-Key` required | `201`, `{id,created_at}` receipt |
| `GET /v1/memories` | Query `user_id`, optional `limit` and `cursor` | `200`, `{items,next_cursor}`. Cursor is a string or `null`. |
| `POST /v1/memories/search` | Body `{user_id,query,limit?,source_ref?,created_from?,metadata_equals?,explain?}` | `200`, `{items}` with `explanation` when requested |
| `GET /v1/memories/{id}` | Query `user_id` | `200`, Memory record |
| `GET /v1/memories/{id}/previous` | Query `user_id` | `200`, `{current_revision,previous}` for a scoped live record |
| `PATCH /v1/memories/{id}` | Query `user_id`, body `{text?,metadata?,if_revision?,retain_previous?}` with text or metadata | `200`, updated Memory record |
| `DELETE /v1/memories/{id}` | Query `user_id` | `204`, empty response |

Readiness and memory operations require writable PostgreSQL sessions with the expected schema and grants. A running process can still answer liveness while those routes return `503 unavailable`.

A Memory record has `id`, `user_id`, `text`, `metadata`, `created_at` and `updated_at`. It includes `source_ref` on scoped reads when the caller provided a reference at creation. Service revisions from E02 return an opaque UUID `revision` on every live record. Ordinary empty search results return `{"items":[]}`. Internal scope IDs, receipts, ranking implementation details and tombstone state stay inside the service.

## Validation and ordering

- Treat `user_id` as an opaque, case-sensitive caller identifier. Require a nonempty value that is within 256 UTF-8 bytes, excluding control characters and leading and trailing whitespace. Keep the exact accepted value.
- Treat memory text as UTF-8 data. Require at least one non-whitespace character and allow up to 32 KiB on create or update. Preserve accepted text, including whitespace. Reject characters the storage driver cannot represent, including U+0000 and unpaired surrogates. These constraints apply to string fields before persistence.
- Metadata is a JSON object with string keys and JSON values. Default to `{}` when omitted on create. Bound canonical metadata to 16 KiB and depth 16. Keep reserved plumbing outside caller metadata. Reject unsafe ambiguity such as non-finite numbers and an integer outside the interoperable IEEE 754 safe range. Do not merge caller objects into trusted configuration.
- PATCH preserves omitted fields and replaces supplied fields, with full replacement of metadata. Reject `null` and an empty patch. Apply the change atomically to the scoped row. Concurrent valid writes have last committed update semantics. Supply `if_revision` to guard the edit against later changes. Use `retain_previous: true` on a guarded edit to retain the previous version.
- The body size ceiling is 64 KiB for UTF-8 JSON. Return a stable error if it is exceeded. Use a default list and search limit of 20 and allow integers from 1 to 100. Reject duplicate query parameters or values that fail parsing.
- Require a nonblank query of up to 1,024 UTF-8 bytes. Phase 1 uses PostgreSQL `plainto_tsquery` with `simple` tokenization on memory text and orders by `ts_rank_cd DESC, created_at DESC, id DESC`. A tokenless accepted query returns an empty collection. Search returns one bounded page and does not expose internal relevance scores.
- List sorts by `created_at DESC, id DESC`. Its opaque, versioned HMAC-signed cursor contains the exact position, scope binding and enough information to reject reuse under another list scope. The cursor encodes the minimal position and a keyed scope digest. Treat it as opaque and keep it out of logs. Cursor strings must contain 1 to 1,024 Unicode code points and exclude U+0000 and unpaired surrogates. Tie the cursor to path and scope, excluding limit so the page size can change. Keep the cursor-signing secret stable across restarts. Rotating only the API bearer for the same workspace preserves a cursor in its original user scope. Rotating the cursor-signing secret invalidates earlier continuations. Writes between pages can change what a traversal sees.

## Source reference

An explicit add may include one case-sensitive `source_ref` of 1 to 128 ASCII letters, digits, periods, underscores, tildes or hyphens, for example `Notebook.Page-12`. Omit it when the application has no reference. Empty values, `null`, whitespace and other characters fail validation. The reference is an application-supplied identifier. The service stores it with the scoped memory and returns it through get, list, search results and successful patches. It applies the same workspace and user predicates as it does for text and metadata.

The reference records what the caller supplied at creation and can stay with edited text. The application owns the reference namespace, any source content or access policy and any lookup it chooses to perform. The service treats the value as opaque text. It performs no lookup. Only memory text contributes lexical matches and relevance. PATCH rejects `source_ref`. Delete clears the stored reference along with memory content. Pre-E01 records and adds without a reference keep their existing wire shape and omit it.

Use `source_ref` in a search body to keep only live records with the exact, case-sensitive reference and matching text in the authorized scope. The filter is applied before ranking and the limit. The text query remains required. Omit the filter for ordinary keyword search, including records with no reference. Empty and null values return `400 validation_error`. Search returns one bounded page. List still uses its existing separate cursor and has no source filter.

Filtered calls require E04 or later. Earlier services reject the added field with `400 validation_error`. The SDKs surface the error and send one request.

## Creation-time cutoff

Use the optional `created_from` search body field to keep live lexical matches whose stored `created_at` is at or after the cutoff. Supply a UTC RFC 3339 string with exactly three fractional digits, such as `2026-04-01T12:00:00.001Z`. Years 0001 through 9999 are supported. Invalid dates, leap seconds, offsets, missing or extra precision and `null` return `400 validation_error`.

The cutoff combines with the authorized workspace, user, live text and optional exact source before ranking and limiting. An edit leaves a record's original creation time intact. Omit the cutoff for ordinary search. List retains its separate cursor contract. Services before E09 return a validation error for the new field.

## Exact metadata string filter

Set `metadata_equals` to `{"key":"Ticket.Label","value":"ready"}` in the search body. The closed object takes one nonempty key of up to 128 UTF-8 bytes and a string value of up to 256 UTF-8 bytes. An empty value matches a stored empty string. A dot is a literal character in a top-level key. Both strings preserve case, whitespace and Unicode representation. NUL and unpaired surrogates return `400 validation_error`, as do missing or extra fields and nonstring values.

A record is eligible when the literal property exists and its live JSON value is the exact string. A number, boolean, null, array or object cannot satisfy it. The condition combines with the authorized scope, live lexical query, exact source and creation cutoff before rank and limit. Retained previous metadata does not participate. Omit the object for searches across all metadata. Earlier services return a validation error for the new field. List retains its existing cursor contract.

## Search explanations

Set `explain: true` in a search body to get one `explanation` object alongside the same ordered `items`. The descriptor covers live lexical matching and exact source filtering. The creation cutoff and metadata filter are carried in the caller's submitted criteria.

```json
{"mode":"lexical","matched_on":"live_text","source_filter_applied":true}
```

Every returned item satisfied the lexical match on current text in the authorized scope. A true `source_filter_applied` means the request also applied its exact source filter. The explanation describes the criteria used even when `items` is empty. It contains no query terms, source values, excerpts, scores or reasons for relative rank. An omitted or false `explain` returns the ordinary `{items}` shape. Invalid flag types return `400 validation_error`.

Explained calls require E06 or later. Earlier services reject the unknown request field. The SDKs omit the flag for ordinary and explicit-false calls and surface errors on requests with it enabled.

## Conditional edits

Use the `revision` from the live record you are editing as `if_revision` in PATCH. Include at least one of `text` and `metadata`. An invalid token or a token without an edit returns `400 validation_error`. A successful PATCH rotates the revision even when the supplied values match the previous ones. The existing unconditional PATCH stays available by omitting `if_revision`.

A scoped live record with a different revision returns `409 revision_conflict` without writing data. Get the record again and let the user review the latest values before submitting another edit. The error does not return either revision or record content. Missing, deleted and out-of-scope records share the existing `404 not_found` behavior. Add receipts stay unchanged. Treat the revision token as an opaque precondition for the inspected record. The bearer credential and user scope continue to govern authorization.

New SDKs accept older record responses with no revision. Older services reject a PATCH body containing the newer precondition. The dashboard requires a returned revision before saving an edit.

## One previous version

PATCH can retain one immediate predecessor with `retain_previous: true`. Supply `if_revision` and at least one of `text` and `metadata`. A successful opted-in edit replaces any older predecessor with the prior live text, metadata, revision and last-update time. An accepted edit with the flag absent or false clears the predecessor. A rejected edit leaves both the live record and the predecessor intact.

If PostgreSQL reaches its lock timeout during a guarded edit, the service returns `503 unavailable` and leaves the edit unapplied. After the lock clears, retry with the original `if_revision`. If another caller edited the record, the precondition still returns `409 revision_conflict`.

Request `GET /v1/memories/{id}/previous?user_id=...` explicitly. The response includes the same scoped live row's `current_revision` and either `previous: null` or a previous object with `revision`, `text`, `metadata` and `updated_at`. Missing, deleted and out-of-scope records return the existing 404 response. Ordinary record reads, lists, search and creation receipts contain only their existing fields. Search indexes live text.

The retained snapshot stays readable to the same authorized scope until the next accepted edit or deletion. An older service rejects a PATCH containing the new flag and does not serve the history route. This contract covers read-only inspection.

## Add replay

The key is a case-sensitive opaque string, limited to 128 characters from `[A-Za-z0-9._~-]`. Generate it with a cryptographically strong source if the caller omitted the SDK option. Scope uniqueness to workspace and user. Request identity is the validated user ID, text, metadata with defaults applied and the source reference when supplied. Canonical serialization sorts object keys by UTF-16 code units, preserves array order and uses ECMAScript JSON primitive encoding. The fingerprint is SHA-256 over a domain prefix, one NUL byte and the UTF-8 canonical JSON bytes. Requests without a source reference retain `lucid-memory:add:v1` and its original bytes. Requests with a reference include `source_ref` in the canonical object and use `lucid-memory:add:v2`. Adding, removing or changing the source reference under the original key yields a conflict. Stable fixtures verify the format. Treat fingerprints as sensitive internal records. Keep numeric representations within the serializer's portable domain. Tests compare omission with explicit empty metadata, reordered keys and changed nested arrays.

- Same key and canonical input return the original `201` and `{id,created_at}`, including after the memory was updated or deleted.
- Same key and changed canonical input return `409 idempotency_conflict`.
- Concurrent matching submissions write one memory.
- A timed-out caller may replay the original request using the same key. SDK defaults send one request. A new SDK invocation without a caller key is a new submission.
- A scoped delete returns `204` and clears active content, the source reference and any retained predecessor. Repeating delete on its existing scoped tombstone returns `204`. Get and patch on a tombstone return `404`. A replay of the original add receipt leaves the tombstone intact.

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
| `409` | `revision_conflict` | A scoped live record changed since the supplied edit revision |
| `413` | `payload_too_large` | Request body passed its size ceiling |
| `415` | `unsupported_media_type` | JSON media type required |
| `500` | `internal_error` | Unexpected service failure with safe response |
| `503` | `unavailable` | Dependency or readiness failure |

Add versioned contract and parity cases when new statuses are introduced. Enforce deadlines and cancellation at transport boundaries. Any optional GET retry stays inside the original deadline. Update, deletion and default add use one attempt. See the [TypeScript SDK](sdk-typescript.md) and [Python SDK](sdk-python.md) for caller behavior.
