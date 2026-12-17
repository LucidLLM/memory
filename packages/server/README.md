# @lucidllm/memory-server

The package exports `createMemoryApp`, `createCredentialRegistry`, `createReadinessMonitor`, `migrate` and `databaseStatus`. Pass the app an operator-owned PostgreSQL pool, trusted credential configuration and a separate cursor secret. The `serverState` scaffold export remains available. See [workspace verification](../../docs/development.md#install-and-build).

Embeddable TypeScript server library for hosting the Memory v1 HTTP service. The first-party standalone host composes it from `services/memory`. The dashboard BFF connects through the public [HTTP client](../client/README.md) so it exercises the same boundary as customer applications.

## Owns

- The memory router factory and validated v1 routes. Use Express 4.22.3. Export the router through a documented ESM package-root entry with types.
- Request ID handling, bounded parsing, credential verification and trusted workspace context, with uniform structured errors at the HTTP boundary.
- PostgreSQL 16 persistence through pg 8.20.0, explicit versioned database migration entry points, service config checks, and operational readiness checks.
- Transactional adapters for domain operations, composite workspace and user scope, expiry policies where documented, and translation of storage results to domain outcomes.
- An explicit construction/close lifecycle appropriate for embedding in an existing host.

Depend on [contracts](../contracts/README.md) and [core](../core/README.md). Keep framework and PostgreSQL dependencies in this package. Let the host configure secrets, logging, binding, proxy policy and shutdown. Library import leaves ports, database and process state untouched. Run migrations through a separate operator action before accepting requests. Expose safe startup failure behavior for mismatched schema versions and unrecoverable configuration.

## Host integration sequence

1. Supply validated service configuration, trusted credential resolution, and an explicit PostgreSQL pool or connection configuration.
2. Apply the documented migrations with the administrative command and confirm the schema.
3. Construct the service, mount its Express router, and expose liveness and readiness at the documented host paths. Keep route configuration coherent with the public SDK base URL.
4. To run background readiness validation, construct `createReadinessMonitor(pool)`, pass it as `readiness`, and call `start()` during host startup. The app stays unready until the first successful probe. Wire the pool's idle-client error handler to `invalidate()` alongside the host's safe logging. Existing code that omits `readiness` keeps using on-demand validation.
5. On shutdown, stop accepting traffic and call the monitor's `stop()` to clear readiness and future probes. Drain admitted work and await `stop()` before ending the owned pool.

`MemoryAppOptions` accepts the static `principals` array of `{ key, workspace }` values. To overlap named credentials and replace them without rebuilding the app, call `createCredentialRegistry(configuration, cursorSecret)` and pass the result as `credentialRegistry` in `MemoryAppCredentialOptions` alongside the same `cursorSecret`. The registry validates the [digest file entry format](../../docs/operations.md#rotate-bearers-with-a-credential-file) from an already parsed value. `replace(configuration)` validates the entire new snapshot and preserves the prior snapshot if validation throws. The host owns reading configuration, reload signals and safe logging. `authenticate(key)` resolves the active workspace and principal ID or returns `undefined` for a refused bearer. Principal IDs are scoped to the workspace. An authenticated `auditor` principal also carries its exact `user` binding. The `assistant_writer` principal carries both `user` and `namespace`. It grants [assistant key resolution](../../docs/api.md#resolve-an-assistant-key) and [reviewed changes](../../docs/api.md#apply-a-reviewed-preference). Review existing writer credentials before upgrading. The service authenticates the same bearer again during apply, so a custom registry must reflect current authority on every lookup. Hosts that match on `AuthenticatedPrincipal.role` should handle this case explicitly. Keep the registry and its administrative operations within the trusted host.

## Verification and packaging

Exercise the public mount point on a real local PostgreSQL database using the host supported by the starter. Verify scope isolation including the same resource ID attempted with another user or credential, duplicate writes racing concurrently, repeated add after deletion, and readiness when storage is unavailable. Test stable mapping of errors across contract validation, domain operations, and persistence failures.

Pack the documented ESM runtime entry with TypeScript declarations, runnable integration reference paths in repo docs, and license/notice material. Verify what the package actually exports in an isolated consumer. See the [HTTP contract](../../docs/api.md).

An application host can supply `embedding` to `createMemoryApp` to support revision-guarded indexing and semantic search. Use a stable 64-character lowercase SHA-256 identity that changes with the provider, weights or vector format and specify an expected width from 2 to 4096. The standalone Memory host supplies the [loopback Ollama adapter](../../services/memory/README.md#optional-semantic-search). Without an embedding adapter, explicit semantic requests return `semantic_unavailable`.
