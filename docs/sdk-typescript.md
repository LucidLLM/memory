# TypeScript SDK

The SDK exposes a trusted Node client and a same-origin browser transport. It uses Node.js 24, native ESM and TypeScript 5.9.3. The React integration uses React 18 as a peer. Install the locally packed archives for source verification.

## Integration paths

| Application | Public entry | Credential |
| --- | --- | --- |
| Node application, worker, or server action | `@lucidnodes/memory` | Service Bearer key from backend secret configuration. |
| Browser with an application backend | `@lucidnodes/memory/browser` | Existing same-origin application session and host CSRF mechanism. |
| React 18 application | `@lucidnodes/memory-react` plus the browser client | Same as the framework-independent browser path. |
| Custom self-hosted network service | `@lucidnodes/memory-server` | Host-owned service configuration and PostgreSQL connection. |

After a registry release, a backend installs the client with `npm install @lucidnodes/memory`. The React integration adds `@lucidnodes/memory-react` and a compatible React peer. During development install the packed artifacts listed by the release checks. The published client includes its runtime contract dependency transitively. The React layer is optional. Plain Node and React examples exercise separate install paths. The Express dashboard BFF connects to the memory host through the public server-side SDK and serves a browser-safe route.

## Node client

Import `createMemoryClient({ baseUrl, apiKey, fetch?, timeoutMs? })` from `@lucidnodes/memory`. Accept a service origin with an optional documented deployment path, and append the API paths predictably. Loopback hosts `localhost`, `127.0.0.1` and `[::1]` may use HTTP. Remote endpoints require HTTPS. A deployment prefix uses ordinary ASCII path segments such as `/memory`. Reject credentials embedded in URLs, query/hash fragments on the base URL, and incompatible input before dispatch. Resolve only documented operation paths and encode every path segment and query parameter. Leave ownership of a caller-provided fetch implementation with its caller.

Construction validates configuration without making a network call. The factory preserves caller cancellation, sets bounded deadlines, and produces no global state, service discovery, or background work. Every protected v1 memory operation takes an explicit application `userId`. The service derives the workspace from the service credential. The application must authorize the user identifier before invoking the client.

| Method | Inputs | Return |
| --- | --- | --- |
| `health(options?)` | Deadline and abort options. | Typed process liveness response. |
| `ready(options?)` | Deadline and abort options. | Typed service readiness response. |
| `add(input, options?)` | Explicit `userId`, `text` and optional `metadata` and `sourceRef`. An optional `idempotencyKey` resides in request options. | Accepted `{ id, createdAt }` receipt or a replay of it. |
| `list(input, options?)` | Explicit `userId` and optional `limit` and `cursor`. | `{ items, nextCursor }` page. Treat the continuation as opaque. |
| `search(input, options?)` | Explicit `userId`, `query`, optional `limit`, `sourceRef`, `createdFrom`, `metadataEquals` and `explain`. | Ordered `items` and an optional `explanation`. |
| `get(input, options?)` | Explicit `userId` and memory `id`. | Typed memory. |
| `previous(input, options?)` | Explicit `userId` and memory `id`. | Current revision and one retained previous version or `null`. |
| `update(input, options?)` | Explicit `userId`, memory `id`, and a `patch` object containing `text` or `metadata` or both. Omitted fields stay intact and supplied metadata replaces the full object. Pass optional `ifRevision` with the inspected record's `revision` to guard the edit. | Updated typed memory. |
| `delete(input, options?)` | Explicit `userId` and memory `id`. | `void` after successful response validation. |

REST paths, exact field names, defaults and status behavior are defined in [the API reference](api.md). Tests must demonstrate identical scope selection and visible results through both SDK and direct HTTP on a live local service.

Runtime encoding and decoding uses an explicit mapping layer for SDK DTOs. Map `userId` to `user_id` and map other compound wire keys deliberately. A typed memory exposes `id`, `userId`, `text`, `metadata`, `createdAt`, and `updatedAt`. It includes the optional `sourceRef` when the service supplies it. Use the same value on a create replay. A create request with `sourceRef` needs E01 or later. Use `client.search({ userId, query, sourceRef })` on E04 or later for exact, case-sensitive filtering. On E09 or later, pass `createdFrom` as an exact UTC millisecond string such as `2026-04-01T12:00:00.001Z` to include memories created at or after that instant. It combines with `sourceRef`. Earlier services return a validation error for the new field. Calls that omit it keep the established request shape. On E11 or later, use `metadataEquals: { key: "Ticket.Label", value: "ready" }` in `search` for exact top-level JSON string filtering. The public `MetadataEquals` type is available from both client entry points. An empty string is an exact value. When present, `revision` is the current opaque edit token. Older responses may omit it. Keep arbitrary metadata keys untouched. Use RFC 3339 timestamp strings in the TypeScript model and leave localization to the application. Use TS types that express omission with optional properties and tighten compile-time checking around optional keys. Add request options only when the service specifies their effect.

## Explain a search

Use `client.search({ userId, query, explain: true })` on E06 or later. A successful explained result includes `explanation` with `mode: "lexical"`, `matchedOn: "live_text"` and the boolean `sourceFilterApplied`. The descriptor is the same for every returned item and describes the search even when the result is empty. Omitting the flag or setting it to false leaves the established request and result shapes intact. A missing, malformed or inconsistent descriptor on an explained response produces a response error with normal correlation. An older service's validation error surfaces after one request.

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

A stale guarded write reports `MemoryApiError` with status 409 and code `revision_conflict`. Read the latest record and let the caller decide how to reconcile the draft. This applies to the Node and browser clients. Older servers reject the supplied guard.

## Inspect a previous version

Use `retainPrevious: true` in the same patch as `ifRevision` to keep its predecessor. Call `client.previous({ userId, id })` to read it and compare `currentRevision` to the revision displayed in the editor. The Node and browser factory types expose this method. For a custom `MemoryClient` supplied by an application, check whether it implements `previous` before invoking it.

## Errors, deadlines and requests

Expose `MemoryApiError` for expected failures. Preserve HTTP status, stable wire code and request ID from a validated response. The SDK derives any retryable classification locally from its documented transport policy. Preserve a typed cause category for network, response validation, cancellation, and timeout, including when no HTTP response was received. Unfamiliar but well-formed server error codes are available to callers as strings. A failed decoding attempt reports a bounded, sanitized diagnostic with no raw secret, memory text, response dump, or metadata. Let callers obtain a request ID to match service logs.

Each operation sends one attempt. The default deadline is 10 seconds. `timeoutMs` accepts 1 through 120,000 milliseconds at construction or per request. The budget includes reading the response body, and `signal` cancels the request. A `retryable` error identifies a transient read outcome an application may retry explicitly. Send an `Idempotency-Key` on every add. When the application omits the option, generate one key once for that call. Replay of an add requires the exact logical request and the same key. Callers that need a retry after an unknown write outcome should supply and persist their own key before the original call. A new add call without an explicit key creates a new key. PATCH and DELETE receive one attempt by default. Every HTTP redirect fails before following it. The bearer is added only to protected routes. Supply a trusted fetch implementation that respects the request options if you inject one. Never retry validation, authentication, authorization, missing-resource, key-conflict, or caller-cancelled outcomes.

## Browser host client and React

The `@lucidnodes/memory/browser` entry exports `createHostMemoryClient({ basePath, fetch?, timeoutMs?, csrfToken? })`. It accepts a same-origin relative path such as `/api/memory`, uses same-origin fetch mode and sends same-origin application cookies, and has no option for a service API key. Reject absolute and protocol-relative URLs or path forms resolving outside the host prefix. Give `csrfToken` a callback that reads the current host-supplied token. The client sends it as `X-Memory-CSRF` on non-GET routes. The host validates its CSRF policy and derives the actor from the session. A browser-selected user value, if the host accepts one as an expected scope assertion, is checked after host authentication. The BFF obtains the final user ID from its host auth policy and supplies it to the upstream server-side SDK.

The application creates and owns its browser client, and the provider receives that instance. With React StrictMode, duplicate development mounts or effect redraws must stay safe. Pass the browser client to `MemoryProvider`. Set `sessionKey` to a value that changes whenever the host session changes. `useMemoryClient()` retrieves the client. `useMemorySearch({ userId, query, limit?, sourceRef?, createdFrom?, metadataEquals?, explain? }, { enabled? })` exposes idle, loading, empty, success, error and cancelled states and a `cancel()` action. The application controls view state, routing, CSS, and any authorized user selector. Support empty, loading, successful, failed, and cancelled states, including an older search completing after a newer one. Cancellation and stale-result suppression apply across unmount and changes to the query, source filter, creation cutoff, metadata filter, explanation setting or session. The completed result carries its validated explanation when requested. React is a peer dependency and production browser builds enforce the absence of service credentials and Node-only imports.

## Call the local service

```ts
import { createMemoryClient } from "@lucidnodes/memory";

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
