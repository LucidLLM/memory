# Memory Assistant · Local MCP search

A trusted local host starts one Python process for one authorized user. Its single MCP tool, `search_memories`, searches current memories by keyword using the [public Python SDK](../../docs/sdk-python.md). There is no network listener, model call or write tool. Run it on its own or through the [optional dashboard assistant](../../docs/demo.md#enable-the-dashboard-assistant).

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

## Run the LangGraph example

The optional `graph` group adds LangGraph 1.3.3. From the repository root, install it alongside MCP and test the compiled graph with a synthetic loopback service.

```sh
uv sync --project examples/mcp --locked --group graph
uv run --project examples/mcp --locked --group graph python examples/mcp/test_graph.py
```

Expect `OK`. For a live read, set the three host environment variables described above for one authorized test user. Start Memory with the synthetic deployment decision saved for that user, then run the following command.

```sh
uv run --project examples/mcp --locked --group graph python examples/mcp/assistant_graph.py
```

The graph launches the local MCP server, calls `search_memories` with the keyword `deployment` and a limit of one, and closes the transport on exit. Expect `Matches: 1` for that decision or `Matches: 0` for an empty scope. Errors exit nonzero with a fixed code. For `configuration_error`, check the host environment. The graph gives the read 20 seconds before cancellation. A timeout or disconnected server reports `unavailable`.

In a trusted Python process, import `recall` from `assistant_graph` in this directory. Use `await recall({"query": "deployment", "limit": 5})` to receive the ordered `{"items": [...]}` projection described above or `{"error": "…"}` on failure. The example binds one identity per host process. Never switch environment variables between concurrent requests. Keep results private and out of logs. The graph disables automatic LangSmith tracing, has no checkpointer and calls no model. It exposes only lexical recall. The default MCP installation remains independent of the optional graph group.

The dashboard host uses `assistant_graph.py --stdio` over private pipes for one JSON request and one JSON result. The result can contain memory text. Keep this mode out of terminal output and logs. The ordinary command above still prints only a count or a fixed error code.

In this private dashboard mode, the graph starts the server with `--dashboard`. A task-local HTTPX transport captures the Memory service’s `X-Request-Id`. The graph returns `request_id` alongside `items` only after a successful scoped read with a canonical lowercase version 4 UUID. A missing or invalid service ID fails the search. The [operator check](../../docs/demo.md#check-an-assistant-search-receipt) compares that ID and the result revisions with a separately authorized database lookup. Ordinary tool calls and `recall` keep their existing result shape.
