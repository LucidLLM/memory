# Memory by Lucid Nodes

Memory is a self-hosted service and SDK for applications that need to save, retrieve and manage durable memory for AI agents. The TypeScript and Python SDKs use the same HTTP contract. Developers run the service and PostgreSQL on infrastructure they control.

The workspace builds a PostgreSQL-backed HTTP service and typed TypeScript and Python SDKs for scoped memory operations. Start with the [local service and SDK walkthrough](docs/getting-started.md). The [browser dashboard](docs/demo.md) exercises the service through a separate Express host. The [local Compose install](docs/operations.md#local-compose-install) runs the service with a dedicated PostgreSQL 16 volume.

## Start here

| If you want to | Read |
| --- | --- |
| Review verification and planned work | [Testing](docs/testing.md) and [roadmap](docs/roadmap.md) |
| Understand service and SDK boundaries | [Architecture](docs/architecture.md) and [API design](docs/api.md) |
| Install, connect and test the first release once built | [Getting started](docs/getting-started.md) |
| Compare lightweight examples and the full demo | [Demo guide](docs/demo.md) |
| Review architecture and third-party attribution | [Source provenance](docs/source-audit.md) |
| Browse all guides | [Documentation index](docs/README.md) |

## Repository layout

| Location | Responsibility |
| --- | --- |
| `packages/contracts/` | Runtime request, response and error schemas. Generates the shared wire references. |
| `packages/core/` | Pure Memory domain rules. |
| `packages/server/` | Memory service composition, Express integration and PostgreSQL storage. |
| `packages/client/`, `packages/react/` | Public TypeScript HTTP client and optional React integration. |
| `packages/python/` | Sync and async Python HTTP client, distributed independently. |
| `services/memory/` | Standalone self-hosted service, migration tooling and lifecycle. |
| `demo/` | Full application, with a React frontend and an Express application backend. |
| `examples/` | Small independently understandable plain JavaScript, React and Python consumers. |
| `tests/fixtures/contracts/` | Shared request, response and fixture cases for both SDKs. |

The first usable milestone supports explicit memory writes, scoped retrieval and search, edits, deletion and restart durability. It uses deterministic PostgreSQL search and needs no model credentials. Later releases add provenance, semantic retrieval, policy and consolidation, then self-hosted operational controls. See [roadmap](docs/roadmap.md).

The intended license for this repository is [Apache-2.0](LICENSE). See [contributing](CONTRIBUTING.md) and the [security policy](SECURITY.md).
