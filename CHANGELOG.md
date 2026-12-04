# Changelog

## Unreleased

- Prepared local candidate versions npm `0.1.0-dev.14` and Python `0.1.0.dev14` with refreshed notices and package metadata verification.

- Updated the contracts runtime to Zod 4.6.7 to address [a resource-exhaustion advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5). Updated the Ajv contract-test and Vite development tools to patched releases.
- Prepared candidate versions npm `0.1.0-dev.13` and Python `0.1.0.dev13` for HTTP v1 and PostgreSQL schema revision 4.

- Added a dashboard action to recheck retained previous text, then load it into a clean edit draft for an explicit guarded save.
- Prepared npm `0.1.0-dev.12` and Python `0.1.0.dev12` prerelease candidates with schema revision 4.

- Added a single optional exact top-level metadata string filter to lexical search in the service, both SDKs and the dashboard.
- Prepared npm `0.1.0-dev.11` and Python `0.1.0.dev11` candidates with schema revision 4.

- Added an offline Python example command to check a private version-1 Memory export against the expected user declaration.
- Prepared npm `0.1.0-dev.10` and Python `0.1.0.dev10` candidates with schema revision 4.

- Added an optional inclusive creation-time cutoff for lexical search in the service, TypeScript and Python SDKs, and dashboard.
- Prepared npm `0.1.0-dev.9` and Python `0.1.0.dev9` prerelease candidates with schema revision 4.

- Added a reproducible PostgreSQL lexical retrieval evaluation with scoped fixtures, ordered-result checks and local latency observations.
- Prepared npm `0.1.0-dev.8` and Python `0.1.0.dev8` candidates with schema revision 4.

- Added a Python example command that exports up to 100 scoped live memories to a new private versioned JSON file.
- Prepared npm `0.1.0-dev.7` and Python `0.1.0.dev7` candidates with schema revision 4.

- Added opt-in lexical search explanations in the API, both SDKs and the dashboard. Explanations identify the live-text criterion and whether the exact source filter applied.
- Prepared npm `0.1.0-dev.6` and Python `0.1.0.dev6` prerelease candidates with schema revision 4.

- Added explicit dashboard context assembly for up to three selected memories. The preview checks each approved revision and shows only the current text and IDs.
- Prepared npm `0.1.0-dev.5` and Python `0.1.0.dev5` candidates with schema revision 4.

- Added exact source-reference filtering to lexical recall in the API, both SDKs and the dashboard.
- Prepared npm `0.1.0-dev.4` and Python `0.1.0.dev4` candidates with schema revision 4.

- Added opt-in retention and scoped inspection of one previous memory version in the API, SDKs and dashboard.
- Added schema revision 4 and coordinated npm `0.1.0-dev.3` and Python `0.1.0.dev3` prerelease candidates.

- Added optional revision-guarded memory edits across the API, TypeScript and Python SDKs, with draft-preserving conflict review in the dashboard.
- Added schema revision 3 and coordinated npm `0.1.0-dev.2` and Python `0.1.0.dev2` candidates.

- Added an optional source reference on explicit memory creation and scoped reads in the API, both SDKs and the dashboard. Deletion clears the reference while replay preserves the original creation receipt.
- Added an explicit upgrade to schema revision 2 and coordinated npm `0.1.0-dev.1` and Python `0.1.0.dev1` candidates.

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
