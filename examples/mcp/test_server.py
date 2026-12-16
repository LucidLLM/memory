"""Exercise the installed MCP client and real stdio server against a local HTTP fixture."""

import asyncio
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import sys
import tempfile
import threading
import unittest

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ID = "dd437e81-a67f-4452-bb3e-fbc3538accf4"
STAMP = "2026-12-01T00:00:00.000Z"
ITEM = {
    "user_id": "owner", "text": "Deployment decision", "metadata": {"private": "omit"},
    "created_at": STAMP, "updated_at": STAMP, "id": ID,
}


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append((self.path, self.headers.get("Authorization"), body))
        status, response = self.server.reply
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        for value in getattr(self.server, "request_ids", [ID]):
            self.send_header("X-Request-Id", value)
        self.end_headers()
        self.wfile.write(json.dumps(response).encode())


class StdioTest(unittest.TestCase):
    def test_search(self):
        with HTTPServer(("127.0.0.1", 0), Fixture) as http, tempfile.TemporaryFile(mode="w+") as errors:
            http.calls = []
            worker = threading.Thread(target=http.serve_forever)
            worker.start()
            try:
                asyncio.run(self.exercise(http, errors))
            finally:
                http.shutdown()
                worker.join()
            errors.seek(0)
            self.assertFalse(errors.read(), "unexpected protocol diagnostics")

    async def exercise(self, http, errors):
        params = StdioServerParameters(
            command=sys.executable, args=[str(Path(__file__).with_name("server.py"))],
            env={"MEMORY_BASE_URL": f"http://127.0.0.1:{http.server_port}",
                 "MEMORY_API_KEY": "test-reader", "MEMORY_USER_ID": "owner"},
        )
        async with asyncio.timeout(30), stdio_client(params, errlog=errors) as streams, ClientSession(*streams) as session:
            await session.initialize()
            tools = (await session.list_tools()).tools
            self.assertEqual([t.name for t in tools], ["search_memories"])
            self.assertTrue(tools[0].annotations.readOnlyHint)
            self.assertFalse(tools[0].inputSchema["additionalProperties"])

            async def rejected(arguments, code, name="search_memories"):
                result = await session.call_tool(name, arguments)
                self.assertTrue(result.isError)
                self.assertIsNone(result.structuredContent)
                self.assertEqual([c.text for c in result.content], [code])

            query = {"query": "deployment"}
            for field in ("user_id", "workspace_id", "api_key", "base_url"):
                await rejected({**query, field: "untrusted"}, "invalid_arguments")
            for value in (0, 11, True, "2", 1.5, None):
                await rejected({**query, "limit": value}, "invalid_arguments")
            for value in (" ", "é" * 513, 1, None):
                await rejected({"query": value}, "invalid_arguments")
            await rejected({}, "invalid_arguments")
            await rejected(query, "unknown_tool", "add_memory")
            self.assertEqual(len(http.calls), 0)

            http.reply = 200, {"items": [ITEM]}
            result = await session.call_tool("search_memories", query)
            self.assertFalse(result.isError)
            self.assertEqual(result.structuredContent, {"items": [
                {"id": ID, "text": ITEM["text"], "revision": None, "source_ref": None}
            ]})
            self.assertEqual(http.calls, [("/v1/memories/search", "Bearer test-reader",
                                          {**query, "user_id": "owner", "limit": 5})])
            http.reply = 200, {"items": []}
            empty = await session.call_tool("search_memories", {**query, "limit": 10})
            self.assertFalse(empty.isError)
            self.assertEqual(empty.structuredContent, {"items": []})
            self.assertEqual(http.calls[-1][2]["limit"], 10)

            for items in ([{**ITEM, "user_id": "sibling"}], [ITEM, ITEM], [{}]):
                http.reply = 200, {"items": items}
                await rejected({**query, "limit": 1}, "search_failed")
            for status, code in ((401, "unauthenticated"), (403, "forbidden"), (503, "unavailable"), (500, "search_failed")):
                http.reply = status, {"error": {"request_id": ID, "message": "private", "code": "private"}}
                await rejected(query, code)


if __name__ == "__main__":
    unittest.main()
