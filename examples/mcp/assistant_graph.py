"""A one-shot, read-only LangGraph workflow for a trusted local host."""

import asyncio
from contextvars import Context
import json
import os
from pathlib import Path
import sys
from typing import TypedDict
from uuid import UUID

from langgraph.graph import END, START, StateGraph
from langsmith import tracing_context
from mcp import ClientSession, StdioServerParameters, types
from mcp.client.stdio import stdio_client


class State(TypedDict):
    arguments: dict
    result: dict


def _decode(reply: types.CallToolResult, limit: int, *, dashboard: bool = False) -> dict:
    # Do not forward diagnostics, arbitrary content blocks or extra private fields.
    failed = {"error": "search_failed"}
    if reply.isError:
        if len(reply.content) == 1 and isinstance(reply.content[0], types.TextContent):
            code = reply.content[0].text
            if code in {"invalid_arguments", "unauthenticated", "forbidden", "unavailable"}:
                return {"error": code}
        return failed
    data = reply.structuredContent
    keys = {"items", "request_id"} if dashboard else {"items"}
    if not data or data.keys() != keys or not isinstance(data["items"], list) or len(data["items"]) > limit:
        return failed
    if dashboard:
        try:
            request_id = UUID(data["request_id"])
        except (ValueError, TypeError, AttributeError):
            return failed
        if request_id.version != 4 or str(request_id) != data["request_id"]:
            return failed
    for item in data["items"]:
        if not isinstance(item, dict) or item.keys() != {"id", "text", "revision", "source_ref"}:
            return failed
        if not all(isinstance(item[k], str) and item[k] for k in ("id", "text")):
            return failed
        if not all(item[k] is None or isinstance(item[k], str) for k in ("revision", "source_ref")):
            return failed
    return data


async def _run(arguments: dict, server: StdioServerParameters, *, dashboard: bool) -> dict:
    async def retrieve(state: State) -> dict:
        async with stdio_client(server) as streams, ClientSession(*streams) as session:
            await session.initialize()
            reply = await session.call_tool("search_memories", state["arguments"])
        return {"result": _decode(reply, state["arguments"]["limit"], dashboard=dashboard)}

    with tracing_context(enabled=False, parent=False):
        builder = StateGraph(State)
        builder.add_node("retrieve", retrieve)
        builder.add_edge(START, "retrieve")
        builder.add_edge("retrieve", END)
        state = await builder.compile().ainvoke({"arguments": arguments})
        return state["result"]


async def recall(arguments: dict) -> dict:
    """Search within the process's trusted session. No caller-supplied identity."""
    return await _recall(arguments, dashboard=False)


async def _recall(arguments: dict, *, dashboard: bool) -> dict:
    invalid = {"error": "invalid_arguments"}
    if not isinstance(arguments, dict) or arguments.keys() - {"query", "limit"}:
        return invalid
    query, limit = arguments.get("query"), arguments.get("limit", 5)
    if type(limit) is not int or not 1 <= limit <= 10 or not isinstance(query, str) or not query.strip():
        return invalid
    try:
        if len(query.encode("utf-8")) > 1024:
            return invalid
    except UnicodeEncodeError:
        return invalid

    env = {k: os.environ.get(k, "") for k in ("MEMORY_BASE_URL", "MEMORY_API_KEY", "MEMORY_USER_ID")}
    if not all(value.strip() for value in env.values()):
        return {"error": "configuration_error"}
    args = ["-I", str(Path(__file__).resolve().with_name("server.py"))]
    if dashboard:
        args.append("--dashboard")
    server = StdioServerParameters(command=sys.executable, args=args, env=env)
    try:
        # A fresh context also keeps parent graph callbacks out of this private read.
        async with asyncio.timeout(20):
            run = _run({"query": query, "limit": limit}, server, dashboard=dashboard)
            return await asyncio.create_task(run, context=Context())
    except Exception:
        return {"error": "unavailable"}


if __name__ == "__main__":
    if sys.argv[1:] == ["--stdio"]:
        # A private pipe from the demo host, one search per process.
        result = asyncio.run(_recall(json.load(sys.stdin.buffer), dashboard=True))
        print(json.dumps(result))
        raise SystemExit
    result = asyncio.run(recall({"query": "deployment", "limit": 1}))
    if "error" in result:
        raise SystemExit(result["error"])
    print(f"Matches: {len(result['items'])}")
