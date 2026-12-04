# @lucidnodes/memory

The root entry exports `createMemoryClient` and the browser entry exports `createHostMemoryClient`. Both expose typed memory operations and `MemoryApiError`. Imports remain inert. See [workspace verification](../../docs/development.md#install-and-build).

TypeScript HTTP SDK for using a self-hosted Memory service. Two ESM entry points let a Node host use a service credential and a browser use its application session.

| Entry | Exports | Intended audience |
| --- | --- | --- |
| `@lucidnodes/memory` | `createMemoryClient`, `MemoryApiError`, public input and result types | Node 24 application backends, workers, and dashboard BFF. |
| `@lucidnodes/memory/browser` | `createHostMemoryClient`, safe host client type, public browser error shape | Applications with a same-origin session-aware BFF. |

Depend on [contracts](../contracts/README.md) for wire validation. Map request and response keys at explicit transport boundaries. Preserve user metadata as supplied JSON. Importing the SDK starts no work. The Node client takes an injected service URL and key. The browser constructor takes a same-origin relative path and uses host session credentials.

The initial SDK supports health, readiness, add, list, search, get, update and delete. All native memory operations receive the authorized application user explicitly. App-facing inputs are idiomatic TypeScript. Pass `createdFrom` to search from an inclusive UTC millisecond cutoff on E09 or later. Pass `metadataEquals` for single-key exact metadata string filtering on E11 or later. Errors expose structured diagnostics without provider credentials or record contents. The [SDK guide](../../docs/sdk-typescript.md) defines method intent, error handling, retries, cancellation and browser integration.

The published archive includes ESM, declarations, this README and required license/notice material. Validate exports after installing the actual archive. Run a production browser build of the public browser entry and a standalone Node HTTP integration before release.
