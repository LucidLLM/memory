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
| `MEMORY_API_KEY` | High-entropy service credential used only by trusted callers. |
| `MEMORY_WORKSPACE_ID` | Trusted workspace mapped to the bootstrap service credential. Keep it stable across restarts. |
| `MEMORY_CURSOR_SECRET` | Stable high-entropy signing key for list cursors. |
| `MEMORY_PORT` | HTTP port, default `8787` for the local service. |
| `MEMORY_HOST` | Bind address, default `127.0.0.1`. |

The local default binds to loopback. Wider deployment uses TLS at the ingress and an explicit network binding. The environment table gives the configuration names for source installs. Inject secrets through the operator's process environment.

Startup validates configuration and constructs the database adapter. Liveness answers while the process is running. Readiness and memory operations require PostgreSQL 16, the expected migration checksum, the required database grants, and writable sessions. Migrations run through an explicit command. On shutdown, readiness drops first, HTTP work drains within a bounded timeout, then the pool closes. See [getting started](../../docs/getting-started.md) and [operations](../../docs/operations.md).

The standalone service owns Memory data. The [full demo](../../docs/demo.md) uses it over HTTP and keeps application identity and presentation state in its own boundary.
