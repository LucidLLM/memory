# LucidLLM Memory by Lucid Nodes

LucidLLM Memory is a self-hosted, auditable memory store for AI applications and agents. Your application saves facts for each user, links them to sources, and retrieves them across sessions. When a source changes, you can correct what the agent recalls.

## Why LucidLLM Memory?

- **Withdraw a source selectively.** Preview which facts would disappear and which would survive because another source supports them.
- **Verify what changed.** An auditor can check a withdrawal receipt against an independently held checkpoint without reading the memory text.
- **Trace a search result.** Optional keyword search receipts record the exact revisions in each response, in order. Your application can track which ones it passed to a model.
- **Protect concurrent edits.** Guard an update with the revision you read so a stale edit cannot overwrite a newer one. Retry a timed-out create with the same request and key to avoid duplicates.
- **Keep control of your data.** Run on your own PostgreSQL instance. Saving, editing, deleting, and keyword search require no model credentials.

Use the HTTP API, the TypeScript or Python SDK, or React through your backend.

[See how a correction works](WHY.md) · [Run the source withdrawal example](docs/source-withdrawal-walkthrough.md)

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

## Releases and compatibility

The tagged 1.2.0 source supports self-hosted deployments with Node.js 24.24.0, PostgreSQL 16, HTTP v1, and schema revision 26. The Python SDK uses Python 3.12. Choose a version from the [published releases](https://github.com/LucidLLM/memory/releases) and follow its tagged installation instructions. See the [release maintenance policy](SECURITY.md#release-maintenance).

The service defaults to loopback. Its bearer credential determines the workspace. Your application authenticates the end user and supplies the authorized user ID. The current development source requires schema 27. Before upgrading, follow the [schema upgrade and recovery procedure](docs/operations.md#upgrade-and-rollback). See [security and data boundaries](docs/security.md).

Other capabilities include [bounded revision history](docs/api.md#bounded-revision-history), [revision evidence](docs/api.md#revision-evidence), [reviewable exact-duplicate consolidation](docs/api.md#preview-exact-duplicate-consolidation), [optional semantic search](docs/api.md#optional-semantic-search), [reviewed scoped retention](docs/api.md#preview-scoped-retention), and [evidence-linked profiles](docs/api.md#refresh-a-derived-profile).

The [release verification guide](docs/releasing.md#github-stable-releases) records the runtime, builder and SDK archive checks.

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
