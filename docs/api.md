# LucidLLM Memory v1 HTTP API

The Phase 1A service implements this v1 HTTP surface. The [runtime contracts and generated schemas](contracts.md) define executable shapes and document the additional limits enforced by the service.

## Authentication and scopes

`GET /health` and `GET /ready` take no query parameters and expose only a minimal `{"status":"ok"}` response when healthy or ready. A not-ready result uses `503` and the standard error envelope. Network policy should expose readiness only where operators and load balancers need it. All memory routes require `Authorization: Bearer <key>`. The server maps the credential to its trusted workspace. The bootstrap credential represents a trusted application able to act for users in that workspace. `user_id` is explicit for every memory operation in the indicated location. Any accepted cursor is scoped to that workspace and user. By-ID access to a nonexistent or out-of-scope record has the same response.

Use JSON for JSON requests, reject unknown request fields and validate responses in both SDKs. JSON object output metadata is present even when empty. An ID is a server-assigned UUID. Timestamps use UTC RFC 3339 with three fractional digits and a `Z` suffix. The database stores ordering timestamps at millisecond precision so a cursor can carry the exact value. UUID order breaks ties.

### Credential roles

File-mode credentials can select a role with the [standalone configuration](operations.md#rotate-bearers-with-a-credential-file). The `read`, `write` and `admin` memory roles are cumulative. The single-bearer bootstrap and file entries without a role have `admin` access within their own workspace. The separate `auditor` role grants subject-specific access to audit evidence.

| Role | Operations granted |
| --- | --- |
| `read` | Get, list, search, previous version, history, semantic index coverage, consolidation discovery and preview, retention preview, evidence lookup and withdrawal preview, and profile refresh |
| `write` | All reads plus create, patch, delete and semantic indexing |
| `admin` | All writes plus consolidation decisions, retention apply, evidence withdrawal apply, history hold changes, expired history pruning and reviewed memory erasure |
| `auditor` | Read an audit event header or a bounded mutation range for the credential's configured workspace and user |
| `assistant_writer` | [Resolve a preference key](#resolve-an-assistant-key) and [apply a reviewed change](#apply-a-reviewed-preference) for the configured workspace, user and namespace in the development version. |

For an authenticated request, malformed percent-encoding in a path parameter returns `400 validation_error` during routing. After routing, a bearer without the required role receives `403 forbidden` before the service validates operation inputs, looks up resources or replays receipts. The same role and scope checks apply to a new mutation and a replay. Rotation preserves an existing receipt for a replacement credential with the required access in the original workspace and user scope.

## Routes

| Method and path | Query or request body | Success |
| --- | --- | --- |
| `GET /health` | None | `200`, liveness status |
| `GET /ready` | None | `200`, readiness status |
| `POST /v1/assistant/resolve` | Body `{user_id,namespace,key}` | `200`, key state and, only if live, record ID and revision |
| `POST /v1/assistant/apply` | [Reviewed preference](#apply-a-reviewed-preference), header `Idempotency-Key` required | `200`, `{outcome,id,revision,sequence}` receipt |
| `GET /v1/audit/events` | Required query `user_id`, `start_sequence` and `end_sequence` | `200`, complete scoped array of audit events |
| `GET /v1/audit/events/{sequence}` | Required query `user_id` | `200`, scoped audit event header |
| `POST /v1/memories` | Body `{user_id,text,metadata?,source_ref?,evidence_refs?}`, header `Idempotency-Key` required | `201`, `{id,created_at}` receipt |
| `GET /v1/memories` | Query `user_id`, optional `limit` and `cursor` | `200`, `{items,next_cursor}`. Cursor is a string or `null`. |
| `POST /v1/memories/search` | Body `{user_id,query,limit?,source_ref?,created_from?,metadata_equals?,explain?,mode?}` | `200`, `{items}` with `explanation` when requested |
| `POST /v1/memories/{id}/semantic-index` | Body `{user_id,if_revision}` | `200`, `{id,revision}` indexing receipt |
| `GET /v1/memories/semantic-index/coverage` | Query `user_id` | `200`, `{scanned_count,indexed_count,truncated}` |
| `POST /v1/memories/semantic-index/coverage` | `user_id` and optional `source_ref`, `created_from`, `metadata_equals` | `200`, `{scanned_count,matching_count,indexed_count,truncated}` |
| `GET /v1/memories/consolidation/candidates` | Query `user_id` | `200`, `{groups,scanned_count,truncated}` |
| `POST /v1/memories/consolidation/preview` | Body `{user_id,keep_id,remove_id}` | `200`, reviewed records and proposed replacement |
| `POST /v1/memories/consolidation/decision` | Body `{user_id,keep_id,remove_id,keep_revision,remove_revision,decision}` | `200`, content-free decision receipt |
| `POST /v1/memories/retention/preview` | Body `{user_id,created_through,limit?,source_ref?,metadata_equals?,cursor?}` | `200`, `{items,has_more,next_cursor?}` with current candidate revisions |
| `POST /v1/memories/history/prune` | Header `Idempotency-Key`, body `{user_id}` | `200`, `{pruned_count}` for the original operation |
| `POST /v1/memories/history/hold` | Header `Idempotency-Key`, body `{user_id,held}` | `200`, `{held}` for the original operation |
| `POST /v1/memories/retention/apply` | Body `{user_id,created_through,items,source_ref?,metadata_equals?}` | `200`, `{deleted_ids}` for the reviewed batch |
| `POST /v1/memories/evidence/lookup` | Body `{user_id,evidence_ref,limit?,cursor?}` | `200`, `{items,next_cursor}` with current revisions and evidence membership |
| `POST /v1/memories/evidence/withdrawal/preview` | Body `{user_id,evidence_ref}` | `200`, `{items,review_token}` with the proposed effects and reviewed revisions |
| `POST /v1/memories/evidence/withdrawal/apply` | Body `{user_id,evidence_ref,items,review_token}` with the complete reviewed `{id,revision}` set | `200`, `{deleted_ids,kept_ids}` |
| `POST /v1/memories/profile/refresh` | Body `{user_id,keys}` | `200`, `{attributes}` with typed values and current revision evidence |
| `GET /v1/memories/{id}` | Query `user_id`, optional `as_of` on enabled services | `200`, Memory record |
| `GET /v1/memories/{id}/previous` | Query `user_id` | `200`, `{current_revision,previous}` for a scoped live record |
| `GET /v1/memories/{id}/history` | Query `user_id` | `200`, `{current_revision,items}` with up to five retained predecessors |
| `PATCH /v1/memories/{id}` | Query `user_id`, body `{text?,metadata?,if_revision?,retain_previous?,retain_history?,change_reason?,evidence_refs?}` with text, metadata or evidence | `200`, updated Memory record |
| `POST /v1/memories/{id}/erase` | Header `Idempotency-Key`, body `{user_id,if_revision}` | `204`, empty response |
| `DELETE /v1/memories/{id}` | Query `user_id` | `204`, empty response |

From schema revision 16, the first successful direct DELETE of a live record commits a [content-free audit event](operations.md#mutation-audit-coverage) together with the tombstone. If the ledger write fails, the record, retained history and semantic projection remain intact. An authorized repeat against a tombstone returns `204` without appending an event.

Readiness and memory operations require writable PostgreSQL sessions with the expected schema and grants. A running process can still answer liveness while those routes return `503 unavailable`.

A Memory record has `id`, `user_id`, `text`, `metadata`, `created_at` and `updated_at`. It includes `source_ref` on scoped reads when supplied at creation or inherited through an approved consolidation. Service revisions from E02 return an opaque UUID `revision` on every live record. Ordinary empty search results return `{"items":[]}`. Internal scope IDs, receipts, ranking implementation details and tombstone state stay inside the service.

## Resolve an assistant key

The development service on schema 27 accepts `POST /v1/assistant/resolve` with a dedicated [file credential](operations.md#rotate-bearers-with-a-credential-file). Send exactly these JSON fields and no query parameters.

```json
{"user_id":"demo","namespace":"preferences","key":"32a83e50-9636-4331-807e-34ab7abe2e42"}
```

Only the `assistant_writer` role can resolve a key. The bearer supplies the workspace. Both the explicit user and namespace must match its bindings exactly or the service returns `403 forbidden` before lookup. Use 1 to 64 lowercase ASCII letters, digits, underscores or hyphens for the namespace and a lowercase UUIDv4 for the key. Invalid fields return `400 validation_error`.

The service reads the binding and record together. A successful response contains exactly one of these shapes.

| HTTP 200 body | Meaning |
| --- | --- |
| `{"state":"absent"}` | This scope has no binding for the key. Matching memory metadata does not establish one. |
| `{"state":"live","id":"b7ad5ca7-3881-49a0-be1d-b1f7dd8257ae","revision":"dd375c47-7965-4946-89c3-b1d530f168ff"}` | The binding identifies a live record at the returned revision. A subsequent edit or deletion can invalidate this snapshot. |
| `{"state":"retired"}` | The bound record was deleted. The key remains allocated. |

Resolution returns no memory content and creates no binding, receipt or audit event. Existing deployments start with empty bindings after migration. An older service can return `404 not_found` for the route. Treat any failure as an unknown state. Never infer absence or fall back to a memory mutation.

## Apply a reviewed preference

In the development service on schema 27, a trusted host can send `POST /v1/assistant/apply` after [explicit review](decisions/0003-reviewed-assistant-writes.md#who-can-approve-a-change). Use the same `assistant_writer` scope as [resolution](#resolve-an-assistant-key), no query parameters and one fresh `Idempotency-Key` with the [add key syntax](#add-replay). The host must authorize the session and supply the exact reviewed JSON. The service authenticates the host. It cannot verify human approval from the required [actor assertion](#preview-and-apply-an-evidence-withdrawal).

```json
{"user_id":"demo","namespace":"preferences","key":"32a83e50-9636-4331-807e-34ab7abe2e42","actor":"reviewer:17","expires_at":"2026-12-16T12:05:00.000Z","action":"put","expected":"absent","text":"Use compact tables."}
```

Replace the example `expires_at` with the review deadline in UTC with milliseconds. The database checks that more than zero and at most five minutes remain after locking and checks again before completing a new change.

| Action | Guard and effect |
| --- | --- |
| `put` with `text` | `"expected":"absent"` creates a record with empty metadata under an unallocated key. |
| `put` with `text` | `"expected":{"id":"…","revision":"…"}` corrects that live revision, preserves metadata, retains history under the current policy and clears the embedding. |
| `delete` without `text` | The same live ID and revision guard removes content and retained history and permanently retires the key. A history hold blocks deletion. |

A successful change commits one [attributed event](operations.md#mutation-audit-coverage) and a receipt together. HTTP 200 returns only `{outcome,id,revision,sequence}`. The outcome is `created`, `corrected` or `deleted`. The revision is the resulting revision for a put or the removed revision for a delete. The sequence is the scoped event number as a decimal string. See the [correction and receipt example](decisions/0003-reviewed-assistant-writes.md#http-v1-resolution-and-apply).

After a timeout, lost response or 5xx, the outcome is unknown. Retry only the saved request and key with current authority in the same session. A committed receipt replays after expiry, deletion or bearer rotation for the same principal and scope. Request keys span actions and namespaces within a workspace and user, separately from ordinary add receipts. Changing the principal or namespace returns `403 forbidden`. Changing other input under the same key returns `409 idempotency_conflict`. Equivalent UUID case in the guard is accepted.

A missing, retired or mismatched target ID returns `404 not_found`, and an outdated revision returns `409 revision_conflict`. See the other [conflict codes](#errors-and-request-correlation). Older services may return 404 for the route itself. Never fall back to ordinary create, PATCH or DELETE. See the [Node](sdk-typescript.md#apply-a-reviewed-preference) and [Python](sdk-python.md#apply-a-reviewed-preference) SDK methods. The dashboard assistant remains read-only.

### Review a sourced preference

A `409 source_review_required` stops the correction. The `assistant_writer` credential cannot read or patch the memory. Use a separately authorized `GET /v1/memories/{id}?user_id=…` in the same workspace and user scope. Check the ID and revision against the reviewed target. If either changed, start a new review. Verify any [source reference](#source-reference) and [evidence IDs](#revision-evidence) with the systems that issued them. If you cannot verify them, stop and consult the operator.

Only a separately approved edit with memory write access may proceed. For a [guarded PATCH](#conditional-edits), set `if_revision` to the revision you inspected. To keep the supporting IDs, include the complete reviewed `evidence_refs` array with the new text. Omitting the array or sending `[]` clears evidence on the new revision. PATCH preserves `source_ref` and rejects it as input. Never send this edit automatically after a failed assistant request.

## Read one memory at a point in time

On schema 21 or later with [point-in-time reads enabled](operations.md#enable-point-in-time-reads), send `as_of` alongside `user_id` to `GET /v1/memories/{id}`. The instant must use UTC with exactly three fractional digits, for example `2026-01-02T03:04:05.678Z`. The bearer supplies the workspace and requires the existing read permission. The result uses the ordinary Memory shape with the selected revision's text, metadata, source, evidence and update time. Leave out `as_of` for the ordinary live read.

Tracked history starts with a create, edit or consolidation performed while the feature is enabled. Earlier data still follows the ordinary history contract. The database assigns an effective write time while applying each committed state change. Boundaries for a record never move backwards. Each retained revision covers its start instant up to, but excluding, the next boundary. A later state wins when writes share a millisecond. Until a write commits, a concurrent reader can still see the previous revision even if the effective write time has passed. A failed or rolled-back write establishes no boundary.

A retained snapshot needs both a tracked start and an edit that records its end while retaining it. By default the retention flags and five-predecessor storage bound apply. With an [operator history window](operations.md#configure-a-history-read-window), expired snapshots are unavailable even for an `as_of` before the expiry. Disabled writes, pruned snapshots and requests before the first tracked write can leave uncovered intervals. A successful evidence withdrawal starts fresh coverage for every touched survivor. Deletion and [reviewed erasure](#erase-a-reviewed-memory) clear historical text. A new read of a touched survivor can start at the withdrawal's effective instant while tracking is enabled.

Invalid timestamps or supplied `as_of` on a disabled service return `400 validation_error`. Future or uncovered times, instants before the new withdrawal boundary of a touched record, deleted or erased records and unknown or out-of-scope IDs return `404 not_found`. List, search, previous and history routes keep their existing query parameters. The bundled demo accepts live reads only.

## Read one audit event header

Use `GET /v1/audit/events/{sequence}?user_id=...` with an `auditor` bearer. `sequence` is a positive canonical decimal string from `1` through `9223372036854775807` without leading zeros. The explicit `user_id` must exactly match the configured subject, including case and Unicode spelling. The bearer determines the workspace. A role or valid subject mismatch returns `403 forbidden` before readiness or database access. Invalid input returns `400 validation_error`. A valid sequence missing in the authorized scope returns `404 not_found`.

The response contains `workspace_id`, `user_id`, `sequence`, `format_version`, `operation`, `occurred_at`, `principal_id`, `previous_hash`, and `event_hash`. The principal is the stable authenticated identity that authorized the original mutation. The header omits memory and query text, metadata, evidence references, actor assertions, approval digests, and revision effects. A header reports the service's ledger view. Use an [independently held checkpoint and full event records](operations.md#verify-a-withdrawal-against-an-independently-held-checkpoint) to verify integrity and anchoring.

## Read a bounded audit event range

Use `GET /v1/audit/events?user_id=...&start_sequence=0&end_sequence=3` with the subject-bound `auditor` bearer. The bearer supplies the workspace and the explicit `user_id` must equal its configured subject. The start is exclusive and can be `0` at genesis. The end is inclusive. Both sequences are canonical decimal strings without leading zeros, up to `9223372036854775807`. The end must be 1 to 1,000 sequence positions after the start.

The response is a raw JSON array in ascending numeric sequence order from one database snapshot. The service returns the complete requested range or `404 not_found` if any sequence is absent from the authorized scope. It sends no partial rows on failure. Missing or invalid credentials return `401 unauthenticated`, an incorrect role or valid subject mismatch returns `403 forbidden`, and invalid range fields, duplicate fields or other query parameters return `400 validation_error`. Database unavailability returns `503 unavailable`. An invalid stored event returns a generic `500 internal_error`.

Each event has exactly the nine [header fields](#read-one-audit-event-header) plus `approval_digest` and `effects`. For format 1, a withdrawal includes its approval digest and up to 100 tuples ordered by memory ID. Each tuple has the memory ID, reviewed revision, resulting revision or null, and two retained revision counts for removed and updated. For format 2, the approval digest is null and the tuple contents depend on the operation.

| Operation | Effects |
| --- | --- |
| `memory.created` | One pair containing the memory ID and initial revision, equal to the ID. |
| `memory.patched` | One tuple containing the memory ID, prior revision and resulting revision. |
| `memory.deleted`, `memory.erased`, `memory.indexed` | One pair containing the memory ID and affected revision. |
| `consolidation.applied`, `consolidation.rejected` | Two tuples, kept record first, each with its ID, reviewed revision and resulting revision or null. |
| `retention.applied`, `history.pruned` | One to 100 pairs containing the memory ID and removed revision, ordered by ID for retention and by ID then revision for pruning. |
| `history.hold_set`, `history.hold_released` | An empty array. |

Memory and query text, evidence references, metadata, and actor assertions are excluded. Use the raw response with [independently held boundary checkpoints](operations.md#share-an-anchored-mutation-range-with-an-auditor) to verify chaining and anchor coverage offline. An HTTP success supplies the service's event records. Verification against the archive establishes what those records prove. The range is additive in HTTP v1 and uses the existing ledger, including stored format-1 withdrawals. Deploy the new service before calling this operation. The event header endpoint retains its existing behavior.

## Validation and ordering

- Treat `user_id` as an opaque, case-sensitive caller identifier. Require a nonempty value that is within 256 UTF-8 bytes, excluding control characters and leading and trailing whitespace. Keep the exact accepted value.
- Treat memory text as UTF-8 data. Require at least one non-whitespace character and allow up to 32 KiB on create or update. Preserve accepted text, including whitespace. Reject characters the storage driver cannot represent, including U+0000 and unpaired surrogates. These constraints apply to string fields before persistence.
- Metadata is a JSON object with string keys and JSON values. Default to `{}` when omitted on create. Bound canonical metadata to 16 KiB and depth 16. Keep reserved plumbing outside caller metadata. Reject unsafe ambiguity such as non-finite numbers and an integer outside the interoperable IEEE 754 safe range. Do not merge caller objects into trusted configuration.
- PATCH preserves omitted text and metadata and replaces supplied values in full. Every edit assigns evidence to its new revision using the [evidence reference rules](#revision-evidence). Reject `null` and an empty patch. Apply the change atomically to the scoped row. Concurrent valid writes have last committed update semantics. Supply `if_revision` to guard the edit against later changes. Use `retain_previous: true` on a guarded edit to retain the previous version.
- The body size ceiling is 64 KiB for UTF-8 JSON. Return a stable error if it is exceeded. Use a default list and search limit of 20 and allow integers from 1 to 100. Reject duplicate query parameters or values that fail parsing.
- Require a nonblank query of up to 1,024 UTF-8 bytes. Lexical search uses PostgreSQL `plainto_tsquery` with `simple` tokenization on memory text and orders by `ts_rank_cd DESC, created_at DESC, id DESC`. A tokenless accepted query returns an empty collection. Search returns one bounded page and does not expose internal relevance scores.
- List sorts by `created_at DESC, id DESC`. Its opaque, versioned HMAC-signed cursor contains the exact position, scope binding and enough information to reject reuse under another list scope. The cursor encodes the minimal position and a keyed scope digest. Treat it as opaque and keep it out of logs. Cursor strings must contain 1 to 1,024 Unicode code points and exclude U+0000 and unpaired surrogates. Tie the cursor to path and scope, excluding limit so the page size can change. Keep the cursor-signing secret stable across restarts. Rotating only the API bearer for the same workspace preserves a cursor in its original user scope. Rotating the cursor-signing secret invalidates earlier continuations. Writes between pages can change what a traversal sees.

## Source reference

An explicit add may include one case-sensitive `source_ref` of 1 to 128 ASCII letters, digits, periods, underscores, tildes or hyphens, for example `Notebook.Page-12`. Omit it when the application has no reference. Empty values, `null`, whitespace and other characters fail validation. The reference is an application-supplied identifier. The service stores it with the scoped memory and returns it through get, list, search results and successful patches. It applies the same workspace and user predicates as it does for text and metadata.

The reference can stay with edited text. Approved consolidation can transfer a single legacy source from a duplicate to a survivor that has none. The application owns the reference namespace, any source content or access policy and any lookup it chooses to perform. The service treats the value as opaque text. It performs no lookup. Only memory text contributes lexical matches and relevance. PATCH rejects `source_ref`. Delete clears the stored reference along with memory content. Pre-E01 records and adds without a reference keep their existing wire shape and omit it.

Use `source_ref` in a search body to keep only live records with the exact, case-sensitive reference in the authorized scope. The filter is applied before ranking and the limit. The text query remains required. Omit the filter to search across all sources, including records with no reference. Empty and null values return `400 validation_error`. Search returns one bounded page. List still uses its existing separate cursor and has no source filter.

Filtered calls require E04 or later. Earlier services reject the added field with `400 validation_error`. The SDKs surface the error and send one request.

## Revision evidence

Use optional `evidence_refs` on create to associate one to eight application-owned IDs with the initial revision. Each ID contains 1–128 characters from `[A-Za-z0-9._~-]`. The array preserves input order and comparison is case-sensitive. Duplicate IDs, empty create arrays and `null` return `400 validation_error`. The caller supplies and resolves these references under its own access policy. They represent evidence the caller associated with the revision. The service stores the IDs without opening the source.

Get, list and search include `evidence_refs` on live results that have evidence. Evidence IDs have no effect on lexical matches, ranking or the exact `source_ref` filter. Each edit creates a new revision. Send the complete evidence array with the current `if_revision` to attach it to that new revision. An omitted array or `[]` gives the new revision no evidence. A guarded patch can supply only the evidence array to attach, replace or clear it without rewriting text or metadata.

With `retain_previous: true`, `retain_history: true` or the operator history window enabled, references on the replaced revision follow the snapshot's availability. Under the default history policy, a guarded `{"evidence_refs":[],"if_revision":"…"}` with both retention flags omitted clears evidence from both live and retained revisions. With a history window enabled, use reviewed evidence withdrawal to clear a specific reference across revisions. Delete clears current and retained evidence atomically. Each projection uses the record's workspace and user scope. Use opaque IDs and apply the referenced system's own lookup and deletion rules there.

Responses omit `evidence_refs` when a revision has no evidence, including those migrated from schema 6. A client can omit the field when calling an older service. Starting with schema 7, create, patch, previous and history support the field.

### Find records that reference a revoked evidence ID

Call `POST /v1/memories/evidence/lookup` with the explicit `user_id` and one exact, case-sensitive `evidence_ref`. The bearer supplies workspace authority. Each match includes only `id`, `current_revision`, `live` and `retained`. The two flags indicate where the reference appears and can both be true. Retained matches include all stored snapshots, including expired ones. Tombstones and references in the legacy `source_ref` field are excluded. This read uses schema 10 and requires no provider.

Omit `cursor` for the first page. `limit` sets the number of live records inspected per page, from 1 to 100 with a default of 20, and the service checks for one additional live row. Pages scan in descending creation-time and UUID order. Continue with every non-null `next_cursor`, including after an empty `items` page. A null response cursor ends the scan. Use the same workspace, user and exact evidence ID on each request. Page size may change. A malformed or mismatched signed token returns `400 invalid_cursor`. Invalid request fields, including a null request cursor, return `400 validation_error`. You can retry a read with its original cursor. Each request observes current committed data.

For services that predate lookup, traverse the scoped list and read history for each listed ID. Match the exact ID in live and retained evidence arrays. Compare the listed revision to history's `current_revision` and reread on a mismatch. Treat a scoped 404 as a missing record and keep interrupted scans partial. The exact legacy-source filter takes a lexical query and covers the legacy field separately.

Use [reviewed evidence withdrawal](#preview-and-apply-an-evidence-withdrawal) on schema 11 or later to preview and apply the change as one scoped operation. It covers references in expired snapshots that are still stored. To remediate manually, review the affected record and decide whether to correct its content, keep it with other evidence, or delete it. To preserve unaffected live evidence, send the full remaining evidence array with the reviewed live revision as the guard. Under the default history policy, omit both retention flags to clear all retained snapshots on that record, including unrelated snapshots. Deleting a record also clears its snapshots. A stale guard leaves all revisions intact. Fetch the current record and history before reviewing another edit. An ordinary PATCH invalidates the current semantic index entry.

Each lookup page reads a single database snapshot. A traversal can miss a record created ahead of its cursor or a reference attached to a record already inspected. An approved consolidation can move the only matching reference from an unscanned duplicate to a survivor already passed by the cursor. The duplicate becomes a tombstone, so the continuation can reach the end with zero matches even though the survivor carries the ID.

Before the final sweep, stop and drain application writes that could attach or transfer the revoked ID in this scope, including queued consolidation approvals and restores from retained versions. Start that sweep with no cursor. Follow every continuation, review any matches against the current content and history, and repeat from the first page after remediation to verify that the scoped lookup is empty. Keep the revoked ID excluded from subsequent writes. A scan establishes stored references within the inspected scope. Copies in memory text, metadata or external systems need separate review. [Runnable Node audit](../examples/plain/README.md#audit-a-revoked-evidence-id), [interleaved consolidation example](../examples/plain/README.md#recheck-revoked-evidence-after-consolidation).

### Preview and apply an evidence withdrawal

Send `POST /v1/memories/evidence/withdrawal/preview` with `{user_id,evidence_ref}`. The bearer selects the workspace, and the service uses the exact, case-sensitive evidence ID in that user's live and retained revisions. The response contains the complete matching set for the scope, up to 100 live records ordered by ID. Preview leaves records and evidence unchanged. If more than 100 records match, the service returns `409 evidence_withdrawal_scope_too_large` without a partial preview.

Each item includes `id`, the current `revision`, an `action` of `delete` or `keep`, `remaining_evidence_refs` for the live revision, and the counts `retained_removed` and `retained_updated`. With the operator history window or a history hold, the total can exceed five. The opaque `review_token` is 64 lowercase hexadecimal characters. It binds the workspace, user, exact evidence ID and reviewed set under the configured cursor-signing secret. Keep it with the preview in the review state. Read details in the same authorized scope if the operator needs to inspect the fact, and confirm the returned revision matches the preview.

- Delete a live record whose only evidence is the withdrawn ID. Deletion clears the record's text, metadata, history and semantic vector and keeps its normal tombstone.
- Keep a live record that has another evidence ID or matches only in retained history. Its new live revision preserves the fact, metadata, timestamps and any existing vector for the unchanged text. The vector's revision advances with the record.
- On kept records, drop a retained snapshot supported only by the withdrawn ID. If an affected snapshot has other evidence, keep the snapshot and remove the withdrawn ID from its evidence. Other snapshots remain available.

After review, send `POST /v1/memories/evidence/withdrawal/apply` with the preview's `review_token`, the same `user_id` and `evidence_ref` and the complete set of reviewed `{id,revision}` pairs in `items`. An empty preview can authorize withdrawal of an unused evidence ID. Order does not affect the approval. A scope above the limit returns `409 evidence_withdrawal_scope_too_large`. Within that limit, a mismatched token, a changed matching set, or a changed reviewed revision returns `409 evidence_withdrawal_conflict` without a mutation. For records that have participated in point-in-time history, the token also binds the affected retained revisions and their proposed actions. An approval becomes stale if those effects change, even when the live revision and displayed counts are the same. Preview again after a conflict or after rotating the cursor-signing secret for a pending approval.

On schema revision 12, an apply body may include `actor`, an opaque, case-sensitive identifier such as `operator:reviewer-17`. Use 1 to 128 ASCII letters, digits, or `._~:-`. Invalid values, including null, return `400 validation_error`. The trusted host chooses the authorized `user_id` and may assert the actor. The bearer supplies the authenticated principal and workspace. The caller cannot set either credential-derived identity in the body. The first committed receipt stores the principal and supplied actor alongside the withdrawal. Actor assertions and principal IDs stay out of HTTP receipts and operational logs. Omit `actor` for compatibility with schema-11 services.

On success, `deleted_ids` and `kept_ids` account for the approved records. The service commits the withdrawal and its receipt in the same transaction. If the response is lost, repeat the original review token, evidence ID and reviewed revisions in the original workspace and user to retrieve the same receipt. An authorized replay preserves the original principal and actor, even after the caller changes its assertion or the credentials or cursor-signing secret rotate. Earlier receipts preserve their original outcome with attribution unavailable. Preserve the original approval because a fresh preview after withdrawal has no affected items. A subsequent create or guarded edit that would attach the withdrawn ID returns `409 evidence_revoked` in that scope. The original create receipt can still replay.

Schema revision 13 adds a [withdrawal audit ledger](operations.md#withdrawal-audit-ledger). Each first successful approval, including an empty reviewed set, commits a content-free event in the same transaction. Replays return the original receipt and preserve the ledger. An audit write failure rolls back the withdrawal and returns a service error.

Verify using fresh reads after approval. Follow [evidence lookup](#find-records-that-reference-a-revoked-evidence-id) through every cursor and check that the evidence ID yields no matches. Run scoped [keyword or semantic recall](#optional-semantic-search) queries for the withdrawn and independently supported facts and refresh any affected [profile keys](#refresh-a-derived-profile). Replace cached results in the host application with the fresh response. [Runnable review and verification](../examples/plain/README.md#preview-and-verify-an-evidence-withdrawal).

Distinct evidence IDs are app-supplied support for that revision. The service does not inspect what those sources say. The operation matches `evidence_refs` only. It does not scan legacy `source_ref`, text, metadata, backups or external stores. Review separately if those can contain copies. Both withdrawal routes are available from schema revision 11.

## Creation-time cutoff

Use the optional `created_from` search body field to keep live search candidates whose stored `created_at` is at or after the cutoff. Supply a UTC RFC 3339 string with exactly three fractional digits, such as `2026-04-01T12:00:00.001Z`. Years 0001 through 9999 are supported. Invalid dates, leap seconds, offsets, missing or extra precision and `null` return `400 validation_error`.

The cutoff combines with the authorized workspace, user, selected search mode and optional exact source before ranking and limiting. An edit leaves a record's original creation time intact. Omit the cutoff for ordinary search. List retains its separate cursor contract. Services before E09 return a validation error for the new field.

## Exact metadata string filter

Set `metadata_equals` to `{"key":"Ticket.Label","value":"ready"}` in the search body. The closed object takes one nonempty key of up to 128 UTF-8 bytes and a string value of up to 256 UTF-8 bytes. An empty value matches a stored empty string. A dot is a literal character in a top-level key. Both strings preserve case, whitespace and Unicode representation. NUL and unpaired surrogates return `400 validation_error`, as do missing or extra fields and nonstring values.

A record is eligible when the literal property exists and its live JSON value is the exact string. A number, boolean, null, array or object cannot satisfy it. The condition combines with the authorized scope, selected search mode, exact source and creation cutoff before rank and limit. Retained previous metadata does not participate. Omit the object for searches across all metadata. Earlier services return a validation error for the new field. List retains its existing cursor contract.

## Search explanations

Set `explain: true` in a search body to get one `explanation` object alongside the same ordered `items`. The descriptor identifies the selected search mode and whether an exact source filter was applied. The creation cutoff and metadata filter are carried in the caller's submitted criteria.

```json
{"mode":"lexical","matched_on":"live_text","source_filter_applied":true}
```

Lexical results matched current text. Semantic results used the current indexed revision and return `matched_on: "live_embedding"`. A true `source_filter_applied` means the request also applied its exact source filter. The explanation describes the criteria used even when `items` is empty. It contains no query terms, source values, excerpts, scores or reasons for relative rank. An omitted or false `explain` returns the ordinary `{items}` shape. Invalid flag types return `400 validation_error`.

Explained calls require E06 or later. Earlier services reject the unknown request field. The SDKs omit the flag for ordinary and explicit-false calls and surface errors on requests with it enabled.

## Optional lexical recall receipts

On a service with [lexical recall receipts enabled](operations.md#enable-lexical-recall-receipts), a successful implicit or explicit lexical search commits a receipt before the service sends its response. The receipt records the server's `X-Request-Id`, the authenticated principal and workspace, the trusted host's explicit `user_id`, receipt time and the exact ordered revision IDs in `items`. An empty result records an empty revision array. The search request and response shapes stay the same. Semantic search and other read routes use their existing behavior.

If the receipt cannot be confirmed, the service returns `503 unavailable` without search results. A retry is a fresh search with a new request ID. A committed receipt can exist after connection loss, so treat it as evidence of the response the service prepared. The consuming application correlates the response with any later model input.

## Optional semantic search

Enable the [loopback embedding provider](../services/memory/README.md#optional-semantic-search) on the migrated service. First get the scoped memory and send its current `revision` as `if_revision` to `POST /v1/memories/{id}/semantic-index` with the explicit `user_id`. The service embeds the current text and stores the vector only if that revision is still live in the authorized workspace and user. A successful write returns `{id,revision}` without text, provider data or scores. It preserves the memory's edit token and timestamps. A stale live record returns `409 revision_conflict`. A missing, deleted or inaccessible record returns `404 not_found`.

From schema revision 17, a changed projection and its [content-free audit event](operations.md#mutation-audit-coverage) commit together. An identical normalized projection returns the usual success without updating the row or adding an event. A repeat still calls the configured provider. A different model identity or normalized vector updates the projection and records a new event for the same revision.

Choose `mode: "semantic"` in a search body to embed the query and rank matching records by exact cosine similarity. It searches current live revisions indexed with the configured model identity. The source, creation cutoff and metadata filters narrow the candidate set before ranking. Score ties use `created_at DESC, id DESC`. More than 256 eligible candidates returns `409 semantic_scope_too_large` even when the requested limit is smaller. Apply a filter to narrow the set. A successful search with no eligible records returns an empty list. Results have no score floor. A disabled, unreachable, malformed, timed-out or incompatible provider returns `503 semantic_unavailable`.

Omit `mode` for provider-free lexical search or select `"lexical"` explicitly. Saves have no embedding side effects. Every edit and approved consolidation clears superseded embeddings in the corresponding database write. Delete clears the vector and its identity and revision. An index request can be repeated for the same live revision. After an uncertain result, repeat the same request or read the live revision before indexing a newer one. Changing model identity requires explicit reindexing for each selected current record. An empty or short result does not establish index coverage. See the [rebuild procedure](operations.md#reindex-after-changing-the-embedding-model). Older services reject the optional mode field and do not implement the indexing route.

## Inspect semantic index coverage

Call `GET /v1/memories/semantic-index/coverage?user_id=…` with the same authorized workspace and user as search. One read examines the newest 4,096 live records in `created_at DESC, id DESC` order. `scanned_count` reports how many it examined. `indexed_count` counts records whose stored embedding matches the configured identity and current revision. `truncated` is true when the scope contains older live records outside the window. Deleted records are excluded. This read returns counts and an overflow flag.

An empty scope returns `{"scanned_count":0,"indexed_count":0,"truncated":false}`. A nonempty scope with fewer compatible projections than examined records has incomplete indexing in the window. Coverage uses the local database and succeeds during an embedding provider outage if semantic search is configured. The service returns `503 semantic_unavailable` when semantic search is disabled. Standard readiness, authentication and query validation still apply.

To inspect a selected group, send a JSON POST to the same path. The optional selectors combine with AND and use the same semantics as search. `source_ref` is case-sensitive, `created_from` is inclusive with UTC millisecond precision, and `metadata_equals` matches a literal top-level key against an exact string, including an empty string. The server applies the selectors within the same scoped window. `matching_count` counts live matches and `indexed_count` counts current compatible projections among those matches. With no selectors, `matching_count` equals `scanned_count`. The JSON body keeps selectors out of the URL. This read can be repeated without changing stored state.

With `truncated: false`, zero matches means the selector had no live records at the read snapshot. With `truncated: true`, older records may still match. Search applies its separate 256-candidate ranking limit to the selected set. Provider health, embedding quality and retrieval results require their own checks. Both reads use HTTP v1 and schema revision 10. The POST requires a service build that includes filtered coverage. See the [rebuild procedure](operations.md#reindex-after-changing-the-embedding-model) and [filtered-search diagnosis](operations.md#diagnose-empty-filtered-semantic-results).

## Conditional edits

Use the `revision` from the live record you are editing as `if_revision` in PATCH. Include at least one of `text`, `metadata` and `evidence_refs`. An invalid token or a token without an edit returns `400 validation_error`. A successful PATCH rotates the revision even when the supplied values match the previous ones. The existing unconditional PATCH stays available by omitting `if_revision`.

A scoped live record with a different revision returns `409 revision_conflict` without writing data. Get the record again and let the user review the latest values before submitting another edit. The error does not return either revision or record content. Missing, deleted and out-of-scope records share the existing `404 not_found` behavior. Add receipts stay unchanged. Treat the revision token as an opaque precondition for the inspected record. The bearer credential and user scope continue to govern authorization.

In the current service build, each successful PATCH commits its [content-free revision transition](operations.md#mutation-audit-coverage) in the same transaction as the edit. If the ledger write fails, the edit and its effects on history and semantic indexing roll back together.

Unguarded PATCH applies the edit to the live revision when the write takes its lock. After an ambiguous outcome, read the current record before deciding whether to send another edit. Repeating an unguarded request after it committed creates another revision and audit event, even when the values match.

New SDKs accept older record responses with no revision. Older services reject a PATCH body containing the newer precondition. The dashboard requires a returned revision before saving an edit.

## One previous version

Under the default history policy, PATCH can retain the immediate predecessor with `retain_previous: true` or `retain_history: true`. Supply `if_revision` and at least one mutable field. A patch that sets only `retain_previous: true` replaces the previous version with the prior live text, metadata, revision and last-update time, and clears any older retained versions. An accepted edit without an enabled retention flag clears every predecessor. A rejected edit leaves the live record and its history intact.

If PostgreSQL reaches its lock timeout during a guarded edit, the service returns `503 unavailable` and leaves the edit unapplied. After the lock clears, retry with the original `if_revision`. If another caller edited the record, the precondition still returns `409 revision_conflict`.

Request `GET /v1/memories/{id}/previous?user_id=...` explicitly. The response includes the same scoped live row's `current_revision` and either `previous: null` or the newest available snapshot as a previous object with `revision`, `text`, `metadata`, `updated_at` and optional `evidence_refs`. Missing, deleted and out-of-scope records return the existing 404 response. Enabled deployments can also query tracked snapshots with a [point-in-time read](#read-one-memory-at-a-point-in-time). Search indexes live text.

A pre-E03 service rejects `retain_previous` and does not serve the `/previous` route.

## Bounded revision history

Set `retain_history: true` in a guarded PATCH with text or metadata. Use `retain_previous: true` alongside it or omit `retain_previous`. The explicit combination `retain_history: true` and `retain_previous: false` returns `400 validation_error`. Under the default history policy, each successful extended edit retains the prior live record and preserves up to four existing predecessors. The service drops the oldest predecessor at the cap. The history records successful opted-in edits in commit order even when timestamps tie.

Read the scoped live record's history with `GET /v1/memories/{id}/history?user_id=...`. The response includes `current_revision` and an `items` array of up to five snapshots, newest first. Each snapshot contains `revision`, `text`, `metadata` and `updated_at`. An empty history has `items: []`. This endpoint reads the live revision and its retained snapshots together. Compare the returned revision with the displayed record before using a snapshot as the basis of an edit.

With an [operator history window](operations.md#configure-a-history-read-window) or an active [history hold](#set-or-release-a-history-hold), successful edits retain their predecessors independently of the flags. Existing PATCH validation still applies. A record can have more than five stored predecessors. The history route returns up to five available snapshots, skipping those whose read deadline has passed.

Supply an optional `change_reason` with `retain_history: true`, a current `if_revision` and at least one mutable field. It is nonblank UTF-8 text of up to 512 bytes. The service preserves the supplied text and returns `change_reason` on the history item for the version the accepted edit replaced, including after later edits. Reasons are caller-supplied context and follow each snapshot's retention, access and deletion rules. Ordinary memory results and `/previous` omit change context. An [approved consolidation](#approve-or-reject-a-consolidation) adds the optional `consolidated_from` IDs to its predecessor in `/history`. A stale edit leaves the stored reason and snapshots intact.

Retained versions have scope and deletion rules identical to the immediate predecessor. The server responds `404 not_found` after deletion and for records outside the authorized scope. Delete clears every snapshot. Snapshots from schema revisions 4 and 5 remain available after upgrading to schema revision 6 and omit `change_reason`. Earlier services reject the new PATCH field. Clients should omit the reason when sending edits to one of those services.

### Recover retained values

Read the live record and its history in the same authorized scope. Check that the history's `current_revision` matches the live revision you reviewed, then select the snapshot by its own `revision`. Submit the snapshot's `text`, complete `metadata` and `evidence_refs` in a new PATCH. Use an empty evidence list when the snapshot has no references. Set `if_revision` to the reviewed live revision and enable `retain_history`. An optional `change_reason` appears on the version this recovery replaces.

Recovery creates a new live revision of the same memory ID. It keeps the live `source_ref`. Refresh a derived profile to see the current winning evidence after recovery. An explicitly indexed memory needs [reindexing](#optional-semantic-search) after the write. Recovery applies to values retained on a live record. Deletion also purges the snapshots of any duplicate removed during consolidation.

An outdated live guard returns `409 revision_conflict` without changing history. Read the current record and history again for a fresh review. A deleted memory returns `404 not_found` on both history and recovery attempts. For a transport failure, follow the reconciliation procedure below before preparing another edit.

### Reconcile an interrupted guarded edit

Keep the original `if_revision` and patch when the connection fails before you receive a response. An exact retry with the original guard can apply only while that revision is still live. On `409 revision_conflict`, a different revision is live. The first request may have committed, or another writer may have won the guard. A matching live value can also come from an equivalent edit by another writer.

An app that controls its write path can include a unique, non-sensitive correlation value in the `change_reason` of an opted-in history edit. Save the value with the original guard and reuse it only for an exact retry. Read history in the original authorized scope. A snapshot with both the original guarded revision and the matching reason confirms the edit. In a contiguous history, `current_revision` identifies the result if the matching snapshot is first. Otherwise, the immediately newer snapshot identifies it. Read expiry or an intervening withdrawal can leave gaps. If continuity is unknown, use the match to confirm the edit and treat the exact resulting revision as unknown. Compare the latest live revision and content separately before proposing another edit.

The reason is caller-supplied, so correlation assumes trusted writers reserve each value for one reviewed operation. Under the default policy, with consecutive history-retaining edits, the correlation remains visible through four later edits. The fifth later edit evicts the predecessor with the reason. A history-clearing edit can remove the correlation earlier. With a history window, read expiry and the five-item response limit govern which snapshots are visible. After deletion the history route returns `404 not_found`, which also covers missing and out-of-scope records.

If the app first checks after the correlation is gone, keep the outcome unresolved, preserve the draft for review and refresh the live state before presenting any new guarded edit. If the app previously confirmed the outcome and needs it later, it can keep the workspace and user scope, memory ID, opaque operation ID and resulting revision in authorized app storage. Apply the app's expiry and deletion rules to that record. [Runnable Node example](../examples/plain/README.md#verify-a-correction-after-a-lost-response).

## Discover exact duplicate candidates

Send `GET /v1/memories/consolidation/candidates?user_id=…` to group identical live text and JSON metadata within one authorized workspace and user. The service examines the newest 256 live records in one PostgreSQL statement, ordered by creation time descending and UUID descending. Text compares exactly, including case, whitespace and Unicode normalization. JSON object key order has no effect and array order matters.

- `groups` contains arrays of at least two IDs, with each ID appearing at most once. IDs ascend within a group, and groups ascend by their first ID. Source references and evidence are evaluated separately in pair preview.
- `scanned_count` counts all examined live records, including singletons. An empty scope returns `{"groups":[],"scanned_count":0,"truncated":false}`.
- `truncated` is true when an older live record falls outside the window. A repeated read uses a fresh window. An empty result with `truncated: true` only describes that window.

Discovery returns IDs without record content and performs no writes. Run [pair preview](#preview-exact-duplicate-consolidation) next to get current revisions, check compatible sources and evidence, and choose the survivor. The route is additive in HTTP v1 and requires schema revision 10. [Runnable Node example](../examples/plain/README.md#discover-and-preview-exact-duplicates).

### Audit older records with list

Use the scoped list cursor to find older candidates. The Node client calls this `nextCursor` and Python calls it `next_cursor`. Continue until the cursor is null or your application reaches its page budget. Mark a budget-limited traversal as partial if a cursor remains. For one selected memory, compare its exact text and JSON metadata against each page, skipping its own ID. For an audit across the whole collection, carry candidate groups across page boundaries. List returns full records, so use a page budget that fits the application's data handling and request limits.

Lexical search can shortlist candidates. It matches tokens and returns one page of at most 100 results, which can omit exact duplicates. List pages represent separate reads. A cursor moves toward older creation times, so a new record that sorts above its boundary can be missed during that traversal. A later page can reflect an edit to an older record. Run an audit during a quiet period when you need a stable set. Preview each chosen pair to confirm that the records are still live and compatible and to inspect its current revisions and evidence. Use those reviewed revisions when submitting the decision. [Runnable Node example](../examples/plain/README.md#find-exact-duplicates-across-pages). [Audit with interleaved writes](../examples/plain/README.md#audit-duplicates-beyond-the-discovery-window).

## Preview exact duplicate consolidation

Send an explicit `user_id` and two distinct memory UUIDs to `POST /v1/memories/consolidation/preview`. The caller chooses `keep_id` as the proposed survivor and `remove_id` as the proposed removal. The service reads both live records in one database statement under the authorized workspace and the supplied user. An absent, deleted or out-of-scope record returns the same `404 not_found`, including when the other ID is accessible. Two spellings of the same UUID are rejected as `400 validation_error`.

A successful result has these fields.

| Field | Contents |
| --- | --- |
| `keep` | Survivor's `id`, current `revision`, and `source_ref` and `evidence_refs` when present |
| `remove` | Removal candidate's `id`, current `revision`, and `source_ref` and `evidence_refs` when present |
| `replacement` | Proposed text and metadata, the single legacy source if present, and the union of current evidence IDs if present |

Text must match exactly, including case, whitespace and Unicode normalization. Compare metadata as JSON with key order ignored and array order preserved. Preserve the legacy source if either record has it and the other has the same reference or none. Build the distinct, case-sensitive evidence union in survivor order followed by the new IDs from the removal candidate. Different text, metadata, nonempty source references, or a combined evidence set above eight distinct IDs return `409 consolidation_conflict`.

A preview returns the revisions observed during that call. A later preview reflects subsequent edits or deletions. The request performs no writes. Preview was introduced at schema revision 7.

## Approve or reject a consolidation

After review, send `POST /v1/memories/consolidation/decision` with the preview’s two IDs, both reviewed revisions, the same `user_id`, and `decision` set to `"approve"` or `"reject"`. For a new decision, the service locks both records in ID order, checks they are live and scoped, matches both revisions, and repeats the preview comparison in the same transaction.

Approval keeps `keep_id` and writes a new survivor revision with the previewed replacement. Text and metadata match the reviewed records. The survivor inherits the sole legacy source and the ordered evidence union. The removal candidate becomes a content-free tombstone. Its previous revisions, source and evidence are cleared along with its live content. Its original create receipt still replays without restoring it. The survivor’s history records the transition on its replaced revision as `consolidated_from: {id,revision}`, using the removed ID and reviewed revision. The survivor's history follows the configured retention policy. Deleting the survivor clears this lineage. Evidence copied onto the survivor belongs to that revision and follows the survivor’s retention rules.

Rejection leaves both memories and their history intact. A decision is terminal for this ordered pair of IDs and reviewed revisions, within the bearer’s workspace and explicit user. Reversing which record survives defines a separate proposal. A decision receipt contains only `{decision,keep_id,remove_id,keep_revision}`. The `keep_revision` is the new revision on approval and the reviewed revision on rejection.

Retry an ambiguous decision with the identical pair, revisions, scope and decision. Its durable receipt replays after an intervening edit, delete or restart. The service uses the reviewed tuple as the replay key. Sending the opposite decision for that tuple returns `409 consolidation_conflict`. A new decision returns `404 not_found` if either candidate is missing, deleted or outside scope, `409 revision_conflict` if either live revision changed, and `409 consolidation_conflict` if the exact-duplicate comparison fails. Re-review the pair before attempting a decision against newer revisions.

From schema revision 18, the first committed approval or rejection stores a [content-free audit event](operations.md#mutation-audit-coverage) with the decision receipt and any record changes. The event identifies the authenticated principal and both reviewed revisions. A failed ledger write rolls back the decision and record changes. Authorized replay returns the original receipt. Earlier receipts replay without backfilled events.

Decisions and lineage require HTTP v1 with schema revision 8. Older builds omit lineage and return `404 not_found` for the decision route.

An approval clears both input embeddings. Replaying the decision preserves any projection written since the original approval. A receipt's `keep_revision` can become stale if the survivor is edited. Use a guarded [index request](#optional-semantic-search) and reconcile a stale guard against a fresh scoped read. [Semantic recall recovery](operations.md#restore-semantic-recall-after-consolidation).

### Review a group that exceeds the evidence limit

Discovery groups matching text and metadata. Three memories can qualify as individual pairs while their combined evidence exceeds eight distinct IDs. Before selecting a survivor for a larger group, inspect each candidate's current evidence and legacy source. Count the distinct evidence IDs across the intended inputs to see whether a single survivor can carry all of them. Those reads can observe different revisions.

Approve one reviewed pair at a time and preview the next pair against the updated survivor. A decision from before the first approval returns `409 revision_conflict` if both candidates are still live. A fresh preview whose union exceeds eight returns `409 consolidation_conflict`. Keep that candidate live with its evidence and show the reviewer why it was excluded. Each pair commits independently, so later conflicts do not reverse earlier approvals. If an approval response is interrupted, replay its exact saved request before preparing the next decision. [Runnable Node example](../examples/plain/README.md#review-duplicates-that-exceed-the-evidence-limit).

### Trace evidence across consolidation

Use the preview's `keep` and `remove` fields to attribute each evidence ID and the legacy source to the reviewed input revisions. An evidence ID can appear on both inputs. It appears once in the replacement. The approval checks exactly the revisions shown in the preview.

After approval, scoped memory reads and profile refresh show the survivor revision and its combined evidence. History pairs the previous survivor's own evidence with `consolidated_from`, which identifies the removed revision by ID and token. While both survivor revisions are available, an evidence ID added to the union can be attributed to the removed input. For IDs already present on the survivor, the union cannot tell whether the removed input also cited them. History snapshots omit the legacy `source_ref`, and the removal candidate's scoped record and history are purged. The decision replay still identifies the completed operation and carries no source data.

A guarded correction with history retention records the merged evidence on the replaced revision and establishes its own live evidence set. The legacy `source_ref` persists through corrections. History eviction, reset or survivor deletion can remove the stored service lineage. Deleting the survivor also removes its live evidence and future profile refresh stops using it.

#### Retain reviewed attribution in your app

If your app needs the exact contributions after approval purges the duplicate, save the input IDs, reviewed revision tokens and required source references from preview before sending the decision. Use a record keyed by the trusted workspace binding, authorized user and ordered pair with both revisions. Keep the exact decision request with that pending record. Store only the attribution you need, with access and expiry appropriate for those references.

On an ambiguous outcome, replay the saved request in the same scope. Use the receipt to confirm the pending record and associate it with the new survivor revision. A stale revision requires a fresh review. Keep the saved attribution tied to the original decision even when a later correction changes the live evidence.

Service deletion only handles Memory's records. If your app supports erasing a subject or source, apply that policy to its pending and confirmed reviews and any copies it manages. For interrupted cleanup, resume the outstanding delete and suppress writes from older pending reviews so retries cannot recreate a purged attribution. A service receipt can still replay after deletion, but carries no evidence or source references. [Runnable Node walkthrough](../examples/plain/README.md#preview-exact-duplicates).

## Preview scoped retention

Send `POST /v1/memories/retention/preview` with an authorized `user_id` and required `created_through`. The service uses the workspace from the Bearer credential. The cutoff is an inclusive upper bound on the original `created_at`, even for a record edited after the cutoff. Send a UTC timestamp with exactly three fractional digits and a year from 0001 to 9999. The optional `source_ref` and `metadata_equals` use the exact [source](#source-reference) and [metadata](#exact-metadata-string-filter) rules and combine with the cutoff.

The service reads one snapshot of live records and returns `{items,has_more}`. Each item contains only `id`, `revision` and `created_at`. The original creation time sorts oldest first, with ascending UUID order for ties. The default limit is 20 and the maximum is 100. `has_more` is true when eligible records extend beyond the returned batch. Omit `cursor` to request a single batch. A scope with zero eligible records returns `{ "items": [], "has_more": false }`.

### Continue a retention review

Send `"cursor":null` to opt in and read the first page. Each paged response also includes `next_cursor`. Send that string on the next request with the same user, workspace, original cutoff and exact filters. You may change the page size. Stop when the returned cursor is null. The cursor advances past the last returned creation time and ID, even when a reviewer defers or deletes that record. A malformed cursor field gives `400 validation_error`. A token that cannot be authenticated for this selector gives `400 invalid_cursor`.

Each page observes current live records and revisions in a separate read. A concurrent edit can make an older row newly eligible behind the cursor. Start a later sweep from the first page to review such changes. Unavailable storage gives `503 unavailable`. Single-batch preview first shipped on schema revision 9. Paged preview is additive in HTTP v1 and uses the existing schema 10. Older service builds reject the explicit cursor as an unknown request field. Existing callers that omit it receive their original response shape.

### Apply reviewed retention

To approve a reviewed batch, send `POST /v1/memories/retention/apply` with the same `user_id`, `created_through`, and any `source_ref` or `metadata_equals` filters. Set `items` to one through 100 reviewed `{id, revision}` objects. Each ID must be distinct, ignoring UUID case. You may approve a subset of the preview or review matching records through the [scoped list](operations.md#review-beyond-a-full-deferred-batch). The preview's `limit`, `has_more` and item timestamps are unnecessary for applying the batch.

The service locks the supplied IDs in a stable order within the bearer workspace and requested user. It checks their current live revisions and their eligibility under the submitted cutoff and filters. A missing, deleted or inaccessible record produces `404 not_found`. A changed live revision produces `409 revision_conflict`. A reviewed live record outside the cutoff or filters produces `409 retention_conflict`. Any failure leaves the whole batch intact. Review again before submitting a changed batch.

Success returns `200` and `{deleted_ids: [...]}` in ascending UUID order. The same transaction clears live content, retained versions, source evidence and semantic embeddings and keeps the ordinary minimal tombstones and create receipts. Existing backups follow the operator's backup lifecycle. The service stores a digest of the sorted, case-normalized reviewed ID and revision pairs within the caller's scope. Repeating the same reviewed set returns the same receipt after deletion or restart and performs no further writes. Order, UUID letter case and selector changes cannot alter the result after a successful apply. After an ambiguous outcome, send the same reviewed batch with the same selector. A different reviewed set requires all its records to be live and eligible.

From schema revision 19, the first successful apply also commits one [content-free audit event](operations.md#mutation-audit-coverage) with the batch receipt and tombstones. The event records the authenticated principal and the entire set of reviewed IDs and revisions. A failed ledger write rolls back the batch. Authorized replay leaves the ledger unchanged, including for receipts that predate the audit event.

Start each sweep with the oldest currently eligible live record. Follow [preview continuation](#continue-a-retention-review) to review later candidates during that sweep. See the [recurring review procedure](operations.md#resume-recurring-retention-reviews) for handling deferred records and checkpointing ambiguous approvals.

Apply is additive in HTTP v1 and requires schema revision 10. Older service builds return `404 not_found` for the route.

## Set or release a history hold

On schema revision 23 or later, send `POST /v1/memories/history/hold` with an admin bearer, an explicit `Idempotency-Key`, and `{"user_id":"example-user","held":true}`. Use `false` to release. The bearer supplies the workspace and authenticated principal. The trusted host supplies the authorized user ID. The key uses the same syntax as a create key and is scoped to this operation, workspace and user.

A new key sets the desired state in transaction order. Success returns `200` and `{"held":true}` or `{"held":false}`. The first accepted request fixes the receipt for that key, including when the requested state was already in effect. If the response is lost, resend the original body and key. This returns the original receipt even after a later change. Sending the opposite state with that key returns `409 idempotency_conflict`. Use a new key for a new instruction. The response describes the accepted operation.

An active hold protects the live records and retained history for the workspace and user. New direct deletes, consolidation approvals, retention applies, evidence withdrawal applies, expired history pruning and reviewed erasure requests return `409 history_hold` when they would otherwise succeed. Already committed approvals can replay and a repeated delete of an existing tombstone still returns `204`. Consolidation rejection remains available. A successful edit during the hold preserves its predecessor and skips legacy trimming. Normal read deadlines and history response limits still apply. Release re-enables the ordinary write rules, and a later write can trim or delete retained snapshots under the configured policy.

See the [operator hold procedure](operations.md#set-or-release-a-scoped-history-hold) for upgrade sequencing, audit coverage and restore.

## Prune expired history

On schema revision 24 or later, send `POST /v1/memories/history/prune` with an admin bearer, an explicit `Idempotency-Key` and `{"user_id":"example-user"}`. The trusted host supplies the authorized user ID. The bearer supplies the workspace and authenticated principal.

Each new key selects up to 100 retained revisions whose recorded deadline has passed at the start of the batch's database statement, including a deadline equal to that instant. Selection orders by deadline, memory ID and revision ID. Predecessors with a future or unset deadline stay available under their existing policy. The operation leaves the live record and its revision unchanged. Pending withdrawal approval can become stale when affected snapshots are pruned. Refresh the preview after a conflict.

A successful response is `200` with `{"pruned_count":0}` through `{"pruned_count":100}`. One receipt records the original count for the key in this operation, workspace and user. A nonempty batch also commits one content-free audit event. Reuse the key and scope after an uncertain outcome, including if a hold started since the original request. A new key during an active hold returns `409 history_hold` and can be used after release. See the [operator pruning procedure](operations.md#prune-expired-retained-revisions) for batching and restore.

## Erase a reviewed memory

On schema revision 25 or later, call `POST /v1/memories/{id}/erase` with an admin bearer, an explicit `Idempotency-Key` and body `{"user_id":"example-user","if_revision":"755afbd0-56d9-4524-894d-9947e685f47d"}`. Use the revision from the reviewed live record. The trusted host supplies the authorized user ID. The bearer supplies workspace and principal.

A committed erase returns `204` with an empty body. The transaction removes the target record's live content, retained predecessors, source and evidence references, lexical search projection and embedding. It keeps the content-free tombstone, a replay receipt and one `memory.erased` audit event identifying the target and former live revision. Profile refresh derives its result from the remaining live records.

A new request for a missing, deleted, erased or out-of-scope record returns `404 not_found`. A stale live guard returns `409 revision_conflict`. A matching live record under hold returns `409 history_hold`. Failed requests leave the record and its history intact and store no receipt. After erasure, live, previous and history reads return `404 not_found`. Where point-in-time reads are enabled, a valid `as_of` request returns the same `404` for every requested instant. List and search omit the record, and replaying the original create receipt leaves it erased.

After a lost response, repeat the original key, target, guard and scope with an authorized admin bearer. Matching UUIDs compare case-insensitively. An exact replay returns `204` even after a hold starts or credentials rotate, and keeps the original audit attribution. Reusing the key in the same scope for a different ID or revision returns `409 idempotency_conflict`. Keys for erasure are independent of other operations. [Operator erasure procedure](operations.md#erase-one-reviewed-record-from-active-storage)

## Refresh a derived profile

Save attributes explicitly inside a memory's `metadata.profile` object through a normal add or update. Send `POST /v1/memories/profile/refresh` with an authorized `user_id` and 1 through 16 distinct, case-sensitive `keys`. Each key is a literal name of up to 64 ASCII letters, digits, underscores or hyphens. For example, `{"user_id":"fixture-riley","keys":["meeting_format","send_digest"]}` reads those two fields. The bearer selects the workspace.

Refresh reads one PostgreSQL snapshot of current live records. Each field takes the supported value from the record with the latest `updated_at`. On a tie, the lower memory UUID wins. A supported value is a boolean, a valid JSON metadata number or a string of at most 256 UTF-8 bytes, including the empty string. Nulls, arrays, objects and oversized strings are skipped, so an older live record with a supported value can supply the field. If no live record supplies it, the service omits the field. `attributes` follows the requested key order and can be empty.

Each item contains `{key,value,evidence}`. The evidence object supplies the winning memory's `id` and current `revision`, plus `source_ref` and `evidence_refs` when present. To inspect it, read the memory with the same `user_id` and compare its revision. A different revision or a scoped `404 not_found` means the displayed evidence is stale. Refresh again to get current values. A matching revision confirms that source at the time of the lookup. A newer competing record can supersede it without changing that revision. Profile refresh and the subsequent memory read use separate snapshots. Retained historical values are eligible for history inspection only.

Call refresh again at session start or after a correction, consolidation or deletion. Replace the session's previous projection for the requested keys with the full result, including an empty array. Drop requested fields omitted from the new result. The service derives values from the current rows on every call. It stores no additional profile copy, invokes no model, and sends `Cache-Control: no-store`. Deleting a winning record can reveal the next eligible record or remove the field. To remove a field from the whole profile, remove it from every contributing live record. The read scans live records in the scope and evaluates only records that may contain a requested key. Cost depends on the size of the live scope, the number of requested keys, and how many records contribute competing values.

Malformed selections return `400 validation_error`. Unavailable storage returns `503 unavailable`. This route is additive in HTTP v1 and uses the same schema revision 10. Older service builds return `404 not_found` for the route. See the [runnable Node example](../examples/plain/README.md#refresh-a-derived-profile).

### Withdraw a profile field

To stop using a field in personalization, record the withdrawal for the authorized workspace and user in the trusted application. Omit the withdrawn key from refresh requests and replace any cached profile or assembled session context that contained it. If no keys remain, use an empty projection locally. Apply the same rule to each application path that reads the profile. Direct SDK callers can still request the field, and other retrieval paths can still return supporting memories.

If you also want to remove the key from live metadata, use [scoped list](#routes) and review each record with that key. Send a guarded update based on its current revision. The supplied metadata replaces the entire object, so copy the fields and profile keys you want to keep and carry forward any current evidence references you still need. On a revision conflict, read and review again before applying. Start the verification sweep from its first page and refresh the profile again. Each list page and refresh is a separate snapshot. Writes between pages or after the last read can introduce eligible values again. A null on one record leaves older supported contributors eligible.

Profile withdrawal controls what the application includes in its projection. Source text, retained revisions and other copies follow their own lifecycles. See the [runnable Node example](../examples/plain/README.md#withdraw-one-field-from-personalization).

## Add replay

The key is a case-sensitive opaque string, limited to 128 characters from `[A-Za-z0-9._~-]`. Generate it with a cryptographically strong source if the caller omitted the SDK option. Scope uniqueness to workspace and user. Request identity is the validated user ID, text, metadata with defaults applied, and the source and evidence references when supplied. Canonical serialization sorts object keys by UTF-16 code units, preserves array order and uses ECMAScript JSON primitive encoding. The fingerprint is SHA-256 over a domain prefix, one NUL byte and the UTF-8 canonical JSON bytes. Requests without either kind of reference retain `lucid-memory:add:v1` and its original bytes. Requests with only a source reference include `source_ref` in the canonical object and use `lucid-memory:add:v2`. Requests with evidence include `evidence_refs` in the canonical object and use `lucid-memory:add:v3`. Adding, removing or changing either kind of reference under the original key yields a conflict. Changing the order of evidence IDs also yields a conflict. Stable fixtures verify the format. Treat fingerprints as sensitive internal records. Keep numeric representations within the serializer's portable domain. Tests compare omission with explicit empty metadata, reordered keys and changed nested arrays.

- Same key and canonical input return the original `201` and `{id,created_at}`, including after the memory was updated or deleted.
- Same key and changed canonical input return `409 idempotency_conflict`.
- Concurrent matching submissions write one memory. From schema revision 14, the memory, original receipt and one [create audit event](operations.md#mutation-audit-coverage) commit together. If the audit write fails, the entire create rolls back and the service returns an error. Replay preserves the original audit event, including when the memory no longer exists. Receipts from earlier schema revisions replay without an audit event.
- A timed-out caller may replay the original request using the same key. SDK defaults send one request. A new SDK invocation without a caller key is a new submission.
- A scoped delete returns `204` and clears active content, source and evidence references, retained predecessors and the semantic embedding. Repeating delete on its existing scoped tombstone returns `204`. Get and patch on a tombstone return `404`. A replay of the original add receipt leaves the tombstone intact.

## Errors and request correlation

```json
{"error":{"code":"validation_error","message":"Check the request fields.","request_id":"a-generated-request-id"}}
```

Return `X-Request-Id` on each response. Use a service-generated value and preserve it in the error envelope. Keep error messages bounded and safe. Both SDKs expose the code, status and request identifier and preserve well-formed unfamiliar codes as strings. Retry classification is SDK behavior.

| HTTP status | Stable code | Meaning |
| --- | --- | --- |
| `400` | `validation_error`, `invalid_cursor` | Malformed JSON, malformed inputs or invalid pagination state |
| `401` | `unauthenticated` | Missing or invalid Memory bearer |
| `403` | `forbidden` | Authenticated credential lacks the required role, scope or receipt authority |
| `404` | `not_found` | Unknown route or inaccessible record |
| `409` | `idempotency_conflict` | Previously accepted key with changed input |
| `409` | `revision_conflict` | A scoped live record changed since the supplied edit, indexing or reviewed consolidation revision |
| `409` | `key_taken` | A reviewed create names an allocated or retired preference key |
| `409` | `review_expired` | A new preference change falls outside the allowed review window |
| `409` | `source_review_required` | A correction targets a record with a source or live evidence. [Review the scoped record](#review-a-sourced-preference) before editing. |
| `409` | `unchanged` | The reviewed correction repeats the current text byte for byte |
| `409` | `history_hold` | An active scoped history hold prevents a new destructive write |
| `409` | `retention_conflict` | A reviewed live record falls outside the submitted retention selector |
| `409` | `consolidation_conflict` | Two scoped records fail the comparison, or the reviewed pair already has the opposite decision |
| `409` | `evidence_withdrawal_conflict` | The token or reviewed items do not match the current scope, evidence ID and revisions or the completed approval |
| `409` | `evidence_withdrawal_scope_too_large` | The exact evidence ID matches more than 100 records in the scope |
| `409` | `evidence_revoked` | The requested write would attach an evidence ID already withdrawn in this scope |
| `409` | `semantic_scope_too_large` | More than 256 matching indexed records after filters |
| `413` | `payload_too_large` | Request body passed its size ceiling |
| `415` | `unsupported_media_type` | JSON media type required |
| `500` | `internal_error` | Unexpected service failure with safe response |
| `503` | `unavailable` | Dependency or readiness failure |
| `503` | `semantic_unavailable` | Semantic provider unavailable or incompatible |

Add versioned contract and parity cases when new statuses are introduced. Enforce deadlines and cancellation at transport boundaries. Any optional GET retry stays inside the original deadline. Update, deletion and default add use one attempt. See the [TypeScript SDK](sdk-typescript.md) and [Python SDK](sdk-python.md) for caller behavior.
