# @lucidnodes/memory-core

The public package exports `canonicalJson` and `addFingerprint` for deterministic scoped service commands. The `coreState` scaffold export remains available. See [workspace verification](../../docs/development.md#install-and-build).

Planned framework-independent TypeScript domain layer for operations that need Memory semantics beyond wire validation.

## Owns

- Validated domain commands using trusted workspace context and explicit user scope.
- Operation orchestration for add, read, list, search, patch, and delete. Define interfaces for repositories, idempotency receipts, optional provider adapters as they are adopted, cursors, time and ID generation.
- Rules for any inputs shared across operations, and mappings from domain outcomes to documented error conditions.
- Deterministic unit tests with in-memory fakes for application behavior, supplied time and ID providers, and input normalization. Real transaction/concurrency assertions belong in the PostgreSQL integration suite.

Depend on [contracts](../contracts/README.md). Leave Express request parsing, API key verification, PostgreSQL statements, process lifecycle, and global configuration to [server](../server/README.md) and its host. Browser and Python clients interact through the v1 HTTP contract. Add dependencies when an operation requires them and preserve testability through small domain ports.

## Invariants

Construct domain commands only after contract validation and trusted principal binding. Preserve workspace and user scope across all adapter calls. Canonicalize add inputs consistently before comparing an idempotency receipt. The storage adapter must persist changes and receipt transactionally and return the original accepted result to a legitimate retry even if the live record changed or was deleted. Keep stable ordering and mapping in reach of contract tests.

Release as an ESM workspace package with declarations and a package-root export. Keep private domain details out of documented top-level exports where a stable public API is unnecessary. See [Memory v1 contracts](../../docs/contracts.md).
