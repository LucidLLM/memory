# Getting started with a self-hosted installation

Use this runbook to build the HTTP service and installed SDKs on a private machine. The [browser demo](demo.md) runs through its own application host. Choose the [Docker Compose install](operations.md#local-compose-install) for a local stack with its own PostgreSQL volume.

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

Use `bash scripts/autodev-verify 1D` to build, install and stage the seven verified release archives. See [prerelease verification](releasing.md#prerelease-verification). For your own source-built service, follow the TypeScript and Python SDK guides above. Keep service URLs and bearer credentials in trusted configuration. Applications using the React kit keep the bearer key in their backend.

## Install candidate packages

After building the packages locally, run this from the source checkout to verify all seven staged archives. Stop if a checksum fails.

```sh
export MEMORY_ARTIFACT_DIR="$PWD/dist/autodev-release"
(cd "$MEMORY_ARTIFACT_DIR" && sha256sum --strict --check ../.autodev-release.sha256)
```

For a supplied package set that ships `SHA256SUMS`, set `MEMORY_ARTIFACT_DIR` to its absolute directory, compare the manifest with the release handoff, and run `(cd "$MEMORY_ARTIFACT_DIR" && sha256sum --strict --check SHA256SUMS)`.

In clean consumer directories outside the source checkout, install the Node client and Python wheel using Node.js 24 and Python 3.12. Set `MEMORY_SDK_VERSION` to the version in the verified archive names. The example uses the private 1.1.0 release. Package managers need access to the registries for third-party dependencies.

```sh
MEMORY_SDK_VERSION=1.1.0
npm install --ignore-scripts \
  "$MEMORY_ARTIFACT_DIR/lucidllm-memory-contracts-${MEMORY_SDK_VERSION}.tgz" \
  "$MEMORY_ARTIFACT_DIR/lucidllm-memory-${MEMORY_SDK_VERSION}.tgz"
python3.12 -m venv .venv
.venv/bin/python -m pip install "$MEMORY_ARTIFACT_DIR/lucidllm_memory-${MEMORY_SDK_VERSION}-py3-none-any.whl"
```

To install from source, use the `.tar.gz` in a separate Python environment. The TypeScript and Python SDK guides show how to configure your local service URL and perform a scoped write and read.

## Verify and troubleshoot

Use [testing](testing.md) for repeatable checks and [limitations](limitations.md) to diagnose failures. Use [operations](operations.md) for migration, network exposure, backup, restore and upgrades. Capture a request ID instead of copying raw response payloads or credentials into a bug report.
