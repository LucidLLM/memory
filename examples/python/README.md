# Python integration example

Run the terminal example with the public Python SDK. The workspace gate verifies this source against a clean installation of the SDK wheel. See [workspace verification](../../docs/development.md#install-and-build).

This example shows the `lucidllm_memory` Python SDK connecting to the same self-hosted Memory service as the TypeScript examples. Python 3.12 is the initial target. The example exercises HTTP from a Python process and uses synthetic private test configuration. Use dedicated synthetic data for the walkthrough.

## Prepare

1. Start a dedicated local Memory service and PostgreSQL from the same checkout. Keep its data volume for the cross-process test.
2. Use the Python workspace installation workflow in the [Python SDK guide](../../docs/sdk-python.md). Install the SDK as a real package before invoking the example. Test the same lifecycle once against a built wheel.
3. Set the base URL, API credential and test user ID in the Python process environment. Leave credentials outside the repository and console output.
4. Construct the public `MemoryClient` with `base_url` and `api_key`. Use the documented context manager or closing behavior. An optional second run can repeat the same read via `AsyncMemoryClient`.

## Walkthrough

Set `MEMORY_BASE_URL`, `MEMORY_API_KEY` and `MEMORY_USER_ID` in the example terminal. From the repository root, run `uv sync --project packages/python --locked`, or use a virtual environment with the SDK wheel installed. The following commands use the source development environment. Replace `RECORD_ID` with the ID from the add command.

```sh
uv run --project packages/python --locked python examples/python/memory_example.py status
uv run --project packages/python --locked python examples/python/memory_example.py add 'Use UTC for calendar summaries.'
uv run --project packages/python --locked python examples/python/memory_example.py search UTC
uv run --project packages/python --locked python examples/python/memory_example.py get RECORD_ID
uv run --project packages/python --locked python examples/python/memory_example.py update RECORD_ID 'Include UTC and local dates.'
uv run --project packages/python --locked python examples/python/memory_example.py delete RECORD_ID
```

Use `show RECORD_ID` to display text and metadata deliberately. If a write needs explicit replay, set `MEMORY_IDEMPOTENCY_KEY` before the first add and repeat the identical request.

| Step | Expected evidence |
| --- | --- |
| Check health and readiness | Separate safe liveness and readiness output, with an actionable typed error for a stopped service |
| Add `Use UTC for calendar summaries.` with `user_id` | A committed record with a printed ID |
| Exit and launch a fresh process, then search `UTC` | The same ID is returned for the same workspace and user |
| Query with a second test user | No access to the first user's record, including a direct lookup by ID |
| List and get using the original test user | Both outputs agree on the stored content and ID |
| Update the original record and rerun a matching search | Lookup and retrieval reflect the updated content |
| Delete the original record | Subsequent get, list and search show the documented deletion outcome |

Optionally write with the [plain TypeScript integration](../plain/README.md) and read the same record in Python, then do the reverse. Reuse the same test workspace and user mapping with explicit IDs. This is the quickest visible proof that the languages use one protocol and one database.

## Read a tracked revision

Use a local [enabled test service](../../docs/operations.md#enable-point-in-time-reads). Run the `add` command above with fresh synthetic text, wait for its receipt, and export its ID as `MEMORY_RECORD_ID`. Record the UTC instant in the same terminal before editing.

```sh
export MEMORY_AS_OF="$(python3.12 -c 'from datetime import UTC, datetime; print(datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"))')"
```

Then edit the new record and retain its initial revision. Use the new record's ID as the initial revision guard.

```sh
curl --fail --silent --show-error --request PATCH \
  --url-query "user_id=${MEMORY_USER_ID}" \
  --header "Authorization: Bearer ${MEMORY_API_KEY}" \
  --header 'Content-Type: application/json' \
  --data-binary "{\"if_revision\":\"${MEMORY_RECORD_ID}\",\"text\":\"Keep synthetic meeting notes.\",\"retain_history\":true}" \
  "${MEMORY_BASE_URL}/v1/memories/${MEMORY_RECORD_ID}"
```

Read the predecessor at the instant recorded above.

```sh
uv run --project packages/python --locked python - <<'PYTHON'
import os

from lucidllm_memory import MemoryClient

with MemoryClient(base_url=os.environ["MEMORY_BASE_URL"], api_key=os.environ["MEMORY_API_KEY"]) as client:
    selected = client.get(
        user_id=os.environ["MEMORY_USER_ID"],
        id=os.environ["MEMORY_RECORD_ID"],
        as_of=os.environ["MEMORY_AS_OF"],
    )
    print(selected.revision)
PYTHON
```

The service returns the scoped revision at that instant, or `404 not_found` if coverage is unavailable. [Point-in-time API](../../docs/api.md#read-one-memory-at-a-point-in-time)

## Export live memories

Set the same operator-approved workspace credential and exact `MEMORY_USER_ID` used for the other commands. On Linux, choose a new absolute path in an existing private directory you own. Keep the directory outside the checkout on an operator-controlled filesystem with hard-link and sync support.

```sh
export_dir=$(mktemp -d /tmp/lucid-memory-export.XXXXXXXX)
uv run --project packages/python --locked python examples/python/memory_example.py export --output "$export_dir/memory-v1.json"
```

The command reads one ordered page of up to 100 live memories. It succeeds for an empty scope and refuses to create a file if the service reports another page. This captures one scoped read. Concurrent changes can make the copy obsolete after the read.

The UTF-8 JSON object has `format: "lucid-memory-export"`, `version: 1`, `user_id` and `items`. Each item includes `id`, `text`, `metadata`, `created_at` and `updated_at` in UTC with milliseconds. A supplied `source_ref` is included when present. The file omits revision guards, prior versions, tombstones, receipts, credentials and cursors. Treat the file as private customer data, including any sensitive values already stored in text or metadata.

A successful command prints only an exported count. The command writes and syncs a private file, then publishes it with mode `0600` to a name that must be unused. Existing destinations and symlinks are preserved. Use an owner-only directory such as mode `0700`, with no symlinks along the destination path. On `export_scope_too_large`, choose an authorized user scope within the limit. On `export_private_destination_required`, choose a private existing directory. If `export_cleanup_failed` or `export_commit_uncertain` appears, inspect the destination before retrying because the complete file may already exist. Keep the directory and its ancestors stable during export. If the directory moves before writing, the command reports `export_destination_changed`. If it moves during publication, check the original directory for a complete private file. After a forced termination, inspect any `.lucid-memory-export-*.tmp` files in the private directory and remove abandoned files once you have confirmed no export still owns them. Choose a fresh name for any retry. An export is a separate operator-owned copy. Reconcile it with later deletion and expiry requirements.

## Verify a saved export offline

On Linux, use Python 3.12 with the example source. Supply the saved file's absolute path and the exact user ID you expected the exporter to select.

```sh
python3.12 -I examples/python/memory_example.py verify-export \
  --input "$export_dir/memory-v1.json" --expected-user-id "your-expected-user-id"
```

The verifier needs the standard library. It reads a regular file you own in an owner-only directory. Use an owner-only file mode such as `0600` and real directories along the path. Keep the file and directory stable while it runs. The reader accepts at most 32 MiB of UTF-8 JSON and 100 records, including an empty export. It checks the v1 field and metadata limits, UTC millisecond timestamps, descending creation and ID order, and that IDs are distinct. It compares the declared user ID exactly, including case. A successful result contains `version` and `verified`, the record count. The input contents and permissions stay intact.

Use the original private path on `export_private_input_required`. On `export_input_unreadable` or `export_input_changed`, verify access and the file's identity before retrying. On `export_input_too_large`, locate the original bounded export. On `export_scope_mismatch`, check the chosen file and expected ID. On `export_invalid_format` or `export_unsupported_version`, check the export source and format version. Failures emit one fixed code on stderr.

Treat a successful result as a structural preflight. Check provenance and any subsequent import authorization separately. A validated export remains a private operator-owned file.

The example provides focused terminal commands and useful exit codes. Print IDs and sanitized SDK errors, with memory bodies printed only on an explicit display operation. Keep dependency installation instructions in the example and SDK guides in agreement.
