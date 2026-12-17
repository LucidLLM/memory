# Development log

## Explain how to correct and verify agent memory

The [README](README.md#why-lucidllm-memory) highlights source withdrawal, independent verification, search receipts, and self-hosting. [Why LucidLLM Memory?](WHY.md) follows two instructions from the same ticket and explains how the application can distinguish retrieved revisions from model input.

## Review response style deletion in the dashboard

After a checked preview, the [dashboard](docs/demo.md#prepare-and-cancel-a-deletion-review) can prepare and cancel one session-bound deletion review. It displays the exact saved revision, consequences and deadline without offering deletion approval. [Dashboard tests](tests/integration/dashboard-save.test.mjs) cover older hosts, duplicate clicks, cancellation, changed records, malformed replies, expiry and session changes.

## Confirm and recover a reviewed response style deletion

The [demo host](demo/server/README.md#confirm-and-recover-a-deletion) can delete one reviewed response style with separate operator opt-in and explicit session approval. The dashboard preview stays read-only. [Host tests](tests/demo.test.mjs) cover action and session isolation, holds, stale revisions, lost replies, exact replay and receipt checks. A temporary hold or early expiry on retry leaves the original deletion available for reconciliation.

## Prepare and cancel a response style deletion review

The [demo host](demo/server/README.md#prepare-and-cancel-a-deletion-review) can hold a proposed deletion for one session after rechecking the live revision. The dashboard preview remains read-only. [Host tests](tests/demo.test.mjs) cover cancellation, expiry, replacement across review types, session isolation and rejection of deletion handles during confirmation and reconciliation.

## Preview deletion from a checked response style

The [dashboard](docs/demo.md#preview-response-style-deletion) shows the consequences of deletion after the host rechecks the live revision. The preview works with confirmation disabled and offers no delete action. [Dashboard tests](tests/integration/dashboard-save.test.mjs) cover older hosts, repeat clicks, invalid replies, pending recovery and session changes.

## Preview response style deletion

The [demo host](demo/server/README.md#preview-response-style-deletion) checks the current user’s saved response style and explains what deletion would remove. [Host tests](tests/demo.test.mjs) cover stale revisions, changed sessions and scope, denied reads and preservation of an existing review. A preview grants no approval and sends no write.

## Review sourced preferences before a separate edit

The [service](docs/api.md#review-a-sourced-preference) directs callers to check source and evidence references with separate read access when a reviewed correction returns `409 source_review_required`. [HTTP tests](tests/integration/assistant-apply.mjs) cover scoped inspection and a separately authorized edit that preserves the reviewed evidence IDs.

## Locate response style sources before editing

The [demo host](demo/server/README.md#prepare-and-cancel-a-response-style-review) now directs callers to **Memory details** for the creation source and **Inspect evidence** for evidence IDs. [Host tests](tests/demo.test.mjs) verify the 409 response and request ID during preparation, confirmation and reconciliation.

## Explain blocked response style reviews

The [dashboard](docs/demo.md#confirm-and-recover-a-response-style) distinguishes an earlier pending confirmation from an unchanged proposal or a preference with evidence. [Dashboard tests](tests/integration/dashboard-save.test.mjs) check that a blocked page sends no retry, offers no recovery handle and ignores late replies after a session switch.

## Confirm and recover a response style in the dashboard

The [dashboard](docs/demo.md#confirm-and-recover-a-response-style) offers confirmation only when enabled by the host. It separates a committed receipt from a current lookup and keeps uncertain saves available for explicit reconciliation in the same session. [Host tests](tests/demo.test.mjs) check capability advertisement. [Dashboard tests](tests/integration/dashboard-save.test.mjs) cover duplicate clicks, competing writes, stale reviews, mismatched receipts, expiry, refresh and identity changes.

## Confirm a reviewed response style through the demo host

The [optional host API](demo/server/README.md#confirm-a-reviewed-response-style) can apply one approved response style and reconcile an uncertain outcome within the same session. [Host tests](tests/demo.test.mjs) cover both subject writers, duplicate confirmation, scope drift, stale revisions, session loss and exact retries after expiry. Dashboard controls still stop at review and cancellation.

## Review a proposed response style in the dashboard

The [dashboard](docs/demo.md#prepare-a-response-style-review) now lets configured sessions compare a proposed response style with a fresh lookup and cancel the temporary review. [Host checks](tests/demo.test.mjs) verify the additional session flag. [Dashboard tests](tests/integration/dashboard-save.test.mjs) cover malformed replies, expiry, edits, cancellation, saves and session switches. Confirmation and dispatch remain disabled.

## Prepare and cancel a temporary response style review

The [demo host](demo/server/README.md#prepare-and-cancel-a-response-style-review) can bind one proposed response style to the active session and a verified absence or live revision. [Demo tests](tests/demo.test.mjs) cover cancellation, expiry, scope changes, out-of-order requests and refusal of unchanged or sourced corrections. The dashboard remains read-only for assistant preferences. Confirmation and dispatch remain disabled.

## Check response style in the dashboard

The configured [Memory Assistant](docs/demo.md#check-response-style) now shows the current response style on request. The [host](tests/demo.test.mjs) advertises the control only for configured sessions. [Dashboard checks](tests/integration/dashboard-save.test.mjs) cover literal text, missing and retired preferences, failed reads, session changes and clearing after a save. The control cannot approve or apply changes.

## Session-scoped preference review

The [demo host](demo/server/README.md#read-the-current-preference) can now resolve a pinned response-style key for the active user and read a matching live revision through a separate reader. [Demo tests](tests/demo.test.mjs) cover absent and retired keys, stale records, credential separation and session loss during either read. The generic dashboard proxy rejects direct assistant resolution and apply requests. Confirmation and dispatch remain disabled.

## Durable preference keys for the local demo host

The [host provisioning command](demo/server/README.md#provision-local-preference-keys) allocates separate keys for Mira and Riley before any reviewed changes. A saved digest protects read-only lookup after restart. [Host tests](tests/preference-keys.test.mjs) cover concurrent setup, interrupted publication, scope separation, altered or missing state and recovery from backup. The dashboard assistant stays read-only.

## Reviewed preference changes in the server-side SDKs

The development [Node](docs/sdk-typescript.md#apply-a-reviewed-preference) and [Python](docs/sdk-python.md#apply-a-reviewed-preference) clients now apply one explicitly reviewed change through HTTP v1 on schema 27. The host owns confirmation and saves the original input and request key for recovery. [Shared vectors](tests/fixtures/contracts/assistant.json) exercise request validation and receipt matching in the [SDK tests](docs/development.md#check-matrix), including malformed guards and mismatched revisions. Unsupported routes fail without a fallback. The browser and dashboard assistant gain no write access.

## Reviewed preference changes over HTTP

The development service now accepts [reviewed preferences](docs/api.md#apply-a-reviewed-preference) on schema 27. [Review existing writer credentials before upgrade](docs/operations.md#upgrade-and-rollback). [HTTP and PostgreSQL checks](docs/testing.md#service-and-postgresql-tests) cover authority changes during dispatch, atomic rollback, conflicts, concurrent replay and recovery after rotation. SDK writes and dashboard confirmation remain pending.

## Guarded preference deletion in storage

The [internal write transaction](docs/decisions/0003-reviewed-assistant-writes.md#storage-and-rollout) now deletes a reviewed live revision unless a history hold applies. It clears content and retained history, retires the key and commits one attributed deletion event with a replayable receipt. [PostgreSQL checks](docs/testing.md#service-and-postgresql-tests) cover rollback, concurrent requests, sibling isolation and removal from recall. HTTP, SDK and dashboard writes remain pending.

## Guarded preference correction in storage

The [internal put transaction](docs/decisions/0003-reviewed-assistant-writes.md#storage-and-rollout) now corrects a reviewed live revision and preserves its metadata and history under the ordinary edit policy. [PostgreSQL checks](docs/testing.md#service-and-postgresql-tests) cover competing edits, rollback, evidence protection and replay of the original attributed result. Deletion and HTTP, SDK and dashboard writes remain pending.

## Guarded preference creation in storage

The [internal create transaction](docs/decisions/0003-reviewed-assistant-writes.md#storage-and-rollout) binds a previously absent key, creates an ordinary memory, appends one attributed event and stores a replayable receipt atomically. [PostgreSQL checks](docs/testing.md#service-and-postgresql-tests) cover concurrent claims, rollback and recovery. The assistant still has no HTTP write route, SDK write method or dashboard approval flow.

## Assistant write conflicts

Reserved [four HTTP 409 codes](docs/api.md#errors-and-request-correlation) in the contracts package and generated references. Shared response fixtures check how the TypeScript client and both Python clients handle conflicts, denials and unfamiliar codes. Assistant writes remain a proposal.

## Assistant key resolution

The [resolution route](docs/api.md#resolve-an-assistant-key) and server-side SDKs distinguish absent, live and retired preference keys. Tests cover exact credential scope, malformed responses and a schema-26 upgrade with duplicate metadata, explicitly seeded bindings, edits and deletion. The service still has no operation for creating bindings or applying assistant writes.

## Reserved assistant credential

The [credential file](docs/operations.md#rotate-bearers-with-a-credential-file) now accepts `assistant_writer` with one user and namespace. It grants no current memory or audit operation. Tests cover rotation, invalid reloads, restart and denial before input validation or receipt replay. The assistant remains read-only.

## Reviewed preference payloads

The contracts package now validates [proposed assistant requests and results](docs/contracts.md#assistant-payloads) offline. Shared fixtures cover scoped lookups, guarded changes and mismatched receipts. The HTTP routes, credential roles and SDK methods stay unchanged.

## Assistant storage

Schema 27 adds scoped logical keys and content-free receipts for [reviewed preferences](docs/decisions/0003-reviewed-assistant-writes.md#storage-and-rollout). The current service requires the [migration and refreshed grants](docs/operations.md#upgrade-and-rollback). Existing records keep their IDs and create receipts. No keys are inferred from metadata. The dashboard assistant, MCP and LangGraph remain read-only.

## Reviewed assistant write proposal

The [proposed contract and migration](docs/decisions/0003-reviewed-assistant-writes.md) describe how a trusted host could save, correct or delete one reviewed fact and recover a lost response. The assistant stays read-only. No route, schema revision or SDK method ships with this decision.

## Memory Assistant installation checks

The [browser verification workflow](.github/workflows/lucid-memory-phase-zero.yml) now checks the read-only MCP server and the optional LangGraph example in separate locked environments. It rejects a default installation that includes LangGraph. Both checks use the installed Python SDK against a loopback fixture.

## Assistant write limits

The [write decision](docs/decisions/0002-assistant-writes.md) records the limits of metadata keys, guarded correction retries and direct deletion. A PostgreSQL 16 fixture checks the resulting records, permissions and audit events. The assistant keeps its read-only credential and HTTP v1 stays unchanged.

## Dashboard search receipts

The optional assistant now carries the Memory service request ID with the ordered results of one lexical search. The [operator walkthrough](docs/demo.md#check-an-assistant-search-receipt) checks the exact revision array under separate database authority. The dashboard remains read-only for this workflow. The standalone MCP tool, LangGraph example and HTTP v1 contracts keep their existing public shapes.

The graph fixture covers service ID validation and ordinary result compatibility. Demo tests cover concurrent searches, empty and incomplete results, failed retries and session changes.
