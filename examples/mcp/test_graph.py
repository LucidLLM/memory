"""Run an installed LangGraph node through MCP to the synthetic HTTP fixture."""

import asyncio
from http.server import HTTPServer
import os
import threading
import unittest
from unittest.mock import patch

from mcp import types

from assistant_graph import _decode, _recall, recall
from test_server import Fixture, ID, ITEM


class GraphTest(unittest.TestCase):
    def test_boundary(self):
        for arguments in (None, {}, {"query": " "}, {"query": "é" * 513}, {"query": 1},
                          *({"query": "x", "limit": v} for v in [True, 0, 11, "1", None]),
                          *({"query": "x", k: "other"} for k in ["workspace_id", "user_id", "api_key", "tool"])):
            self.assertEqual(asyncio.run(recall(arguments)), {"error": "invalid_arguments"})
        with patch.dict(os.environ, {"MEMORY_USER_ID": ""}):
            self.assertEqual(asyncio.run(recall({"query": "deployment"})), {"error": "configuration_error"})

    def test_invalid_tool_results(self):
        for data in (None, {}, {"items": {}}, {"items": [{}]}, {"items": [ITEM]}, {"items": [], "extra": True}):
            reply = types.CallToolResult(content=[], structuredContent=data)
            self.assertEqual(_decode(reply, 1), {"error": "search_failed"})
        reply = types.CallToolResult(isError=True, content=[types.TextContent(type="text", text="private")])
        self.assertEqual(_decode(reply, 1), {"error": "search_failed"})

    def test_graph(self):
        with HTTPServer(("127.0.0.1", 0), Fixture) as http:
            http.calls = []
            worker = threading.Thread(target=http.serve_forever)
            worker.start()
            env = {"MEMORY_BASE_URL": f"http://127.0.0.1:{http.server_port}",
                   "MEMORY_USER_ID": "owner", "MEMORY_API_KEY": "test-reader",
                   "LANGSMITH_TRACING": "true", "LANGSMITH_ENDPOINT": f"http://127.0.0.1:{http.server_port}"}
            try:
                with patch.dict(os.environ, env):
                    asyncio.run(self.exercise(http))
            finally:
                http.shutdown()
                worker.join()

    async def exercise(self, http):
        query = {"query": "deployment"}
        http.reply = 200, {"items": [ITEM]}
        result = await recall(query)
        self.assertEqual(result, {"items": [
            {"id": ID, "text": ITEM["text"], "revision": None, "source_ref": None}
        ]})
        self.assertEqual(http.calls, [("/v1/memories/search", "Bearer test-reader",
                                       {**query, "user_id": "owner", "limit": 5})])
        http.reply = 200, {"items": []}
        self.assertEqual(await recall({**query, "limit": 1}), {"items": []})
        self.assertEqual(http.calls[-1][2]["limit"], 1)
        http.reply = 503, {"error": {"request_id": ID, "code": "unavailable", "message": "private"}}
        self.assertEqual(await recall(query), {"error": "unavailable"})
        self.assertEqual(len(http.calls), 3)

        # The dashboard correlates exactly one validated search, even on an empty page.
        request_id = "afb87a7d-9430-4012-9f00-bfc586028097"
        http.request_ids = [request_id]
        self.assertEqual(await _recall(query, dashboard=True), {"error": "unavailable"})
        http.reply = 200, {"items": [ITEM]}
        self.assertEqual(await _recall(query, dashboard=True), {**result, "request_id": request_id})
        http.reply = 200, {"items": []}
        for headers in ([], ["private"], [ID, request_id], [ID.upper()], [ID.replace("-4452-", "-5452-")]):
            http.request_ids = headers
            self.assertEqual(await _recall(query, dashboard=True), {"error": "search_failed"})
        http.request_ids = [ID]
        self.assertEqual(await _recall(query, dashboard=True), {"items": [], "request_id": ID})
        self.assertEqual(await recall(query), {"items": []})


if __name__ == "__main__":
    unittest.main()
