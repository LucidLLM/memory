# Changelog

## Unreleased

- Added a source-built Compose install with private PostgreSQL 16, explicit migration and separate runtime database privileges.
- Added a tested retention and restore runbook, dependency notices in the SDK artifacts and an exact-archive GitHub prerelease gate.

- Added the Memory browser dashboard with two isolated demo identities, scoped record management, selected context preview and separate read and write recovery.
- Added runnable TypeScript, Python and React integrations, plus a Chromium gate through the Express host, Memory service and PostgreSQL.

- Added typed Node, same-origin browser, and Python sync and async clients for the v1 memory API, with bounded deadlines, redirect rejection and safe structured errors.
- Added React provider and search hooks with cancellation and session-aware results, plus clean installed SDK verification against one live service.

- Added a source-built PostgreSQL 16 HTTP service for scoped memory creation, reads, updates, deletion and lexical search. Creation receipts survive restarts and allow safe same-key replay.
- Added an explicit migration and database status CLI, liveness and readiness probes, and generated OpenAPI and JSON Schema references.

- Added a locked Node.js 24 workspace and Python 3.12 scaffold with public import paths, TypeScript declarations and Python typing metadata.
- Added a credential-free verification command and CI job for builds, unit coverage, local documentation links and clean installs of locally packed scaffolds.

- Defined the service, TypeScript and Python SDKs, React integration, demo and standalone examples.
- Defined the first HTTP contract, deterministic search and PostgreSQL persistence model.
- Added the `dev0` implementation checkpoints, acceptance criteria, and development guide.

Release entries begin with a verified package or service release.
