# Architecture

Memory is one PostgreSQL-backed HTTP service with two public language SDKs. A host application decides when to create or retrieve a memory. Memory persists the selection, supports retrieval and applies scope and lifecycle rules. The demo composes those capabilities into an application.

## Runtime and boundaries

```mermaid
flowchart LR
  Browser["Demo browser"] --> BFF["Demo backend"]
  BFF --> Memory["Memory service"]
  SDK["TypeScript and Python apps"] --> Memory
  Memory --> DB["PostgreSQL"]
```

| Unit | Runs where | Responsibility |
| --- | --- | --- |
| Contracts | Build and runtime | Authoritative TypeScript schemas, inferred types, generated OpenAPI and JSON Schema. |
| Core | Service process | Pure validation-adjacent invariants, idempotency comparison inputs, query intent and domain types. |
| Server library | Service process | Explicit composition, HTTP routes, trusted scope, Postgres adapters and migrations. It accepts host dependency injection. |
| Standalone service | Operator environment | Configuration, process start, readiness, shutdown and migration CLI. |
| TypeScript and Python | Host application processes | Request building, API types, error and deadline handling, shared wire semantics. |
| Client browser entry and React | Browser | Requests to the host application backend and framework integration. |
| Demo backend and frontend | Separate app | Demo session, workspace-specific policy, integration UX and sample-data workflow. |

Build contracts, core, server, client and React in dependency order, then service and integration consumers. Contracts have no service dependency. Core depends only on contracts and normal pure utilities. The server depends on core and contracts. The client depends on contracts. React adapts the browser-safe client entry. Python depends on the network contract and shared test fixtures. Its HTTP implementation has no dependency on Node modules.

## Stack baseline

| Area | Baseline |
| --- | --- |
| Runtime and workspace | Node.js 24, npm workspaces, one root npm lockfile, ESM and TypeScript 5.9.3 with strict checks and NodeNext. |
| Memory service and demo backend | Express 4.22.3 and `pg` 8.20.0 when required by the database-owning service. |
| Storage | PostgreSQL 16, explicit SQL migrations and native FTS. |
| Browser demo | React 18.3.1, Vite 6.4.4, React Router 7 and TanStack Query 5 as needed by the documented journeys. Tailwind 4 for the full dashboard when needed. React package peer support starts at 18.2 within 18.x. |
| Python SDK | Python 3.12 baseline, `httpx` sync and async transport, `pyproject.toml`, locked development environment and `pytest`. |
| Verification | Native Node test runner, isolated PostgreSQL, separate Chrome/Chromium UI check, clean consumers of packed artifacts. |

Verify dependency resolutions against the checked-in lockfiles. If a pin is unavailable or unsuitable, record the evidence and make the smallest compatible adjustment. Retain layer boundaries.

## PostgreSQL design

Use a dedicated Memory database. Use a small explicit namespace and a migrations ledger. Choose schema and table names once in the first migration and describe how to inspect them. Keep demo application data and client state outside Memory tables.

| Data | Essential fields or behavior |
| --- | --- |
| Memories | UUID, workspace ID, user ID, text, validated JSON object metadata, immutable creation time, update time and nullable deletion time. After delete, only the scoped tombstone fields required for repeat delete and retention remain. Clear text and metadata. |
| Add receipts | Unique workspace, user and idempotency key. Persist request fingerprint, memory ID and creation time. Preserve the original status and receipt independent of later memory changes. Receipt rows never store the original raw payload. |
| Full text search | GIN-indexed text vector with the PostgreSQL `simple` configuration. Include only live text in results. Use explicit scope before returning data. |
| List ordering | Immutable database creation time and ID in descending order. Use a scoped composite index and cursor-safe timestamp precision. |

Every operation accepts resolved scope and uses it in SQL. By-ID reads, updates and deletes use workspace, user and record ID in their predicate. Use parameterized SQL. Use new data-access paths with scoped access where they enter. Redaction and backup retention are separate lifecycle concerns.

Audit ledger header and chain-head reads share a workspace and user predicate. Each of those reads and the event insert allocates placeholders alongside its bound values. The ledger keeps sequence values as decimal strings through the PostgreSQL `bigint` boundary to preserve exact ordering.

The add path serializes competing transactions on the unique receipt key. A single transaction creates the canonical memory and result. A rollback leaves neither accepted receipt nor memory. After commit, a retry on the same canonical request returns the stored receipt. Use database arbitration and test two actual database connections under contention. Enforce a deterministic lock order when a later feature acquires more than one lock.

Delete is an atomic scoped state transition. It removes text and metadata from the live system and preserves a bounded tombstone design. Physical remnants in indexes, MVCC, WAL and backups are operational retention matters. A receipt fingerprint and identifiers remain potentially sensitive. Retain receipts and tombstones for the Phase 1 database lifetime. Document a compatibility and retention policy before any future automated purge.

## Lifecycles

1. Validate configuration explicitly and construct dependencies.
2. Run migrations as an independently authorized operator action.
3. Start HTTP and store the resources the process owns.
4. Validate PostgreSQL and its migrations independently of HTTP work. Use the freshness-bounded [readiness monitor](decisions/0001-monitor-database-readiness.md) to admit traffic.
5. Log safe, bounded diagnostics and honor shutdown. Clear readiness, drain requests, then close resources.

Packages remain inert when loaded. The host chooses when to start timers, connect storage or run the service. Phase 1 memory operations run within their requests. The host owns the background validation timer. A later worker is a separate explicit lifecycle that preserves scope and owns its leases and shutdown.

## Identity

The service resolves the bearer credential to a trusted workspace. The caller explicitly requests a user scope within that workspace. With the bootstrap key, the trusted application may act for any of its users. Browser requests have a separate application session. The demo backend derives the effective user from that session and applies its own authorization. Later roles and restricted keys can narrow capabilities while preserving trusted scoping.

See [HTTP API](api.md), [operations](operations.md) and [security](security.md).
