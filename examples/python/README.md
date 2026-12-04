# Python integration example

Run the terminal example with the public Python SDK. The workspace gate verifies this source against a clean installation of the SDK wheel. See [workspace verification](../../docs/development.md#install-and-build).

This example shows the `lucidnodes_memory` Python SDK connecting to the same self-hosted Memory service as the TypeScript examples. Python 3.12 is the initial target. The example exercises HTTP from a Python process and uses synthetic private test configuration. Use dedicated synthetic data for the walkthrough.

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

The example should provide focused terminal commands and useful exit codes. Print IDs and sanitized SDK errors, with memory bodies printed only on an explicit display operation. Keep dependency installation instructions in the example and SDK guides in agreement.
