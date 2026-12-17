# TypeScript SDK

The SDK exposes a trusted Node client and a same-origin browser transport. It uses Node.js 24, native ESM and TypeScript 5.9.3. The React integration uses React 18 as a peer. Install the locally packed archives for source verification.

## Integration paths

| Application | Public entry | Credential |
| --- | --- | --- |
| Node application, worker, or server action | `@lucidllm/memory` | Service Bearer key from backend secret configuration. |
| Browser with an application backend | `@lucidllm/memory/browser` | Existing same-origin application session and host CSRF mechanism. |
| React 18 application | `@lucidllm/memory-react` plus the browser client | Same as the framework-independent browser path. |
| Custom self-hosted network service | `@lucidllm/memory-server` | Host-owned service configuration and PostgreSQL connection. |

After a registry release, a backend installs the client with `npm install @lucidllm/memory`. The React integration adds `@lucidllm/memory-react` and a compatible React peer. During development install the packed artifacts listed by the release checks. The published client includes its runtime contract dependency transitively. The React layer is optional. Plain Node and React examples exercise separate install paths. The Express dashboard BFF connects to the memory host through the public server-side SDK and serves a browser-safe route.

## Node client

Import `createMemoryClient({ baseUrl, apiKey, fetch?, timeoutMs? })` from `@lucidllm/memory`. Accept a service origin with an optional documented deployment path, and append the API paths predictably. Loopback hosts `localhost`, `127.0.0.1` and `[::1]` may use HTTP. Remote endpoints require HTTPS. A deployment prefix uses ordinary ASCII path segments such as `/memory`. Reject credentials embedded in URLs, query/hash fragments on the base URL, and incompatible input before dispatch. Resolve only documented operation paths and encode every path segment and query parameter. Leave ownership of a caller-provided fetch implementation with its caller.

Construction validates configuration without making a network call. The factory preserves caller cancellation, sets bounded deadlines, and produces no global state, service discovery, or background work. Every protected v1 memory operation takes an explicit application `userId`. The service derives the workspace from the service credential. The application must authorize the user identifier before invoking the client.

| Method | Inputs | Return |
| --- | --- | --- |
| `health(options?)` | Deadline and abort options. | Typed process liveness response. |
| `ready(options?)` | Deadline and abort options. | Typed service readiness response. |
| `resolveAssistantKey(input, options?)` | Node only. `userId`, `namespace` and lowercase UUIDv4 `key` with an `assistant_writer` credential. | [`AssistantResolveResult`](api.md#resolve-an-assistant-key) with state `absent`, `retired` or `live`. |
| `applyAssistantWrite(input, options?)` | Node only. [Reviewed change](#apply-a-reviewed-preference) with an explicit `idempotencyKey` in the input. | `AssistantApplyReceipt` with outcome, ID, revision and decimal sequence string. |
| `getAuditEventRange(input, options?)` | Explicit `userId`, exclusive `startSequence` and inclusive `endSequence` as decimal strings and a subject-bound auditor bearer. | Ordered `AuditEvent[]` with header fields, approval digest and content-free effects. [HTTP contract](api.md#read-a-bounded-audit-event-range) |
| `getAuditEventHeader(input, options?)` | Explicit `userId`, `sequence` as a positive decimal string and a subject-bound auditor bearer on the client. | `AuditEventHeader` with scope, occurrence time, mutation principal, operation and hashes. [HTTP contract](api.md#read-one-audit-event-header) |
| `add(input, options?)` | Explicit `userId`, `text` and optional `metadata`, `sourceRef` and `evidenceRefs`. An optional `idempotencyKey` resides in request options. | Accepted `{ id, createdAt }` receipt or a replay of it. |
| `list(input, options?)` | Explicit `userId` and optional `limit` and `cursor`. | `{ items, nextCursor }` page. Treat the continuation as opaque. |
| `search(input, options?)` | Explicit `userId`, `query`, optional `limit`, `sourceRef`, `createdFrom`, `metadataEquals` and `explain`. | Ordered `items` and an optional `explanation`. |
| `previewConsolidation(input, options?)` | Explicit `userId`, `keepId` and `removeId`. | Reviewed IDs, revisions, source evidence, and proposed replacement. |
| `pruneHistory(input, options?)` | Trusted Node client with an admin bearer. Explicit `userId` and caller-supplied `idempotencyKey`. | `HistoryPruneReceipt` with the original `prunedCount`. |
| `setHistoryHold(input, options?)` | Trusted Node client with an admin bearer. Explicit `userId`, boolean `held` and caller-supplied `idempotencyKey`. | `HistoryHoldReceipt` with the original `held` state. [HTTP contract](api.md#set-or-release-a-history-hold) |
| `applyRetention(input, options?)` | Explicit `userId`, `createdThrough`, selected `items` with `id` and `revision`, and optional `sourceRef` and `metadataEquals`. | `RetentionApplyReceipt` with sorted `deletedIds`. |
| `lookupEvidence(input, options?)` | Explicit `userId`, exact `evidenceRef`, optional scan `limit` and `cursor`. | `EvidenceLookupPage` with IDs, current revisions, membership flags and `nextCursor`. |
| `previewEvidenceWithdrawal(input, options?)` | Explicit `userId` and exact `evidenceRef`. | `EvidenceWithdrawalPreview` with the complete reviewed set, proposed actions, retained-revision counts and an opaque `reviewToken`. |
| `applyEvidenceWithdrawal(input, options?)` | Explicit `userId`, exact `evidenceRef`, all reviewed `items` as `{id, revision}` pairs and the preview's `reviewToken`. | `EvidenceWithdrawalReceipt` with `deletedIds` and `keptIds`. |
| `refreshProfile(input, options?)` | `userId` and ordered `keys`. | `DerivedProfile` with typed attributes and their current revision evidence. |
| `previewRetention(input, options?)` | Explicit `userId`, `createdThrough`, optional `limit`, `sourceRef` and `metadataEquals`. | `RetentionPreview` with IDs, revisions, creation times and `hasMore`. |
| `decideConsolidation(input, options?)` | `userId`, `keepId`, `removeId`, `keepRevision`, `removeRevision` and `decision` (`"approve"` or `"reject"`). | Content-free `{ keepId, removeId, keepRevision, decision }` receipt. |
| `get(input, options?)` | Explicit `userId` and memory `id`. | Typed memory. |
| `previous(input, options?)` | Explicit `userId` and memory `id`. | Current revision and one retained previous version or `null`. |
| `history(input, options?)` | Explicit `userId` and memory `id`. | Current revision and up to five predecessors, newest first. |
| `update(input, options?)` | Explicit `userId`, memory `id`, and a `patch` object containing `text` or `metadata` or both. Omitted fields stay intact and supplied metadata replaces the full object. Pass optional `ifRevision` with the inspected record's `revision` to guard the edit. | Updated typed memory. |
| `delete(input, options?)` | Explicit `userId` and memory `id`. | `void` after successful response validation. |

REST paths, exact field names, defaults and status behavior are defined in [the API reference](api.md). Tests must demonstrate identical scope selection and visible results through both SDK and direct HTTP on a live local service.

Runtime encoding and decoding uses an explicit mapping layer for SDK DTOs. Map `userId` to `user_id` and map other compound wire keys deliberately. A typed memory exposes `id`, `userId`, `text`, `metadata`, `createdAt`, and `updatedAt`. It includes the optional `sourceRef` when the service supplies it. Use the same value on a create replay. A create request with `sourceRef` needs E01 or later. Use `client.search({ userId, query, sourceRef })` on E04 or later for exact, case-sensitive filtering. On E09 or later, pass `createdFrom` as an exact UTC millisecond string such as `2026-04-01T12:00:00.001Z` to include memories created at or after that instant. It combines with `sourceRef`. Earlier services return a validation error for the new field. Calls that omit it keep the established request shape. On E11 or later, use `metadataEquals: { key: "Ticket.Label", value: "ready" }` in `search` for exact top-level JSON string filtering. The public `MetadataEquals` type is available from both client entry points. An empty string is an exact value. When present, `revision` is the current opaque edit token. Older responses may omit it. Keep arbitrary metadata keys untouched. Use RFC 3339 timestamp strings in the TypeScript model and leave localization to the application. Use TS types that express omission with optional properties and tighten compile-time checking around optional keys. Add request options only when the service specifies their effect.

Create the direct Node client with the auditor bearer to inspect an authorized range. Use the [raw HTTP capture](operations.md#share-an-anchored-mutation-range-with-an-auditor) when preparing the offline evidence file.

```ts
const events = await auditorClient.getAuditEventRange({ userId: "example-user", startSequence: "0", endSequence: "3" });
```

## Resolve an assistant key

On the development service with schema 27, use a separate Node client configured for the exact user and namespace. The browser client omits this method. The SDK sends one request, rejects extra response fields and propagates an unsupported route as an error.

```ts
const result = await assistantClient.resolveAssistantKey({ userId, namespace: "preferences", key });
if (result.state === "live") {
  const { id, revision } = result;
  // Check both values against a separately authorized read before review.
}
```

## Apply a reviewed preference

Use the development SDK and a schema 27 service that supports [apply](api.md#apply-a-reviewed-preference). The Node factory returns `MemoryAssistantWriteClient`, which extends `MemoryAssistantClient`. The browser client exposes neither assistant method. Keep the dedicated writer credential in the trusted host.

After [explicit confirmation](decisions/0003-reviewed-assistant-writes.md#who-can-approve-a-change), dispatch the saved `AssistantApplyInput`. For a correction, the saved fields look like this.

```ts
const receipt = await assistantClient.applyAssistantWrite({
  userId, namespace: "preferences", key, actor, expiresAt, idempotencyKey,
  action: "put", expected: { id, revision }, text,
});
```

Use the stable logical `key` and a separate fresh request key per review. Save the expiry as a UTC string with milliseconds ending in `Z`. To create, use `expected: "absent"` with a put. To delete, use `action: "delete"` with the exact ID and revision and omit `text`.

The SDK makes one attempt and checks the receipt against the action and guard. A timeout, lost reply, cancellation after dispatch, invalid receipt or 5xx leaves the outcome uncertain. [Recover](decisions/0003-reviewed-assistant-writes.md#transaction-and-recovery) only with current authority in the same session and the exact saved input, including the request key and expiry. An expired review can still recover a committed receipt. An older service may return 404. Never fall back to ordinary memory writes.

## Explain a search

Use `client.search({ userId, query, explain: true })` on E06 or later. A successful explained result includes `explanation` with `mode: "lexical"`, `matchedOn: "live_text"` and the boolean `sourceFilterApplied`. The descriptor is the same for every returned item and describes the search even when the result is empty. Omitting the flag or setting it to false leaves the established request and result shapes intact. A missing, malformed or inconsistent descriptor on an explained response produces a response error with normal correlation. An older service's validation error surfaces after one request.

## Discover exact duplicate candidates

The Node and same-origin browser factories expose `discoverConsolidationCandidates({ userId })`. The result includes `groups` of matching IDs, `scannedCount` and `truncated`. Pass two IDs to `previewConsolidation` to inspect current revisions and evidence before deciding. When `truncated` is true, use scoped list pages to audit older records. [HTTP behavior](api.md#discover-exact-duplicate-candidates).

## Preview exact duplicates

Call `client.previewConsolidation({ userId, keepId, removeId })` to inspect two exact duplicates before deciding what to do. The result contains `keep`, `remove`, and `replacement`. Each reviewed record carries its current revision and optional source and evidence. The replacement includes the proposed text, metadata and combined evidence. The Node and same-origin browser factories expose the method. A browser host must forward the [preview route](api.md#preview-exact-duplicate-consolidation) under its authenticated user. The included demo proxy has that route.

The read-only preview makes one request. A failed comparison yields `409 consolidation_conflict`. A missing or inaccessible candidate yields `404 not_found`. A result with IDs assigned to the wrong roles yields a response error. See the [runnable example](../examples/plain/README.md#preview-exact-duplicates).

## Decide on the reviewed duplicate

Call `client.decideConsolidation` after reviewing the preview. Pass the reviewed IDs and revisions and choose `"approve"` or `"reject"` explicitly. For an ambiguous result, repeat the identical request to retrieve the durable receipt. A stale review returns `409 revision_conflict`. An opposite decision for the same reviewed pair returns `409 consolidation_conflict`. Approval leaves the survivor’s new revision in `keepRevision` and exposes `consolidatedFrom` on the survivor’s replaced revision in `history`.

Both client factories expose the method. A same-origin host forwards the [decision route](api.md#approve-or-reject-a-consolidation) under its authenticated user and CSRF policy. The included demo proxy supports it. Use [the runnable example](../examples/plain/README.md#preview-exact-duplicates) to review, approve and explicitly replay a synthetic consolidation.

## Preview scoped retention

Pass `cursor: null` to start paging. Pass the returned `nextCursor` string with the same authorized scope, cutoff and filters to advance. Stop when `nextCursor` is null. Omit `cursor` for the original single-batch response, which omits `nextCursor`. [Pagination contract](api.md#continue-a-retention-review).

Both client factories expose `previewRetention({ userId, createdThrough, limit, sourceRef, metadataEquals })`. Pass an inclusive UTC millisecond cutoff. Each item in `RetentionPreview` exposes `id`, `revision` and `createdAt`. Use `hasMore` to tell whether additional records meet the filter. To approve selected records, call `applyRetention({ userId, createdThrough, items, sourceRef, metadataEquals })` with their `{ id, revision }` pairs. Both factories expose this method on a schema-10 service. It checks the entire batch and returns sorted `deletedIds`. Repeating the same reviewed pairs within the same scope replays the receipt. The [HTTP contract](api.md#apply-reviewed-retention) describes conflicts. The demo host applies its session and CSRF policy to both operations. See the [Node example](../examples/plain/README.md#preview-scoped-retention).

## Manage a scoped history hold

Call `client.setHistoryHold({ userId, held: true, idempotencyKey })` with an admin credential in your trusted Node application. Use `held: false` and a new key for a release. The application stores the key with the instruction and reuses the original input to recover a lost response. The receipt describes that instruction even after later changes. [Operator procedure](operations.md#set-or-release-a-scoped-history-hold)

## Prune expired history

Call `await client.pruneHistory({ userId, idempotencyKey })` from a trusted Node application with an admin credential and schema revision 24 or later. The `prunedCount` is the number of predecessors removed by the original batch. Retry with the same explicit key and user ID after a lost response. Use a fresh key for each new batch. [Pruning API](api.md#prune-expired-history)

## Erase a reviewed memory

With a schema-25 or newer service and an admin credential in a trusted Node application, call `await client.eraseMemory({ userId, id, ifRevision, idempotencyKey })` with the reviewed live revision. The method returns no value. Reuse all four values after a lost response. [Erasure API](api.md#erase-a-reviewed-memory)

## Refresh a derived profile

Call `client.refreshProfile({ userId, keys: ["meeting_format", "send_digest"] })` through either factory. `DerivedProfile.attributes` follows the requested key order for attributes with live evidence. Each item's `evidence` has `id`, `revision`, optional `sourceRef` and optional `evidenceRefs`, typed as `RevisionEvidence`. The browser host applies its session and CSRF policy. Call again after changing the contributing memories. See the [HTTP contract](api.md#refresh-a-derived-profile) and the [runnable Node example](../examples/plain/README.md#refresh-a-derived-profile).

## Guard an edit

```ts
const memory = await client.get({ userId, id });
if (memory.revision) {
  const changed = await client.update({
    userId, id, patch: { text: "A reviewed fact.", ifRevision: memory.revision },
  });
  console.log(changed.revision);
}
```

On an enabled service, `client.get({ userId, id, asOf })` reads the retained revision at a UTC instant with millisecond precision, for example `"2026-01-02T03:04:05.678Z"`. Handle `404 not_found` when the time is outside available coverage. A browser host must explicitly authorize and forward this parameter. [Point-in-time API](api.md#read-one-memory-at-a-point-in-time)

A stale guarded write reports `MemoryApiError` with status 409 and code `revision_conflict`. Read the latest record and let the caller decide how to reconcile the draft. This applies to the Node and browser clients. Older servers reject the supplied guard.

## Inspect several revisions

Call `client.update({ userId, id, patch: { text, ifRevision, retainHistory: true } })` with the current revision. Call `client.history({ userId, id })` to get `{ currentRevision, items }`. History items include optional `changeReason`. To attach a correction reason, set `changeReason` alongside `retainHistory: true` and the current `ifRevision`. The item for the replaced revision carries that reason. Compare a saved snapshot with the live record before using its values in another guarded update. The Node and same-origin browser factories expose `history`. The browser host must expose the scoped route. Custom clients may implement the optional `MemoryClient.history` method.

See the [history contract](api.md#bounded-revision-history) for the cap, flag combinations, reset behavior and compatibility.

### Recover a retained revision

Use the snapshot's `text`, `metadata` and `evidenceRefs ?? []` as values for a new `update`. Set `ifRevision` to the reviewed live revision, which should match `history.currentRevision`, and set `retainHistory: true` to keep the state you replace. The saved record receives a new revision. See the [runnable Node example](../examples/plain/README.md#inspect-an-opt-in-revision-history) and [recovery rules](api.md#recover-retained-values).

### Trace a revision to its evidence

Pass `evidenceRefs: ["Ticket.42", "Message.13"]` on add. Read the optional list on the live result or on a retained snapshot from `previous` or `history`. On update, supply the current `ifRevision` and the complete evidence list for the new revision. To clear evidence, pass `evidenceRefs: []`. Retention flags keep the old evidence alongside the snapshot. See the [evidence contract](api.md#revision-evidence).

Call `client.lookupEvidence({ userId, evidenceRef, limit, cursor })` through either client factory. Omit `cursor` to start and follow `nextCursor` until it is null, including across empty pages. Use the same evidence ID and user when continuing. Each matching item gives `id`, `currentRevision`, `live` and `retained`. The browser host forwards [the lookup route](api.md#find-records-that-reference-a-revoked-evidence-id) using its session and CSRF policy.

### Review and withdraw an evidence ID

Use `client.previewEvidenceWithdrawal({ userId, evidenceRef })` in a trusted host running against schema 11 or later. Review each item's `action`, `remainingEvidenceRefs`, `retainedRemoved` and `retainedUpdated`. Read live details with the same scope if the reviewer needs context, and check each revision against the preview. When the reviewer approves, call `client.applyEvidenceWithdrawal({ userId, evidenceRef, items, reviewToken: preview.reviewToken })` using all the preview's `{id, revision}` pairs.

On schema 12, the trusted host may include `actor: "operator:reviewer-17"` in the approval. Omit it when calling an older service. The SDK sends one approval attempt. On an interrupted response, repeat the original approval including its review token to retrieve the receipt. A `409 evidence_withdrawal_conflict` requires a fresh preview and review. Verify the outcome with fresh `lookupEvidence`, `search` and `refreshProfile` requests. [HTTP contract](api.md#preview-and-apply-an-evidence-withdrawal) · [Runnable example](../examples/plain/README.md#preview-and-verify-an-evidence-withdrawal)

## Inspect a previous version

Use `retainPrevious: true` in the same patch as `ifRevision` to keep its predecessor. Call `client.previous({ userId, id })` to read it and compare `currentRevision` to the revision displayed in the editor. The Node and browser factory types expose this method. For a custom `MemoryClient` supplied by an application, check whether it implements `previous` before invoking it.

## Errors, deadlines and requests

Expose `MemoryApiError` for expected failures. Preserve HTTP status, stable wire code and request ID from a validated response. The SDK derives any retryable classification locally from its documented transport policy. Preserve a typed cause category for network, response validation, cancellation, and timeout, including when no HTTP response was received. Unfamiliar but well-formed server error codes are available to callers as strings. A failed decoding attempt reports a bounded, sanitized diagnostic with no raw secret, memory text, response dump, or metadata. Let callers obtain a request ID to match service logs.

Each operation sends one attempt. The default deadline is 10 seconds. `timeoutMs` accepts 1 through 120,000 milliseconds at construction or per request. The budget includes reading the response body, and `signal` cancels the request. A `retryable` error identifies a transient read outcome an application may retry explicitly. Send an `Idempotency-Key` on every add. When the application omits the option, generate one key once for that call. Replay of an add requires the exact logical request and the same key. Callers that need a retry after an unknown write outcome should supply and persist their own key before the original call. A new add call without an explicit key creates a new key. PATCH and DELETE receive one attempt by default. Every HTTP redirect fails before following it. The bearer is added only to protected routes. Supply a trusted fetch implementation that respects the request options if you inject one. Never retry validation, authentication, authorization, missing-resource, key-conflict, or caller-cancelled outcomes.

## Browser host client and React

The `@lucidllm/memory/browser` entry exports `createHostMemoryClient({ basePath, fetch?, timeoutMs?, csrfToken? })`. It accepts a same-origin relative path such as `/api/memory`, uses same-origin fetch mode and sends same-origin application cookies, and has no option for a service API key. Reject absolute and protocol-relative URLs or path forms resolving outside the host prefix. Give `csrfToken` a callback that reads the current host-supplied token. The client sends it as `X-Memory-CSRF` on non-GET routes. The host validates its CSRF policy and derives the actor from the session. A browser-selected user value, if the host accepts one as an expected scope assertion, is checked after host authentication. The BFF obtains the final user ID from its host auth policy and supplies it to the upstream server-side SDK.

The application creates and owns its browser client, and the provider receives that instance. With React StrictMode, duplicate development mounts or effect redraws must stay safe. Pass the browser client to `MemoryProvider`. Set `sessionKey` to a value that changes whenever the host session changes. `useMemoryClient()` retrieves the client. `useMemorySearch({ userId, query, limit?, sourceRef?, createdFrom?, metadataEquals?, explain? }, { enabled? })` exposes idle, loading, empty, success, error and cancelled states and a `cancel()` action. The application controls view state, routing, CSS, and any authorized user selector. Support empty, loading, successful, failed, and cancelled states, including an older search completing after a newer one. Cancellation and stale-result suppression apply across unmount and changes to the query, source filter, creation cutoff, metadata filter, explanation setting or session. The completed result carries its validated explanation when requested. React is a peer dependency and production browser builds enforce the absence of service credentials and Node-only imports.

## Call the local service

```ts
import { createMemoryClient } from "@lucidllm/memory";

const client = createMemoryClient({
  baseUrl: process.env.MEMORY_BASE_URL ?? "http://127.0.0.1:8787",
  apiKey: process.env.MEMORY_API_KEY!,
});
const userId = "demo-user";
const receipt = await client.add(
  { userId, text: "A synthetic meeting preference.", sourceRef: "Notebook.Page-12" },
  { idempotencyKey: "local-sdk-smoke-1" },
);
const record = await client.get({ userId, id: receipt.id });
```

## Build and release

Develop via a single root npm lockfile and explicit topological builds. Declare ESM exports and TypeScript declarations, with conditional entries only where a real runtime boundary requires one. Preserve dependency direction in [the contracts guide](contracts.md). Build, validate, and pack all public JS packages. Inspect archive allowlists and install the actual archives in a clean temporary consumer with workspace links unavailable. Exercise runtime imports, TypeScript compilation, browser bundling, and the real HTTP example. Test with React 18 in the consumer and ensure the base SDK installs independently of React and PostgreSQL. Publish only through the project release procedure once package names, ownership, versions, and license material are confirmed.

## Semantic retrieval

Get the live revision and call `client.indexMemory({ userId, id, ifRevision })`. Then call `client.search({ userId, query, mode: "semantic", explain: true })`. The search returns ordinary memory records and an optional `live_embedding` explanation. Both client factories and `useMemorySearch` support the semantic search mode. The demo host handles indexing and search using its established session and CSRF policy.

Call `client.semanticIndexCoverage({ userId })` through either factory for `{ scannedCount, indexedCount, truncated }`. This read uses the database and the configured embedding identity. It works during a provider outage and reports up to 4,096 live records. Call `client.filteredSemanticIndexCoverage({ userId, sourceRef, createdFrom, metadataEquals })` for a selected group. Each selector is optional. The result adds `matchingCount` and counts compatible projections among those matches. Both SDK factories expose the read. The Express browser host uses its standard session and CSRF checks for the JSON POST. [Coverage contract](api.md#inspect-semantic-index-coverage).

Omit `mode` for lexical search. Both modes accept the same search filters. Indexing uses one revision-guarded request. Retry that revision explicitly if the response is uncertain. The [semantic contract](api.md#optional-semantic-search) defines the limits and errors. Try the [paraphrase example](../examples/plain/README.md#search-a-paraphrase) on an opted-in instance.
