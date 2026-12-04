"""Verify the terminal example against the public SDK's HTTP request boundary."""

import json
from pathlib import Path
import runpy
import sys

import httpx
import pytest

import lucidnodes_memory
from lucidnodes_memory import MemoryClient


_EXAMPLE = Path(__file__).resolve().parents[3] / "examples/python/memory_example.py"
_BASE = "http://127.0.0.1:8787"
_KEY = "synthetic-cli-api-key"
_OWNER = "fixture-operator"
_REPLAY = "quality-cli-replay-01"
_ID = "a26692a0-ac1d-45d8-9289-f5aa035b8aa9"
_REQUEST_ID = "d6a682d7-7ad5-4560-b55f-a0ee87c35bf6"
_TIME = "2026-01-02T03:04:05.678Z"
_PATH = "/v1/memories"
_TEXT = "Synthetic notebook text."
_RECEIPT = {"id": _ID, "created_at": _TIME}
_MEMORY = {
    **_RECEIPT, "user_id": _OWNER, "text": _TEXT, "metadata": {"Note": True}, "updated_at": _TIME,
}


@pytest.fixture
def online_example(monkeypatch):
    monkeypatch.setenv("MEMORY_BASE_URL", _BASE)
    monkeypatch.setenv("MEMORY_API_KEY", _KEY)
    monkeypatch.setenv("MEMORY_USER_ID", _OWNER)
    monkeypatch.setenv("MEMORY_IDEMPOTENCY_KEY", _REPLAY)
    return runpy.run_path(str(_EXAMPLE))["main"]


@pytest.mark.parametrize("missing", ["MEMORY_BASE_URL", "MEMORY_API_KEY", "MEMORY_USER_ID"])
def test_online_cli_requires_complete_environment_before_client(online_example, missing, monkeypatch, capsys):
    def unexpected_client(**_settings):
        pytest.fail("Missing configuration must prevent client construction")

    monkeypatch.delenv(missing)
    monkeypatch.setattr(lucidnodes_memory, "MemoryClient", unexpected_client)
    monkeypatch.setattr(sys, "argv", ["memory_example.py", "status"])
    with pytest.raises(SystemExit, match="Set MEMORY_BASE_URL, MEMORY_API_KEY and MEMORY_USER_ID."):
        online_example()
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize(
    "arguments,wire,reply,printed",
    [
        (
            ["add", _TEXT],
            ("POST", _PATH, {}, {"user_id": _OWNER, "text": _TEXT}, _REPLAY),
            (201, _RECEIPT),
            {"id": _ID},
        ),
        (
            ["search", "notebook"],
            ("POST", f"{_PATH}/search", {}, {"user_id": _OWNER, "query": "notebook"}, None),
            (200, {"items": [_MEMORY]}),
            {"ids": [_ID]},
        ),
        (
            ["list"],
            ("GET", _PATH, {"user_id": _OWNER}, None, None),
            (200, {"items": [_MEMORY], "next_cursor": None}),
            {"ids": [_ID]},
        ),
        (
            ["get", _ID],
            ("GET", f"{_PATH}/{_ID}", {"user_id": _OWNER}, None, None),
            (200, _MEMORY),
            {"id": _ID},
        ),
        (
            ["show", _ID],
            ("GET", f"{_PATH}/{_ID}", {"user_id": _OWNER}, None, None),
            (200, _MEMORY),
            {"id": _ID, "text": _TEXT, "metadata": {"Note": True}},
        ),
        (
            ["update", _ID, "Synthetic revised text."],
            ("PATCH", f"{_PATH}/{_ID}", {"user_id": _OWNER}, {"text": "Synthetic revised text."}, None),
            (200, {**_MEMORY, "text": "Synthetic revised text."}),
            {"id": _ID},
        ),
        (
            ["delete", _ID],
            ("DELETE", f"{_PATH}/{_ID}", {"user_id": _OWNER}, None, None),
            (204, None),
            {"id": _ID, "deleted": True},
        ),
    ],
    ids=["add", "search", "list", "get", "show", "update", "delete"],
)
def test_online_cli_sends_exact_scoped_request_and_projects_output(
    online_example, arguments, wire, reply, printed, monkeypatch, capsys,
):
    requests = []

    def respond(request):
        requests.append(request)
        status, data = reply
        headers = {"X-Request-Id": _REQUEST_ID}
        if data is None:
            return httpx.Response(status, headers=headers)
        return httpx.Response(status, headers=headers, json=data)

    transport = httpx.MockTransport(respond)

    def connected_client(*, base_url, api_key):
        return MemoryClient(base_url=base_url, api_key=api_key, transport=transport)

    monkeypatch.setattr(lucidnodes_memory, "MemoryClient", connected_client)
    monkeypatch.setattr(sys, "argv", ["memory_example.py", *arguments])
    assert online_example() == 0
    captured = capsys.readouterr()
    assert captured.err == ""
    assert len(requests) == 1
    request = requests[0]
    method, path, query, body, replay_key = wire
    assert f"{request.url.scheme}://{request.url.netloc.decode()}" == _BASE
    assert (request.method, request.url.path, list(request.url.params.multi_items())) == (
        method, path, list(query.items()),
    )
    assert (json.loads(request.content) if request.content else None) == body
    assert request.headers["Authorization"] == f"Bearer {_KEY}"
    assert request.headers.get("Idempotency-Key") == replay_key, "the command must preserve the caller replay key"
    assert json.loads(captured.out) == printed, "only the documented output fields may be displayed"
