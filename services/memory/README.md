# Standalone LucidLLM Memory service

LucidLLM Memory ships an explicit migration and status CLI and a loopback HTTP process. See the [local Compose install](../../docs/operations.md#local-compose-install) and the [live verification guide](../../docs/testing.md#service-and-postgresql-tests).

This workspace runs LucidLLM Memory as an independently deployable Node.js 24 ESM application. It owns configuration, PostgreSQL connections, lifecycle and the process entry point. The reusable service and PostgreSQL schema adapters live in [the server package](../../packages/server/README.md).

| Operation | Root command after build |
| --- | --- |
| Check PostgreSQL and migration status | `npm run db:status` |
| Apply migrations explicitly | `npm run db:migrate` |
| Start the built service | `npm run service:start` |

| Setting | Purpose |
| --- | --- |
| `MEMORY_DATABASE_URL` | PostgreSQL connection for the Memory database. Use credentials with the minimum permissions needed for the operation. |
| `MEMORY_API_KEY` | High-entropy service credential used by trusted callers in the default single-bearer mode. |
| `MEMORY_API_KEYS_FILE` | Absolute path to a digest-only credential file for direct standalone Linux installs. Unset `MEMORY_API_KEY` to use this mode. [File format and rotation](../../docs/operations.md#rotate-bearers-with-a-credential-file) |
| `MEMORY_WORKSPACE_ID` | Trusted workspace in single-bearer mode. File mode takes the workspace from each configured credential. |
| `MEMORY_CURSOR_SECRET` | Stable high-entropy signing key for list cursors. |
| `MEMORY_PORT` | HTTP port, default `8787` for the local service. |
| `MEMORY_POINT_IN_TIME_READS` | Defaults to `false`. Set `true` after schema 21 migration to enable [point-in-time reads and capture](../../docs/operations.md#enable-point-in-time-reads). |
| `MEMORY_HISTORY_RETENTION_DAYS` | Optional whole-day predecessor read window from 1 through 3650. Requires schema 22 and `MEMORY_POINT_IN_TIME_READS=true`. [History retention settings](../../docs/operations.md#configure-a-history-read-window) |
| `MEMORY_LEXICAL_RECALL_RECEIPTS` | Defaults to `false`. Set `true` after migrating to the current schema to require a committed receipt before lexical search success. [Lexical recall receipts](../../docs/operations.md#enable-lexical-recall-receipts) |
| `MEMORY_HOST` | Bind address, default `127.0.0.1`. |

The local default binds to loopback. Wider deployment uses TLS at the ingress and an explicit network binding. The environment table gives the configuration names for source installs. Inject secrets through the operator's process environment.

Startup validates configuration and constructs the database adapter. Liveness answers while the process is running. The host checks PostgreSQL 16, the expected migration checksum, runtime grants and writable sessions before admitting memory operations, and refreshes readiness in the background. Migrations run through an explicit command. On shutdown, readiness drops first, the refresh timer stops, then the host drains HTTP work and the active probe before closing the pool. See [getting started](../../docs/getting-started.md) and [operations](../../docs/operations.md).

The standalone service owns Memory data. The [full demo](../../docs/demo.md) uses it over HTTP and keeps application identity and presentation state in its own boundary.

## Optional semantic search

Run Ollama in local-only mode on a loopback address reachable from the native Memory process. Enable `OLLAMA_NO_CLOUD=1` in the Ollama process and use an already installed local embedding model. The default Compose template serves lexical retrieval. Containerized semantic use needs placement that makes the trusted provider available on the Memory container's loopback. [Ollama local configuration](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)

| Memory setting | Value |
| --- | --- |
| `MEMORY_OLLAMA_URL` | Explicit HTTP origin using `127.0.0.1` or `[::1]`, for example `http://127.0.0.1:11434`. |
| `MEMORY_OLLAMA_MODEL` | Exact name of the installed embedding model. |
| `MEMORY_OLLAMA_DIMENSIONS` | Expected output width, an integer from 2 to 4096. |
| `MEMORY_OLLAMA_GENERATION` | Optional identity suffix, default `1`. Change it when model weights or embedding behavior change under the same name. |

For a small CPU test, install `all-minilm:22m` with `ollama pull all-minilm:22m` and set `MEMORY_OLLAMA_MODEL=all-minilm:22m` and `MEMORY_OLLAMA_DIMENSIONS=384`. The model tutorial uses a public download. Embedding requests run locally after installation. [Ollama all-minilm](https://ollama.com/library/all-minilm)

Apply the [required migrations](../../docs/operations.md#upgrade-and-rollback), set the first three variables and start Memory. Leave these variables unset for provider-free search. The URL, model, dimensions and generation determine which persisted vectors are eligible. After changing them, follow the [scoped rebuild procedure](../../docs/operations.md#reindex-after-changing-the-embedding-model). Use the same settings across replicas connected to one database. Each current record stores one vector. Vectors from an earlier configuration are ineligible until the configuration matches again, and reindexing replaces the stored vector. Edit, consolidation and delete purge the superseded projection.

Memory posts one selected current text or one search query to Ollama's `/api/embed` with truncation disabled and an eight-second provider deadline. It sends no Memory bearer, user ID or metadata. Keep the local provider and its logs under the same data handling policy as Memory. Provider failures are visible on explicit semantic requests. Ordinary lexical search, database readiness and [semantic index coverage](../../docs/api.md#inspect-semantic-index-coverage) do not depend on an Ollama request. Use the [runnable example](../../examples/plain/README.md#search-a-paraphrase) to verify an enabled instance. [Ollama embed API](https://docs.ollama.com/api/embed)
