# Getting started with a self-hosted installation

Use this runbook to start the HTTP service and install the SDKs. For a stable installation, check out [v1.1.1](https://github.com/LucidLLM/memory/tree/v1.1.1). Choose the [v1.1.1 Docker Compose install](https://github.com/LucidLLM/memory/blob/v1.1.1/docs/operations.md#local-compose-install) for a local stack with its own PostgreSQL volume. The [browser demo](demo.md) runs through its own application host.

## Prerequisites

Use Node.js 24 and npm for a source build, PostgreSQL 16 in a dedicated local UTF-8 database, and curl for the HTTP smoke check. Run the service on Node.js 24.24.0 or a reviewed later Node.js 24 security release. The [containerized path](operations.md#local-compose-install) uses Docker Engine on Linux amd64 with the Compose plugin, BuildKit and OpenSSL. Use Python 3.12 with `venv` and pip for the installed Python SDK. The service needs no hosted Memory account or model key for default keyword search.

## Install and start from source

1. From the repository root run `npm ci --include=dev --ignore-scripts --no-audit --no-fund`, then `npm run build`.
2. Prepare a fresh, private PostgreSQL 16 database with separate migration and runtime roles. The [Compose role setup](operations.md#local-compose-install) shows the bootstrap and grant inputs. Set `MEMORY_DATABASE_URL` to connect as the migration role.
3. Run `npm run db:status`. An empty database reports `unmigrated` and exits 1. Run `npm run db:migrate` explicitly, recheck status, and then apply the [runtime grants](../ops/postgres/grant-runtime.sql) as a database administrator. The supplied SQL uses the role names `memory_migrator` and `memory_runtime`.
4. Set `MEMORY_DATABASE_URL` to connect as the runtime role. Supply a stable workspace ID and distinct high-entropy API and cursor secrets through the [documented environment settings](../services/memory/README.md). Run `npm run service:start`.
5. In another terminal, check liveness and readiness. Substitute the service's configured loopback address if you changed the port. Keep the service and PostgreSQL running for the HTTP smoke test.

```sh
export MEMORY_BASE_URL="http://127.0.0.1:8787"
curl --fail-with-body "$MEMORY_BASE_URL/health"
curl --fail-with-body "$MEMORY_BASE_URL/ready"
```

## Check the service with HTTP

Use a dedicated local deployment with synthetic inputs. Set `MEMORY_BASE_URL` to the address verified above or by the [Compose readiness check](operations.md#local-compose-install). Set `MEMORY_API_KEY` in the calling shell without putting it into a script or a repository file.

```sh
curl --fail-with-body -X POST "$MEMORY_BASE_URL/v1/memories" \
  -H "Authorization: Bearer ${MEMORY_API_KEY:?Set MEMORY_API_KEY}" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: local-smoke-demo-user-1' \
  --data '{"user_id":"demo-user","text":"Prefers morning meetings.","metadata":{"source":"local-smoke"}}'

curl --fail-with-body -X POST "$MEMORY_BASE_URL/v1/memories/search" \
  -H "Authorization: Bearer ${MEMORY_API_KEY:?Set MEMORY_API_KEY}" \
  -H 'Content-Type: application/json' \
  --data '{"user_id":"demo-user","query":"morning"}'
```

The create call returns the assigned ID and creation time. The search returns the saved text in the requested user scope. Replay the create request with the same key and verify the exact receipt, then change the text with the same key and expect a key conflict. Use a fresh local dataset or key if repeating this walkthrough after deletion.

Use an ID from this run for the scoped get, patch and delete calls described in the [HTTP API](api.md). Confirm that your record is unavailable to another user, survives a service restart before you delete it, and is absent from reads and search after you delete it. A replay of the original create receipt leaves it deleted.

## Connect the SDKs

| Consumer | Package and next step |
| --- | --- |
| TypeScript | `@lucidllm/memory`. Start with the [TypeScript guide](sdk-typescript.md) or [plain example](../examples/plain/README.md). |
| React website | `@lucidllm/memory-react` with the browser entry from `@lucidllm/memory`. Send requests through your host backend. Start with the [React example](../examples/react/README.md). |
| Python | `lucidllm-memory`, import `lucidllm_memory`. Follow the [Python guide](sdk-python.md) or [runnable example](../examples/python/README.md). |

Use the release downloads below or build the seven SDK archives with `bash scripts/autodev-verify 1D`. See [prerelease verification](releasing.md#prerelease-verification). Follow the TypeScript and Python SDK guides above to connect to your service. Keep service URLs and bearer credentials in trusted configuration. Applications using the React kit keep the bearer key in their backend.

## Install candidate packages

Download all seven SDK archives and `SHA256SUMS` from the [v1.1.1 GitHub release](https://github.com/LucidLLM/memory/releases/tag/v1.1.1). Save them in one directory, set `MEMORY_ARTIFACT_DIR` to its absolute path, and verify the files. Stop if a checksum fails. The release also includes a [separate SDK SBOM bundle](https://github.com/LucidLLM/memory/releases/download/v1.1.1/v1.1.1-SDK-SBOMs.tar) with its own checksum manifest.

```sh
export MEMORY_ARTIFACT_DIR=/absolute/path/to/v1.1.1-downloads
(cd "$MEMORY_ARTIFACT_DIR" && sha256sum --strict --check SHA256SUMS)
```

In a clean consumer directory outside the source checkout, install the TypeScript SDK with Node.js 24. The contracts and client packages are installed together from the same release. npm needs registry access for third-party dependencies.

```sh
npm install --ignore-scripts \
  "$MEMORY_ARTIFACT_DIR/lucidllm-memory-contracts-1.1.1.tgz" \
  "$MEMORY_ARTIFACT_DIR/lucidllm-memory-1.1.1.tgz"
```

For Python, install the wheel in a clean consumer directory using Python 3.12. pip needs registry access for third-party dependencies.

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install "$MEMORY_ARTIFACT_DIR/lucidllm_memory-1.1.1-py3-none-any.whl"
```

To install the Python source distribution, use `lucidllm_memory-1.1.1.tar.gz` in a separate Python environment. The [TypeScript](sdk-typescript.md) and [Python](sdk-python.md) SDK guides show how to configure your local service URL and perform a scoped write and read.

For locally staged archives, use the version in their filenames. Run the local checksum check from the source checkout before installing.

```sh
export MEMORY_ARTIFACT_DIR="$PWD/dist/autodev-release"
(cd "$MEMORY_ARTIFACT_DIR" && sha256sum --strict --check ../.autodev-release.sha256)
```

## Verify and troubleshoot

Use [testing](testing.md) for repeatable checks and [limitations](limitations.md) to diagnose failures. Use [operations](operations.md) for migration, network exposure, backup, restore and upgrades. Capture a request ID instead of copying raw response payloads or credentials into a bug report.
