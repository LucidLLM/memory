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

## Stable release 1.1.1

LucidLLM Memory 1.1.1 supports self-hosted deployments with Node.js 24.24.0, PostgreSQL 16, HTTP v1, and schema revision 11. The Python SDK uses Python 3.12. Download the SDK archives and SHA256SUMS from the [v1.1.1 release](https://github.com/LucidLLM/memory/releases/tag/v1.1.1), then follow the [installation and verification instructions](https://github.com/LucidLLM/memory/blob/v1.1.1/docs/getting-started.md#install-candidate-packages).

[Try reviewed source withdrawal](docs/source-withdrawal-walkthrough.md) to preview which facts depend on an evidence ID, approve the reviewed changes, and verify that independently supported facts remain in recall.

The service defaults to loopback. Its bearer credential determines the workspace. Your application authenticates the end user and supplies the authorized user ID. Existing deployments should follow the [schema upgrade and recovery procedure](https://github.com/LucidLLM/memory/blob/v1.1.1/docs/operations.md#upgrade-and-rollback). See [security and data boundaries](docs/security.md).

Other capabilities include [bounded revision history](docs/api.md#bounded-revision-history), [revision evidence](docs/api.md#revision-evidence), [reviewable exact-duplicate consolidation](docs/api.md#preview-exact-duplicate-consolidation), [optional semantic search](docs/api.md#optional-semantic-search), [reviewed scoped retention](docs/api.md#preview-scoped-retention), and [evidence-linked profiles](docs/api.md#refresh-a-derived-profile).

The [release verification guide](docs/releasing.md#verify-111) records the runtime, builder and SDK archive checks.

## Repository layout

| Location | Responsibility |
| --- | --- |
| `packages/contracts/` | Runtime request, response and error schemas and generated wire references |
| `packages/core/` | Pure Memory domain rules |
| `packages/server/` | HTTP routes, PostgreSQL storage and migrations |
| `packages/client/`, `packages/react/` | Public TypeScript HTTP client and optional React integration |
| `packages/python/` | Sync and async Python HTTP client |
| `services/memory/` | Standalone service lifecycle and administrative commands |
| `demo/`, `examples/` | Full browser demo and small SDK consumers. |
| `tests/fixtures/contracts/` | Shared contract fixtures for both SDKs |

LucidLLM Memory is licensed under [Apache-2.0](LICENSE). See the [copyright and publisher notice](NOTICE). Dependencies retain their own [license terms and attribution](notices/THIRD_PARTY_NOTICES.md). See [security reporting](SECURITY.md) for suspected vulnerabilities. Additional information available here: [LucidLLM website](https://lucidllm.dev)
