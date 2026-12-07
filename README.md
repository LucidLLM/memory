# LucidLLM Memory by Lucid Nodes

LucidLLM Memory adds durable memory to applications and AI agents. You run a self-hosted HTTP service with PostgreSQL and call it from TypeScript, React through your application backend, or Python. It supports explicit saves, scoped retrieval, lexical search, guarded edits, deletion, and safe create retries. These operations require no model credentials.

## Start here

| Goal | Guide |
| --- | --- |
| Start the service and try a synthetic create and search | [Getting started](docs/getting-started.md) or the [local Compose install](docs/operations.md#local-compose-install) |
| Connect an existing application | [TypeScript and React](docs/sdk-typescript.md), [sync and async Python](docs/sdk-python.md), and [HTTP v1](docs/api.md) |
| Try the browser workflow | [Demo and examples](docs/demo.md) |
| Review the deployment scope and recovery steps | [Supported operator profile](docs/commercial-readiness.md#supported-operator-profile), [operations](docs/operations.md), and [product limits](docs/limitations.md) |
| Build, test or propose a change | [Contributing](CONTRIBUTING.md) and the [development guide](docs/development.md) |
| Review current work and future milestones | [testing](docs/testing.md), [roadmap](docs/roadmap.md), and [all documentation](docs/README.md) |

For ordinary support, email [support@lucidllm.dev](mailto:support@lucidllm.dev). For a suspected vulnerability, follow the [private security reporting instructions](SECURITY.md).

## Private release 1.1.0

LucidLLM Memory 1.1.0 supports the documented self-hosted profile. It uses Node.js 24, Python 3.12 for the Python SDK, PostgreSQL 16, HTTP v1, and schema revision 11. Follow the [archive installation steps](docs/getting-started.md#install-candidate-packages) for the private release packages. The service binds to loopback by default. The service derives the workspace from its configured bearer. Your trusted application authenticates users and supplies the authorized user ID. See [security and data boundaries](docs/security.md).

The release adds [reviewed source withdrawal](docs/api.md#preview-and-apply-an-evidence-withdrawal). Preview the effect of withdrawing an evidence ID, approve the reviewed revisions, and preserve facts that have other evidence.

The service also includes opt-in [bounded revision history](docs/api.md#bounded-revision-history) with optional correction reasons, [revision evidence](docs/api.md#revision-evidence), [reviewable exact-duplicate consolidation](docs/api.md#preview-exact-duplicate-consolidation), [optional semantic search](docs/api.md#optional-semantic-search), [reviewed scoped retention](docs/api.md#preview-scoped-retention), and [evidence-linked profiles](docs/api.md#refresh-a-derived-profile). For an existing installation, follow the [schema upgrade and recovery procedure](docs/operations.md#upgrade-and-rollback).

## Repository layout

| Location | Responsibility |
| --- | --- |
| `packages/contracts/` | Runtime request, response and error schemas and generated wire references |
| `packages/core/` | Pure Memory domain rules |
| `packages/server/` | HTTP routes, PostgreSQL storage and migrations |
| `packages/client/`, `packages/react/` | Public TypeScript HTTP client and optional React integration |
| `packages/python/` | Sync and async Python HTTP client |
| `services/memory/` | Standalone service lifecycle and administrative commands |
| `demo/`, `examples/` | Full browser demo and small SDK consumers |
| `tests/fixtures/contracts/` | Shared contract fixtures for both SDKs |

LucidLLM Memory is licensed under [Apache-2.0](LICENSE). See the [copyright and publisher notice](NOTICE). Dependencies retain their own [license terms and attribution](notices/THIRD_PARTY_NOTICES.md). See [security reporting](SECURITY.md) for suspected vulnerabilities.
