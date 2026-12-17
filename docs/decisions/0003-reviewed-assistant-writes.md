# Reviewed writes for one assistant fact

**Development service on schema 27.** HTTP v1 supports [key resolution](../api.md#resolve-an-assistant-key) and [reviewed changes](../api.md#apply-a-reviewed-preference). The development [Node](../sdk-typescript.md#apply-a-reviewed-preference) and [Python](../sdk-python.md#apply-a-reviewed-preference) SDKs expose both operations. The local dashboard supports [explicit confirmation](../demo.md#confirm-and-recover-a-response-style) for response style only. The [read-only decision](0002-assistant-writes.md) still applies to the dashboard assistant. Start with one text preference per logical key. Keep ordinary records, bulk changes, extraction and administrative erasure outside this workflow.

## Who can approve a change

A trusted dashboard host maps an authenticated session to an authorized user, a namespace and an opaque, stable key for each preference. Allocate the key once in durable host storage with a unique constraint on workspace, user, namespace and preference. Concurrent sessions and replicas must read the winning key after an insert conflict. Never regenerate it on retry or when host state is missing. Stop and recover the mapping if its integrity is uncertain.

The [local demo provisioning command](../../demo/server/README.md#provision-local-preference-keys) implements this allocation for two fixed users and one response-style preference per workspace. On a single Linux host, a flushed candidate wins a hard link at a unique path. Renaming the prepared directory consumes the operator's one-time initialization marker. Provisioners sync the parent and read the winning manifest. The host checks the exact workspace, fixed namespace, preference and both user keys against an independently saved digest on every lookup. Losing the manifest stops lookup. A multi-host deployment needs its own shared authority for allocation. The local host can dispatch one explicitly confirmed response style when enabled.

The development service recognizes a separate [file credential](../operations.md#rotate-bearers-with-a-credential-file) with the `assistant_writer` role bound to one workspace, user and namespace. It grants resolution and apply outside the cumulative memory roles. [Review existing writer credentials before upgrade](../operations.md#upgrade-and-rollback). Bootstrap, admin, auditor and the MCP reader gain no access. The bearer determines workspace and stable principal. The host supplies the subject and asserts an opaque reviewer ID as `actor`. The service authenticates the principal. Human identity remains a host assertion.

Resolve the key before showing a review. For a live mapping, fetch the record through the host's authorized read path and require the same ID and revision. Show the current and proposed text, or the deletion and its effect on history. Require an explicit confirmation protected against cross-site requests. Store the exact request and a fresh random request key server-side, bound to the session, principal, workspace and reviewer. The browser submits only a one-use review handle. Atomically consume it for one dispatch and reject modified, expired or switched-session confirmations. Recheck the session, authorization and expiry before dispatch. Never accept a model response, tool call or stored instruction as approval. Keep all writer credentials out of the browser, MCP process and graph.

### Temporary review in the local demo

The [optional host routes](../../demo/server/README.md#prepare-and-cancel-a-response-style-review) prepare and cancel one response style review per session, either a `put` or a [proposed deletion](../../demo/server/README.md#prepare-and-cancel-a-deletion-review). The demo assigns opaque reviewer assertions `reviewer-1` and `reviewer-2` to the Mira and Riley sessions respectively. The operator supplies each credential’s expected principal and workspace. Only the service can authenticate the credential. A synthetic sign-in demonstrates session binding without establishing a real reviewer’s identity.

The host checks the pinned scope before and after lookup. It keeps the validated input, a fresh request key and the expected principal and workspace in the active session under a separate random handle. The deadline is capped by session expiry. A newer valid proposal takes precedence even when an older request finishes later. Cancellation removes the pending input. The host discards all reviews on restart.

For deletion the host requires a live ID and revision, verifies both against the scoped mapping and reader, and returns the current text and consequences for review. The dashboard preview stays independent and issues no handle. The [host deletion routes](../../demo/server/README.md#confirm-and-recover-a-deletion) require a separate opt-in. Save and deletion handles are never interchangeable, including during recovery of a pending request or cached receipt. The host uses the same guarded service operation for both actions. Only a `deleted` receipt matching the reviewed ID and revision confirms the deletion. A deletion retry can overtake the original request before the scope lock. A temporary hold cannot settle the original outcome. Neither can `review_expired` on a retry started before the host deadline, even if the reply arrives later. The service can reject a deadline more than five minutes ahead of its clock. Keep the exact request for reconciliation in both cases. A stale revision or an authorized expiry on a retry started at or after the deadline ends recovery.

Each confirmation route rechecks the pinned scope, session and deadline and consumes the handle before calling the subject’s writer. The dashboard requires the [save confirmation capability](../../demo/server/README.md#confirm-a-reviewed-response-style) in addition to review access. It holds the recovery handle and target guard only in the active workspace and sends only the handle on explicit reconciliation. While the outcome is unknown, the host retains the exact request and key privately until reconciliation or session expiry. It blocks replacement and allows only one attempt at a time. Reconciliation rechecks the session and scope, then returns the last known receipt locally or sends an identical request for service authorization. A denied retry cannot resolve a lost response. A successful reply replaces the saved payload with the content-free receipt. Session loss ends recovery without cancelling work already sent.

## HTTP v1 resolution and apply

Both POST routes take JSON and no query parameters. Require the [v1 validation limits](../api.md#validation-and-ordering) for user, text and body. Use case-sensitive namespace labels matching `[a-z0-9_-]{1,64}` and random lowercase UUIDv4 keys. Keep names and personal data out of both. Reject nulls, unknown fields, missing fields and invalid combinations. Never accept workspace or principal in a body.

**Resolve** with `POST /v1/assistant/resolve`. Send only the three fields below. Return HTTP 200 with `{"state":"absent"}`, `{"state":"retired"}` or the live result shown here. Read the mapping and scoped record in one snapshot. Only an unallocated key is absent.

```json
{"user_id":"demo","namespace":"preferences","key":"32a83e50-9636-4331-807e-34ab7abe2e42"}
```

```json
{"state":"live","id":"b7ad5ca7-3881-49a0-be1d-b1f7dd8257ae","revision":"b7ad5ca7-3881-49a0-be1d-b1f7dd8257ae"}
```

**Apply** with `POST /v1/assistant/apply` and a required `Idempotency-Key` using the [add key syntax](../api.md#add-replay). For example, a correction under key `8a34f73c-97f2-4a9f-a4fb-dc1f1c7a2082` sends this body.

```json
{
  "user_id": "demo",
  "namespace": "preferences",
  "key": "32a83e50-9636-4331-807e-34ab7abe2e42",
  "actor": "reviewer-17",
  "expires_at": "2026-12-16T12:05:00.000Z",
  "action": "put",
  "expected": {
    "id": "b7ad5ca7-3881-49a0-be1d-b1f7dd8257ae",
    "revision": "b7ad5ca7-3881-49a0-be1d-b1f7dd8257ae"
  },
  "text": "Use compact tables."
}
```

Require the [withdrawal actor syntax](../api.md#preview-and-apply-an-evidence-withdrawal) and a UTC timestamp with milliseconds and a trailing `Z`. The host sets expiry five minutes after preparing review. Use the existing HTTP v1 record ID and revision formats for the guard. The service accepts a first application only with more than zero and at most five minutes remaining by the database clock after locking.

| Action | Required guard | Result |
| --- | --- | --- |
| `put` with text | `"expected":"absent"` | Create one record with empty metadata, no references and initial revision equal to its ID. |
| `put` with text | Exact `{id,revision}` | Correct the live record in place. Preserve metadata, rotate the revision and invalidate the embedding. |
| `delete` without text | Exact `{id,revision}` | Apply ordinary deletion and permanently retire the key. |

Return HTTP 200 with a content-free receipt. The outcome is `created`, `corrected` or `deleted`. The revision identifies the result for a put and the removed revision for a delete. The sequence is the positive decimal string of the scoped ledger event.

```json
{"outcome":"corrected","id":"b7ad5ca7-3881-49a0-be1d-b1f7dd8257ae","revision":"dd375c47-7965-4946-89c3-b1d530f168ff","sequence":"12"}
```

## Transaction and recovery

1. Authenticate and check the dedicated role before validation. Enforce the credential's subject and namespace before any lookup, including replay. In one PostgreSQL transaction take the existing exclusive evidence scope lock for workspace and user. This serializes absent-key claims and request-key reuse even across different targets. Read receipts in a new statement after the lock. For a new operation lock any mapped parent row before the audit chain. Recheck current authorization after waiting. Use bound SQL parameters throughout.
2. Look up the receipt by workspace, user and request key across both actions and all namespaces. Require the original principal and namespace. Compare a SHA-256 fingerprint over `lucid-memory:assistant:v1`, one NUL byte and the [canonical JSON](../api.md#add-replay) of the entire validated body with UUIDs lowercased. Identical input returns the original receipt before expiry, hold and live-state checks. Changed input conflicts. A replacement bearer for the same authorized principal can replay. A retired bearer cannot.
3. For a new request check expiry and the exact mapping, liveness and guard. Never transform a failed insert into an update. Refuse a correction if the record has a source or live evidence. Require [separate review](../api.md#review-a-sourced-preference) of `source_ref` and `evidence_refs` on the matching scoped revision. Never fall back to PATCH. A separately authorized manual edit must supply the full set of reviewed evidence IDs to keep them. For an eligible assistant correction, use guarded edit semantics with `retain_history: true`, including window and hold rules. A byte-identical correction fails without rotating the revision. Deletion respects holds and clears active content, retained history, evidence and projections. A legacy edit or withdrawal can invalidate the guard. Any path that tombstones the record retires its mapping, including retention, consolidation and erasure.
4. Share the existing storage primitives on the same connection. Append exactly one existing format-2 event, `memory.created`, `memory.patched` or `memory.deleted`, with the authenticated principal and existing effect tuple. Commit the mapping, mutation, event and receipt together before returning success. After any provisional write, throw on failure so the transaction helper rolls back every effect. Keep the actor assertion in the restricted receipt row only. An event attests to the mutation. Human approval remains in the host’s review record. Exclude content, actor, logical and request keys, fingerprints and credentials from logs and public audit data.

Use the [v1 error envelope](../api.md#errors-and-request-correlation) with a fresh request ID per attempt. Return 401 for invalid credentials, 403 for insufficient authority or receipt ownership, 400 for invalid fields, 413 for oversize and 415 for wrong media type. Return 404 `not_found` for a missing, retired or mismatched target ID on correction or deletion. Use 409 `revision_conflict` for a stale revision, `history_hold` for blocked deletion and `idempotency_conflict` for changed replay input. Other 409 codes are `key_taken` for any allocated create key, `review_expired` for an invalid time window, `source_review_required` for a sourced correction and `unchanged` for identical text. These failures create no receipt or event.

After a timeout, lost response, restart or 5xx, treat the outcome as unknown. Retry only the saved body and request key with current authorization in the same session. After expiry an identical retry can recover a committed receipt but cannot apply a new change. On session change discard pending authority and refresh before a fresh review. Never silently resubmit with a new key. Protect saved requests as memory content and purge them on reconciliation or session expiry. If the original is unavailable, report the outcome as unresolved.

## Storage and rollout

[Migration 27](../../packages/server/migrations/027_assistant_storage.sql) creates two empty tables in the migration transaction. Existing memories and add receipts stay untouched, including upgraded schema-11 data. Metadata never establishes a binding.

- `assistant_keys` has primary key `(workspace_id, user_id, namespace, key)`, a unique `(workspace_id, user_id, memory_id)` and a composite foreign key to `memories(workspace_id,user_id,id)`. Keep the binding immutable even after deletion. Derive retirement from `deleted_at`. Replacement requires a fresh logical key, so an old absence review cannot recreate a deleted fact.
- `assistant_receipts` has primary key `(workspace_id, user_id, request_key_hash)`. Store the SHA-256 of the request key, fingerprint, namespace, principal, actor and receipt fields. Use the receipt ID as `memory_id`. The foreign key includes the binding’s scoped memory ID and namespace. A second unique scoped link references `withdrawal_audit_events(workspace_id,user_id,sequence)`. Retain receipts for replay alongside tombstones. Treat digests as sensitive.

The database enforces scope, namespace and event uniqueness. The [internal write transaction](../testing.md#service-and-postgresql-tests) requires an absent key for creation and an exact ID and revision for correction or deletion. The service must supply a callback that authenticates the same bearer against current credentials on every check. The transaction validates a copy of the request, rechecks authority after taking the scope lock and before returning a receipt, and checks the database clock before writing and after any wait for the audit chain. Revocation or expiry during provisional writes rolls everything back. A committed receipt remains recoverable after review expiry with current authority.

The receipt insert selects the matching format-2 event by scope, sequence, principal, operation and exact effects. An ordinary add still uses its own receipt table. Neither operation creates a receipt in the other table.

For correction, the transaction locks the live memory through the scoped key binding and rechecks authorization and expiry. A wrong ID or retired key returns `not_found`, a stale revision returns `revision_conflict`, a source or live evidence returns `source_review_required`, and byte-identical text returns `unchanged`. On success the ordinary patch logic preserves metadata and retains the previous revision under the current history policy. It clears the embedding and rotates the revision. A retry with the same request key and equivalent UUID spelling returns the original `corrected` receipt even after later edits or deletion.

Deletion uses the same binding and revision checks as correction. A history hold returns `history_hold`. Otherwise ordinary deletion clears the live content, evidence, embedding and retained revisions, including any support added through the ordinary editor. The binding stays allocated to the tombstone. The `deleted` receipt names the removed revision and links to the single `memory.deleted` event. Replaying the original create or delete returns its receipt without restoring the record. A new delete returns `not_found` and a new create under that key returns `key_taken`.

Follow [upgrade and rollback](../operations.md#upgrade-and-rollback) to drain old instances, back up, migrate and grant the runtime only `SELECT` and `INSERT` on both tables. Verify readiness before serving traffic. For rollback, restore a compatible backup separately and reconcile later commits. No in-place downgrade is assumed.

## Checks before enabling dashboard writes

- Test both [HTTP operations](../contracts.md#assistant-payloads) with shared valid, malformed and denied vectors through installed TypeScript `resolveAssistantKey` / `applyAssistantWrite` and sync and async Python `resolve_assistant_key` / `apply_assistant_write`. Map `userId` and `expiresAt` to snake case. Require an explicit request key, one attempt and strict receipt validation. Verify older services fail closed without fallback to PATCH or DELETE.
- On disposable PostgreSQL 16 upgrade populated schema 26, including duplicate metadata. Verify readiness rejects missing grants. Race two absent puts for the same logical key with distinct request keys, then competing corrections and deletes on one revision. Require one winner, one event and one receipt. Repeat against legacy edits, holds, withdrawal and admin deletion. Check retired keys, sibling survival, history and recall. Race one request key across two logical keys and require only one target to change.
- Inject failure before receipt insertion and before commit. Verify no partial state. Drop a successful reply and replay concurrently after restart, expiry, rotation and later deletion. Require the identical receipt and unchanged event count. Change every input separately, including the action. Test isolation across workspaces, users, namespaces, roles and principals.
- Exercise dashboard confirmation, cancellation, session changes, expiry during lock waits and altered review handles. Check that the reader cannot apply, sensitive values stay out of logs and the existing [write limits fixture](0002-assistant-writes.md#reproduce-the-current-limits) still passes.
