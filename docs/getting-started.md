# Getting started with a self-hosted installation

Use this runbook to build the HTTP service and installed SDKs on a private machine. The [browser demo](demo.md) runs through its own application host. Choose the [Docker Compose install](operations.md#local-compose-install) for a local stack with its own PostgreSQL volume.

## Prerequisites

Use Node.js 24 and npm for a source build, PostgreSQL 16 in a dedicated local UTF-8 database, and Python 3.12 for the Python example. Use Docker Engine with the Compose plugin for the containerized path. The service needs no hosted Memory account or model key for Phase 1.

## Install and start from source

1. From the repository root run `npm ci --include=dev --ignore-scripts --no-audit --no-fund`, then `npm run build`.
2. Start a fresh PostgreSQL 16 instance or create an empty dedicated database with an operator-controlled migration role. Keep it private. Supply your own distinct high-entropy service and cursor secrets and configure the [documented environment settings](../services/memory/README.md).
3. Run `npm run db:status`. An empty database reports `unmigrated` and exits 1. Run `npm run db:migrate` explicitly and recheck status.
4. Run `npm run service:start`; the local endpoint is `http://127.0.0.1:8787`. Check liveness and readiness in another terminal.
5. Keep the service and PostgreSQL running for the HTTP smoke test.

```sh
curl --fail-with-body http://127.0.0.1:8787/health
curl --fail-with-body http://127.0.0.1:8787/ready
```

## Check the service with HTTP

Use a dedicated local deployment with synthetic inputs. Set `MEMORY_API_KEY` in the calling shell without putting it into a script or a repository file.

```sh
curl --fail-with-body -X POST http://127.0.0.1:8787/v1/memories \
  -H "Authorization: Bearer ${MEMORY_API_KEY:?Set MEMORY_API_KEY}" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: local-smoke-demo-user-1' \
  --data '{"user_id":"demo-user","text":"Prefers morning meetings.","metadata":{"source":"local-smoke"}}'

curl --fail-with-body -X POST http://127.0.0.1:8787/v1/memories/search \
  -H "Authorization: Bearer ${MEMORY_API_KEY:?Set MEMORY_API_KEY}" \
  -H 'Content-Type: application/json' \
  --data '{"user_id":"demo-user","query":"morning"}'
```

The create call returns the assigned ID and creation time. The search returns the saved text in the requested user scope. Replay the create request with the same key and verify the exact receipt, then change the text with the same key and expect a key conflict. Use a fresh local dataset or key if repeating this walkthrough after deletion.

Use an ID from this run for the scoped get, patch and delete calls described in the [HTTP API](api.md). Confirm that your record is unavailable to another user, survives a service restart before you delete it, and is absent from reads and search after you delete it. A replay of the original create receipt leaves it deleted.

## Connect the SDKs

| Consumer | Package and next step |
| --- | --- |
| TypeScript | `@lucidnodes/memory`. Start with the [TypeScript guide](sdk-typescript.md) or [plain example](../examples/plain/README.md). |
| React website | `@lucidnodes/memory-react` with the browser entry from `@lucidnodes/memory`. Send requests through your host backend. Start with the [React example](../examples/react/README.md). |
| Python | `lucidnodes-memory`, import `lucidnodes_memory`. Follow the [Python guide](sdk-python.md) or [runnable example](../examples/python/README.md). |

Use `bash scripts/autodev-verify 1D` to build, install and stage the seven verified release archives. See [prerelease verification](releasing.md#prerelease-verification). For your own source-built service, follow the TypeScript and Python SDK guides above. Keep service URLs and bearer credentials in trusted configuration. Applications using the React kit keep the bearer key in their backend.

## Install candidate packages

In a new consumer directory, set `MEMORY_ARTIFACT_DIR` to the absolute path of the supplied package set. Compare its `SHA256SUMS` with the release handoff before installing. The commands below install the Node client and Python wheel. Package managers need access to the registries for third-party dependencies. Run the Python commands with Python 3.12 and the npm command with Node.js 24.

```sh
(cd "${MEMORY_ARTIFACT_DIR:?Set the artifact directory}" && sha256sum -c SHA256SUMS)
npm install --ignore-scripts \
  "$MEMORY_ARTIFACT_DIR/lucidnodes-memory-contracts-0.1.0-dev.13.tgz" \
  "$MEMORY_ARTIFACT_DIR/lucidnodes-memory-0.1.0-dev.13.tgz"
python3.12 -m venv .venv
.venv/bin/python -m pip install "$MEMORY_ARTIFACT_DIR/lucidnodes_memory-0.1.0.dev13-py3-none-any.whl"
```

To install from source, use the `.tar.gz` in a separate Python environment. The TypeScript and Python SDK guides show how to configure your local service URL and perform a scoped write and read.

## Verify and troubleshoot

Use [testing](testing.md) for repeatable checks and [limitations](limitations.md) to diagnose failures. Use [operations](operations.md) for migration, network exposure, backup, restore and upgrades. Capture a request ID instead of copying raw response payloads or credentials into a bug report.
