# Demo host backend

Run this Express host with `npm run demo:dev:server` after building. It uses the public TypeScript client to reach the separate Memory service. See [workspace verification](../../docs/development.md#install-and-build).

The proposed Express workspace owns demo session identity and the dashboard-facing route adapter. It runs as a separate process and imports the public TypeScript client from `@lucidllm/memory`. The service under `services/memory` owns memory persistence and authorization. This Markdown scaffold defines the host integration for Phase 1.

Follow [demo setup](../../docs/demo.md) for installation and walkthrough. Use the [TypeScript SDK guide](../../docs/sdk-typescript.md) and the [API reference](../../docs/api.md) when implementing this adapter.

## Dependency and request boundary

Use the root npm lockfile, Node 24, TypeScript 5.9.3 in ESM mode and Express 4.22.3. Resolve sibling packages through their public exports. Supply a server-only API key to the TypeScript client and configure the service URL at host startup. The host borrows the SDK transport, timeout, error and response contracts for service calls.

The host binds to loopback for local use. The [demo configuration](../../docs/demo.md#install-and-configure) uses `DEMO_MEMORY_BASE_URL`, `DEMO_MEMORY_API_KEY`, `DEMO_PORT` and `DEMO_FRONTEND_ORIGIN`. The browser uses the same-origin path `/api/memory` behind a Vite dev proxy or production-style reverse proxy. Configure exact frontend origins where applicable. Validate the request origin for browser mutations and document the CSRF protections used by the browser transport. Keep session cookies scoped to this host with an explicit SameSite policy. Set the Secure flag when serving over HTTPS.

| Host route | Host action |
| --- | --- |
| `GET /api/demo/health` | Return safe host readiness and downstream service state |
| `GET /api/demo/session` | Return the current display alias and session state |
| `POST /api/demo/session` | Resolve a fixture alias to a server-owned identity and issue a new session |
| `DELETE /api/demo/session` | Invalidate the current session and clear its cookie |
| `POST /api/demo/assistant` | When [enabled](../../docs/demo.md#enable-the-dashboard-assistant), require the session, origin and CSRF token and pass only the query to a fresh scoped graph |
| `POST /api/demo/assistant/inspect` | Require the same assistant session, origin and CSRF checks. Accept only `{id, revision}` and use the dedicated reader for scoped get and history calls. Return only current and retained revisions with evidence IDs. |
| `POST /api/demo/assistant/preference` | When [configured](#read-the-current-preference), accept only `{}` from the protected session. Resolve that user's response style and verify any live revision through the assistant reader. |
| `POST /api/demo/assistant/preference/preview-delete` | [Preview deletion](#preview-response-style-deletion) for the current user's matching live revision. |
| `POST /api/demo/assistant/preference/prepare-delete` | [Review deletion](#prepare-and-cancel-a-deletion-review) of one live response style. |
| `POST /api/demo/assistant/preference/confirm-delete` | [Confirm deletion](#confirm-and-recover-a-deletion) by handle when separately enabled. |
| `POST /api/demo/assistant/preference/reconcile-delete` | Recover a confirmed deletion in the original session. |
| `POST /api/demo/assistant/preference/prepare` | [Prepare a temporary review](#prepare-and-cancel-a-response-style-review) from the proposed text and a fresh lookup. |
| `POST /api/demo/assistant/preference/cancel` | Discard the current review by handle in the session that prepared it. |
| `POST /api/demo/assistant/preference/confirm` | [Confirm one reviewed response style](#confirm-a-reviewed-response-style) by handle when explicitly enabled. |
| `POST /api/demo/assistant/preference/reconcile` | Recover the outcome of a confirmed review in the original session. |
| `POST /api/memory/v1/memories` | Resolve scope and call add through the TypeScript client |
| `GET /api/memory/v1/memories` | Resolve scope and call list through the TypeScript client |
| `POST /api/memory/v1/memories/search` | Resolve scope and call search through the TypeScript client |
| `GET /api/memory/v1/memories/semantic-index/coverage` | Read database-backed coverage for the session scope |
| `POST /api/memory/v1/memories/semantic-index/coverage` | Read coverage for a selected group with session and CSRF checks |
| `GET /api/memory/v1/memories/{id}` | Resolve scope and call get through the TypeScript client |
| `PATCH /api/memory/v1/memories/{id}` | Resolve scope and call update through the TypeScript client |
| `DELETE /api/memory/v1/memories/{id}` | Resolve scope and call delete through the TypeScript client |

The assistant search returns ordered matches and the Memory service’s `request_id` for [receipt comparison](../../docs/demo.md#check-an-assistant-search-receipt). The host validates the private graph reply and keeps its own HTTP request ID separate. Older graph replies without this field still show matches. The host never queries the receipt table.

Inspection rechecks the active session after each read and compares both results to the requested revision. Missing or changed records return `404`. A reader failure returns `503`. The host never falls back to the dashboard writer. The response contains `current` and an ordered `retained` array of up to five predecessors. Each entry contains only `revision` and `evidence_refs`, with an empty array for absent evidence. See the [inspection walkthrough](../../docs/demo.md#inspect-a-match).

The host paths are demo integration routes. Keep the public Memory service routes as specified in the [API reference](../../docs/api.md). A host status request can call the SDK's health and ready methods without granting access to memory operations.

## Session and transport rules

- Map a small, fixed set of synthetic identities to stable internal user IDs. **Mira** and **Riley** suffice for the acceptance walkthrough. Treat this alias selector as a local demonstration of how a real host maps authenticated users.
- The host issues a 30-minute opaque HttpOnly cookie scoped to `/api`, with SameSite Strict and Secure on HTTPS. It rotates the session and CSRF token when switching users. A host restart may expire these local sessions while the Memory service retains scoped data.
- Resolve user scope from the active session at every API ingress. If the browser sends an expected user scope, compare it with the active session and reject a mismatch. Derive the downstream `user_id` from the session in every SDK call.
- Resolve workspace from host-owned credentials. Reject browser-supplied workspace overrides and keep the upstream base URL a server-owned configuration value.
- Allowlist routes and methods. Validate input, request size and path parameters with shared contracts where possible. Preserve the incoming create idempotency key when delegating through the SDK. Forward only supported request metadata. Map documented statuses and error codes into the browser transport contract.
- Handle a downstream timeout, unavailable service or malformed response with the SDK's documented typed error. Return a safe retry or reconciliation instruction to the browser where applicable. A repeated mutation must preserve any idempotency key required by the public API.
- Log method, route template, status, duration and correlation identifier as permitted by the service logging rules. Keep bearer tokens, session cookies, private connection settings and memory bodies out of logs and error responses.

## Provision local preference keys

This optional Linux utility prepares one `response-style` preference in the `preferences` namespace for each synthetic user, `demo-mira` and `demo-riley`. It needs no bearer, database or running service. It grants no authority and leaves the [dashboard assistant](../../docs/demo.md#enable-the-dashboard-assistant) read-only.

After the [workspace build](../../docs/development.md#install-and-build), run from the repository root. Choose a **new** workspace with no existing preference bindings. Use its exact server-configured workspace ID and one durable, private directory per workspace. Use a canonical absolute path without symlinks or a trailing slash under trusted, stable parents outside the checkout. Use one local filesystem with hard links, atomic directory rename and directory sync. All processes must share this path and owner. Stop administrative changes during provisioning and use.

For a fresh synthetic workspace only, create the directories once. Stop if either directory already exists.

```sh
workspace=Demo.1
directory="$HOME/demo-preferences"
mkdir -m 700 "$directory" &&
  mkdir -m 700 "$directory/fresh-$workspace" &&
  pin=$(node demo/server/dist/preference-keys-cli.js provision "$directory" "$workspace")
```

The command exits after printing a SHA-256 digest, captured in `pin` above. Preserve this original pin in independent trusted host configuration. Keep a private backup of `bound/keys.json` and its workspace association. The file holds opaque keys and no preference text. Treat it as immutable. Never log the file, send it to the browser or give it to the assistant. The host helper `preferenceKey(directory, workspace, pin, userId)` accepts the user ID from the authorized session and checks both entries before returning that user's key.

To verify after a restart, supply the original workspace, directory and saved pin. Expect `verified` and exit status 0.

```sh
node demo/server/dist/preference-keys-cli.js verify "$directory" "$workspace" "$pin"
```

Concurrent initial provisioners read the same winner. If initial setup stops before returning a pin, rerun only the `provision` command against the same intact directory. A crash can leave private temporary files in the root. Keep them out of use. Only `bound/keys.json` is authoritative after publication.

A missing file, changed digest, wrong scope or unsafe permissions cause verification to exit 1. Stop use and restore the original private backup with the same owner, mode 0700 on directories and 0600 on the file. Verify with the independently saved pin. Never recreate the fresh directory, provision a replacement or accept a new pin to recover an existing scope. If the backup or original pin is unavailable, leave the workflow disabled. Run `node --test tests/preference-keys.test.mjs` for concurrent setup, restart, isolation and recovery cases.

## Read the current preference

This optional host route reads the current response style. When the assistant, its reader and the preference resolver are configured, session creation and refresh include `preference: true` to show [Check response style](../../docs/demo.md#check-response-style). The flag controls visibility only. The host authorizes each read. These settings alone grant no confirmation or write action. The generic dashboard proxy excludes both assistant service routes. An authenticated, CSRF-protected POST to either proxy path returns `404` without calling Memory. Leave all preference settings unset to keep the route disabled. Use only a synthetic workspace on the development service with schema 27.

1. [Enable the dashboard assistant](../../docs/demo.md#enable-the-dashboard-assistant) and [provision local preference keys](#provision-local-preference-keys). Verify the workspace and saved pin before starting the host.
2. In the service [credential file](../../docs/operations.md#rotate-bearers-with-a-credential-file), configure two separate `assistant_writer` credentials for namespace `preferences`, one bound to `demo-mira` and one to `demo-riley`. These credentials also authorize writes at the service. Keep them private to the backend. Confirm that both, the assistant reader and the dashboard writer belong to the **same workspace**. The host trusts this operator mapping and cannot infer workspace from a bearer.
3. Set `DEMO_PREFERENCE_DIRECTORY`, `DEMO_PREFERENCE_WORKSPACE` and `DEMO_PREFERENCE_PIN` from the original provisioning record. Inject the two bearers privately as `DEMO_PREFERENCE_MIRA_API_KEY` and `DEMO_PREFERENCE_RILEY_API_KEY`. All four service credentials must be distinct. Restart the host with `npm run demo:dev:server`. Incomplete settings, a bad pin or a missing mapping stop startup.
4. From the configured frontend origin, sign in and choose **Check response style**. The dashboard sends `POST /api/demo/assistant/preference` with the session cookie, current `X-Memory-CSRF` token and exactly `{}` as JSON without query parameters. A fresh key returns `{"state":"absent"}`. A retired key returns `{"state":"retired"}` and cannot be reused. A live key returns only `state`, `id`, `revision` and `text` after both reads agree on the scoped record.

The host checks the pinned mapping for each lookup. A changed or missing live revision or an unsupported resolver route returns `404`. Only a successful `absent` result indicates an unallocated key. Check the service version and repeat the review from the current session. A failed mapping check, denied credential or malformed service response returns `503`. Verify credentials and restore the original mapping before retrying. The host never falls back to the dashboard writer. Switching identities or signing out discards pending results. Run `npm run test:demo` after building to check both subjects and failure paths. Stop the host with Ctrl+C and unset all preference settings before disabling the assistant.

## Prepare and cancel a response style review

The optional host routes prepare one proposed change for the current synthetic user. When the host also has both principal settings, session creation and refresh include `preferenceReview: true` to show [Prepare review](../../docs/demo.md#prepare-a-response-style-review). The flag controls visibility only. Preparation and cancellation never send a change to Memory. Leave `DEMO_PREFERENCE_CONFIRM` and `DEMO_PREFERENCE_DELETE_CONFIRM` unset for this walkthrough.

1. Configure [preference reads](#read-the-current-preference). In the host environment, also set `DEMO_PREFERENCE_MIRA_PRINCIPAL_ID` and `DEMO_PREFERENCE_RILEY_PRINCIPAL_ID` to the respective `principal_id` values from the two service credential entries. Verify both assignments yourself. The resolver returns no principal or workspace, so the host trusts these settings. Supplying only one ID or an invalid ID stops startup. Leave both unset to keep only the read route.
2. Restart with `npm run demo:dev:server`. Use the configured origin and an active session as above. Send both requests as JSON with the current session cookie and `X-Memory-CSRF` and no query parameters.
3. Send `POST /api/demo/assistant/preference/prepare` with only `{"text":"Use short paragraphs."}`. The response contains `current` in the read format, the exact proposed `text`, a random `handle` and the UTC deadline `expires_at`. Only a verified unused key can show `{"state":"absent"}`. A live result includes the current text, ID and revision. Keep the handle private and out of URLs, logs and persistent browser storage.
4. Send `POST /api/demo/assistant/preference/cancel` with only `{"handle":"<returned UUID>"}` in the same session. Expect 204, then 404 on a repeat. A successful preparation or cancellation leaves the saved response style unchanged.

One review can exist per session. A valid new preparation supersedes the previous one even if the new lookup fails. The host discards the review on cancellation, sign-out, identity change, restart or expiry after five minutes or at session end, whichever comes first. Restart the host when changing the credential mapping. For synthetic loopback checks, run `npm run test:demo` after building. Stop the host with Ctrl+C and unset both confirmation settings and both principal settings to disable preparation.

An invalid request returns 400. The full [reviewed payload](../../docs/decisions/0003-reviewed-assistant-writes.md#http-v1-resolution-and-apply) must also fit the service body limit or preparation returns 413. A retired key, stale target, superseded request or unavailable handle returns 404. Check the preference again. For a 409, check the error code. Edit an `unchanged` proposal. For `source_review_required`, check **Source reference at creation** in **Memory details** and use [Inspect evidence](../../docs/demo.md#inspect-a-match) on the matching assistant result for evidence IDs. The ordinary editor can clear those IDs. If you cannot verify the sources, consult the operator before editing. The same guidance applies if confirmation or reconciliation returns this conflict. For `preference_pending`, resolve the earlier [save](#confirm-a-reviewed-response-style) or [deletion](#confirm-and-recover-a-deletion) before preparing another review. A failed mapping or service read cannot establish absence. Resolve any 503 as for preference reads before preparing again.

## Preview response style deletion

Configure [review preparation](#prepare-and-cancel-a-response-style-review). Session creation and refresh then include `preferenceDeletePreview: true` to show the [dashboard preview](../../docs/demo.md#preview-response-style-deletion). Confirmation can stay disabled. The host checks every request independently of this flag. Use **Check response style** to obtain a live ID and revision. From the configured origin, send `POST /api/demo/assistant/preference/preview-delete` with the same session cookie, current `X-Memory-CSRF` token, no query parameters and only `{"id":"<record UUID>","revision":"<revision UUID>"}` as JSON.

The host resolves the session's key again and verifies the record with the separate reader. Expect 200 with only `id`, `revision`, `text` and `warning`. Deleting the response style would remove the live text, evidence and retained history and permanently retire the key. A preview leaves existing reviews intact, issues no handle and cannot authorize a deletion. It does not reserve the revision or check history holds. The [service](../../docs/api.md#apply-a-reviewed-preference) enforces those guards at write time.

A missing, retired or changed target returns 404. Check the preference again. For a 503, verify the pinned mapping and reader and resolver credentials as for [preference reads](#read-the-current-preference).

## Prepare and cancel a deletion review

Use this host API to review a possible deletion in a private demo session. With review preparation enabled, session creation and refresh include `preferenceDeleteReview: true` so the [dashboard](../../docs/demo.md#prepare-and-cancel-a-deletion-review) can prepare and cancel a review after preview. The host checks each request independently of the visibility flag. Leave `DEMO_PREFERENCE_DELETE_CONFIRM` unset to allow only review and cancellation of deletions. Enabling saves alone grants no deletion access through this workflow.

1. Enable [review preparation](#prepare-and-cancel-a-response-style-review) and check a saved synthetic response style. From the configured origin, send `POST /api/demo/assistant/preference/prepare-delete` with the session cookie, current `X-Memory-CSRF`, no query parameters and only `{"id":"<record UUID>","revision":"<revision UUID>"}` as JSON.
2. Expect 200 with `action` set to `delete`, the live `current` record (state, ID, revision and text), a `warning`, a private `handle` and the UTC deadline `expires_at`. Compare the text and revision. Deletion would remove the text, evidence and retained history and permanently retire the key. The review neither checks holds nor reserves the revision.
3. Send `POST /api/demo/assistant/preference/cancel` with the same session protections and only `{"handle":"<returned UUID>"}`. Expect 204, then 404 on a repeat. Check the response style again to verify it remains intact. Keep the handle out of logs, URLs and persistent storage.

A valid request to prepare either kind of review replaces the previous review in that session, even if the lookup fails. A preview leaves it intact. A pending or unresolved confirmation blocks preparation with 409 `preference_pending`. A changed, absent or retired target returns 404. Check the current response style again. For a 503, check the pinned mapping and credentials. Reviews end after five minutes or sooner on session loss or host restart. The save routes `/confirm` and `/reconcile` always return 404 for a deletion handle.

## Confirm a reviewed response style

This optional host API can **save or correct the synthetic user's response style** on the development service. With all dependencies configured, session creation and refresh include `preferenceConfirm: true` to show [dashboard confirmation](../../docs/demo.md#confirm-and-recover-a-response-style). This flag only controls visibility. The host enforces authorization for both routes. The graph and MCP reader cannot call it. The demo trusts local users to select an alias, so use a private loopback environment and disposable data. Never enable this as production authentication.

1. Configure [review preparation](#prepare-and-cancel-a-response-style-review), verify the credential assignments and set `DEMO_PREFERENCE_CONFIRM=true` before starting the host. Any other supplied value or missing review configuration stops startup. Leave the setting unset to disable both routes.
2. In the active session, prepare a proposal as above. Check the user, exact proposed text, current text and revision or verified absence, and deadline. If anything differs, cancel. For explicit approval, send `POST /api/demo/assistant/preference/confirm` with only `{"handle":"<returned UUID>"}`. Use the configured origin, session cookie, current `X-Memory-CSRF` and JSON without query parameters for both routes.
3. Expect HTTP 200 with the [receipt](../../docs/api.md#apply-a-reviewed-preference) containing `outcome` (`created` or `corrected`), `id`, `revision` and `sequence`. Check the current preference separately. A receipt describes the committed change even if someone edited it later. The host consumes confirmation once. A second confirmation, expired review, cancelled handle or another session's handle returns 404. A stale revision or competing creation returns 409. Read again before preparing a new change.
4. If the reply is lost or the host returns 503 `outcome_unknown`, keep the handle and use **only** `POST /api/demo/assistant/preference/reconcile` with the same JSON and session. The host returns a cached successful receipt or retries the exact saved request and request key after checking the pinned scope. A retry can still **apply** an uncommitted change before the deadline. After expiry the service can recover a prior receipt but cannot newly apply the review. There is no automatic retry.

While sending or unresolved, the host blocks new preparation with 409 `preference_pending`. Wait for an in-flight request before reconciling. A denied retry or malformed reply leaves the outcome uncertain. Restore access and reconcile in the same session. An authorized `review_expired` conflict ends recovery. The host keeps only the latest dispatch per session. Success drops the submitted text and request key. A later dispatch replaces the cached receipt. A 404 on reconciliation means the result is unavailable and cannot establish whether the change committed.

Signing out, switching users, session expiry or host restart ends recovery. It cannot recall an already dispatched write. If the session or handle is gone, check the current preference and reconcile with the operator before any new approval. Never create a new request to retry an uncertain write. Stop with Ctrl+C and unset `DEMO_PREFERENCE_CONFIRM` to disable saves and corrections. Run `npm run test:demo` after building to exercise both users and the recovery paths.

## Confirm and recover a deletion

Use only a private loopback demo with disposable data. The alias selector trusts local users. **Deletion removes the saved text, evidence and retained history and permanently retires this preference key.** Neither the dashboard preview nor the graph can approve it.

1. Start with a [saved synthetic response style](#confirm-a-reviewed-response-style). Keep [review preparation](#prepare-and-cancel-a-response-style-review) configured. Stop the host with Ctrl+C, set `DEMO_PREFERENCE_DELETE_CONFIRM=true`, restart with `npm run demo:dev:server` and sign in again. Any other supplied value or incomplete review configuration stops startup. The save setting `DEMO_PREFERENCE_CONFIRM` is independent and may be unset.
2. [Prepare a deletion review](#prepare-and-cancel-a-deletion-review). Verify the signed-in alias, action, text, ID, revision, warning and deadline. Cancel if anything differs. To approve, send `POST /api/demo/assistant/preference/confirm-delete` once. Use only `{"handle":"<returned UUID>"}` as JSON from the configured origin with the session cookie, current `X-Memory-CSRF` and no query parameters.
3. Expect 200 with `outcome` set to `deleted`, the removed `id` and `revision`, and the audit `sequence`. A fresh preference lookup should report `retired`. A cancelled, expired, already consumed or wrong-session handle returns 404. A stale revision returns 409 `revision_conflict`. Check the latest value before reviewing again. For 409 `history_hold`, leave the record intact and consult the operator.
4. After a lost reply or 503 `outcome_unknown`, keep the handle and send **only** `POST /api/demo/assistant/preference/reconcile-delete` with the same body and session protections. The host rechecks scope and returns the cached receipt or retries the identical request with the original key. This can still **delete** the record before the deadline. After expiry only an existing receipt can succeed. A stale revision ends recovery. A `review_expired` conflict ends recovery only if the retry started at or after the host deadline.

A retry can reach the service ahead of a delayed original request. A hold can lift, and an early expiry response can mean that the service clock is behind. In either case the host returns 503 `outcome_unknown`. Keep the same handle and consult the operator. Reconcile again after the deadline to check for a committed receipt.

A pending or uncertain dispatch blocks both kinds of preparation. Wait for an in-flight request to finish. After denied recovery or an invalid reply, restore access and reconcile in the same session. A later dispatch replaces the cached receipt. A missing handle, 404 on recovery, session loss or host restart leaves no proof of the outcome. Check with the operator before any new approval. Never start a new review to retry an uncertain deletion. Stop the host with Ctrl+C and unset `DEMO_PREFERENCE_DELETE_CONFIRM` to disable both deletion routes. Run `npm run test:demo` after building to verify isolation and recovery.

## Acceptance

- One checkout can build and start the host using the public server-side SDK entry alone. A package-boundary test rejects private runtime and persistence imports.
- An unauthenticated browser cannot use a memory route. A tampered or stale session cannot resolve to an identity. Repeated session switching preserves correct identity.
- A browser request claiming Riley's identity within a Mira session is rejected. Mira cannot fetch, modify or delete a Riley record by guessing its ID.
- The BFF transmits the service's stable failure code and request identifier through the allowed response path. Neither the response nor error logs contain upstream credentials or private stack traces.
- A readiness check observes upstream unavailability without echoing the private URL or credential. Restoring the service allows a read without cycling the browser.
- Host process restart followed by a fresh session resolves the same identity and brings back the same records from the retained database.
