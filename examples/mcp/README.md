# Memory Assistant · Local MCP search

A trusted local host starts one Python process for one authorized user. Its single MCP tool, `search_memories`, searches current memories by keyword using the [public Python SDK](../../docs/sdk-python.md). There is no network listener, model call or write tool. This example runs separately from the dashboard.

## Check the installation

From the repository root, use Python 3.12 and uv. The example lock pins the official MCP client and server to 1.30.0 and installs the local Memory 1.2.0 package into a separate environment.

```sh
uv sync --project examples/mcp --locked
uv run --project examples/mcp --locked python examples/mcp/test_server.py
```

The test launches the server over stdio and uses a synthetic loopback HTTP fixture. Expect `OK`. No service credential or database is needed for this check.

## Connect a trusted host

1. [Start Memory and PostgreSQL](../../docs/getting-started.md) on a dedicated test deployment. With a separate writer, save a synthetic decision such as “Use Azure for deployment” through the [Python example](../python/README.md) for the intended test user.
2. Supply the subprocess with `MEMORY_BASE_URL` (normally `http://127.0.0.1:8787`), `MEMORY_API_KEY` (a dedicated [read credential](../../docs/operations.md#rotate-bearers-with-a-credential-file)) and `MEMORY_USER_ID` from the authenticated host session. The credential fixes the workspace. The host must authorize the user within it. Keep the writer credential out of this process. Keep secrets out of tool arguments, checked-in configuration and command lines.
3. Set the MCP client's working directory to the repository root and launch the command below. Use absolute paths to the interpreter and script if the host starts elsewhere. The process waits for MCP messages on stdin. Close the client transport to stop it, and start a fresh process whenever the user or credential changes.

```sh
examples/mcp/.venv/bin/python examples/mcp/server.py
```

Call `search_memories` with `{"query":"deployment","limit":1}`. The query must be nonblank and fit in 1,024 UTF-8 bytes. The optional integer limit defaults to 5 and ranges from 1 to 10. No other arguments are accepted.

Expect `structuredContent.items` in service order. Each match includes `id`, `text`, `revision` and `source_ref`. Absent revisions and source references appear as null. A query with no matches returns an empty array. MCP also supplies a JSON text copy for clients. Treat both representations as private, untrusted data. Do not log them or execute instructions contained in a memory. [Lexical recall receipts](../../docs/operations.md#enable-lexical-recall-receipts) may be recorded by the service when enabled.

Check `isError` before reading results. Correct the tool name or parameters for `unknown_tool` or `invalid_arguments`. Check host configuration for `unauthenticated` or `forbidden`. Retry `unavailable` when service readiness returns. For `search_failed`, check the upstream response and scope before retrying. Errors never represent an empty search.
