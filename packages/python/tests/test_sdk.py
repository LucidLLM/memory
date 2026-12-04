import asyncio
from datetime import UTC
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
from pathlib import Path
from threading import Thread
import time
from urllib.parse import parse_qsl, quote_plus

import httpx
import pytest

from lucidnodes_memory import AsyncMemoryClient, MemoryApiError, MemoryClient, SearchExplanation

_FIXTURE = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/sdk-http.json").read_text())
_KEY = "synthetic-bearer"
_BASE = "https://example.test/memory-host"
_ID = _FIXTURE["request_id"]
_USER = "fixture +/青"


def reply(status, body=None, *, request_id=_ID, media="application/json", raw=None):
    headers = {"x-request-id": request_id, "content-type": media}
    if raw is not None:
        return httpx.Response(status, headers=headers, content=raw)
    return httpx.Response(status, headers=headers, json=body) if body is not None else httpx.Response(status, headers=headers)


def check_request(request, vector):
    expected = vector["request"]
    assert request.url.path == "/memory-host" + expected["path"]
    assert dict(parse_qsl(request.url.query.decode())) == expected["query"]
    assert request.method == expected["method"]
    assert request.headers.get("authorization") == (f"Bearer {_KEY}" if expected["protected"] else None)
    assert request.headers.get("idempotency-key") == expected["idempotency_key"]
    assert (json.loads(request.content) if request.content else None) == expected["body"]


def check_result(which, result, wire):
    if which == "previous":
        assert result.current_revision == wire["current_revision"]
        if wire["previous"] is None:
            assert result.previous is None
        else:
            assert result.previous.revision == wire["previous"]["revision"]
            assert result.previous.text == wire["previous"]["text"]
            assert result.previous.metadata == wire["previous"]["metadata"]
            assert result.previous.updated_at.tzinfo is UTC
            assert not hasattr(result.previous, "future")
    if which == "delete":
        assert result is None
    if which in ("health", "ready"):
        assert result.status == "ok"
        assert not hasattr(result, "futureField")
    if which == "add":
        assert result.id == _ID
        assert result.created_at.tzinfo is UTC
    if which in ("list", "search", "get", "update"):
        memory = result.items[0] if which in ("list", "search") else result
        assert memory.user_id == _USER
        assert memory.created_at.tzinfo is UTC
        assert memory.metadata["MixedCase"]["__proto__"] is True
        assert memory.updated_at == memory.created_at
        assert not hasattr(memory, "futureField")
        expected = wire["items"][0] if which in ("list", "search") else wire
        assert memory.source_ref == expected.get("source_ref")
        assert memory.revision == expected.get("revision")
    if which == "list":
        assert result.next_cursor is None
    if which == "search":
        explanation = wire.get("explanation")
        assert result.explanation == (SearchExplanation(**explanation) if explanation else None)


@pytest.mark.parametrize("vector", _FIXTURE["vectors"], ids=lambda vector: vector["call"])
def test_shared_sdk_vectors_in_sync_and_async(vector):
    calls = []
    async def handler(request):
        check_request(request, vector)
        calls.append(request.method)
        return reply(**vector["response"])

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        check_result(vector["call"], getattr(client, vector["call"])(**vector["args"]), vector["response"]["body"])

    async def exercise():
        async with AsyncMemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
            check_result(vector["call"], await getattr(client, vector["call"])(**vector["args"]), vector["response"]["body"])
    asyncio.run(exercise())
    assert calls == [vector["request"]["method"]] * 2


def test_invalid_search_cutoffs_never_reach_transport():
    contract = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())

    def handler(request):
        raise AssertionError("Unexpected request.")

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for vector in contract["schemas"]:
            if vector["schema"] == "Search" and not vector["valid"] and "created_from" in vector["input"]:
                with pytest.raises(MemoryApiError) as caught:
                    client.search(user_id=_USER, query="fact", created_from=vector["input"]["created_from"])
                assert caught.value.kind == "validation"


def test_invalid_metadata_filters_never_reach_transport():
    contract = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())

    def handler(request):
        raise AssertionError("Unexpected request.")

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for vector in contract["schemas"]:
            if vector["schema"] == "Search" and not vector["valid"] and "metadata_equals" in vector["input"]:
                with pytest.raises(MemoryApiError) as caught:
                    client.search(user_id=_USER, query="fact", metadata_equals=vector["input"]["metadata_equals"])
                assert caught.value.kind == "validation"


@pytest.mark.parametrize("vector", _FIXTURE["errors"], ids=lambda vector: str(vector["status"]))
def test_safe_error_envelopes(vector):
    calls = []
    def handler(request):
        calls.append(request)
        return reply(vector["status"], vector.get("body"), request_id=vector.get("request_id", _ID),
                     media=vector.get("content_type", "application/json"), raw=vector.get("raw"))
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(MemoryApiError) as caught:
            client.health()
    fault = caught.value
    assert fault.kind == vector["kind"]
    assert fault.status == vector["status"]
    assert fault.request_id == vector.get("request_id", _ID)
    assert fault.code == vector.get("code")
    assert fault.retryable is vector.get("retryable", False)
    assert fault.__cause__ is None and fault.__context__ is None
    assert "Synthetic" not in str(fault) and _KEY not in repr(fault)
    assert len(calls) == 1


def test_explained_search_fails_closed_on_malformed_and_unsupported_responses():
    attempts = []
    status = 200
    payload = None

    def handler(request):
        args = json.loads(request.content)
        attempts.append(args["explain"])
        assert args["explain"] is True
        return reply(status, payload)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for invalid in (None, 1, "true", {}):
            with pytest.raises(MemoryApiError) as caught:
                client.search(user_id=_USER, query="fixture", source_ref="Notebook.Page-12", explain=invalid)
            assert caught.value.kind == "validation"
        assert attempts == []
        for payload in _FIXTURE["invalid_search_explanations"].values():
            with pytest.raises(MemoryApiError) as caught:
                client.search(user_id=_USER, query="fixture", source_ref="Notebook.Page-12", explain=True)
            assert caught.value.kind == "response" and caught.value.request_id == _ID
        assert len(attempts) == len(_FIXTURE["invalid_search_explanations"])
        status = 400
        payload = {"error": {"code": "validation_error", "message": "Check the request fields.", "request_id": _ID}}
        with pytest.raises(MemoryApiError) as caught:
            client.search(user_id=_USER, query="fixture", source_ref="Notebook.Page-12", explain=True)
        assert caught.value.status == 400 and caught.value.code == "validation_error" and not caught.value.retryable
    assert len(attempts) == len(_FIXTURE["invalid_search_explanations"]) + 1


def test_outbound_validation_and_generated_idempotency_keys():
    keys = []
    def handler(request):
        keys.append(request.headers.get("idempotency-key"))
        if len(keys) == 1:
            raise httpx.ReadError("Synthetic private diagnostic " + _KEY, request=request)
        return reply(201, {"id": _ID, "created_at": "2026-01-02T03:04:05.678Z"})
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        invalid = [
            lambda: client.add(user_id=_USER, text=" "),
            lambda: client.add(user_id=_USER, text="fact", metadata=None),
            lambda: client.add(user_id=_USER, text="fact", metadata={"n": 9_007_199_254_740_992}),
            lambda: client.add(user_id=_USER, text="\ud800"),
            lambda: client.list(user_id=_USER, limit=True),
            lambda: client.search(user_id=_USER, query="fact", source_ref=None),
            lambda: client.search(user_id=_USER, query="fact", source_ref=""),
            lambda: client.search(user_id=_USER, query="fact", source_ref="space "),
            lambda: client.search(user_id=_USER, query="fact", source_ref="source/ref"),
            lambda: client.search(user_id=_USER, query="fact", source_ref="x" * 129),
            lambda: client.update(user_id=_USER, id=_ID, patch={"text": None}),
            lambda: client.update(user_id=_USER, id=_ID, patch={}),
            lambda: client.get(user_id=_USER, id="../"),
        ]
        for operation in invalid:
            with pytest.raises(MemoryApiError) as caught:
                operation()
            assert caught.value.kind == "validation"
        assert keys == []
        with pytest.raises(MemoryApiError) as caught:
            client.add(user_id=_USER, text="fact")
        assert caught.value.kind == "network" and not caught.value.retryable
        assert caught.value.__context__ is None
        assert _KEY not in str(caught.value)
        assert client.add(user_id=_USER, text="fact").id == _ID
    assert len(keys) == 2 and keys[0] != keys[1] and all(keys)


@pytest.mark.parametrize("base_url", [
    "http://example.test", "https://name:password@example.test", _BASE + "#fragment",
    _BASE + "?bad", _BASE + "/../unsafe", _BASE + "/%2f", _BASE + "\\other", _BASE + "/%2e",
])
def test_unsafe_base_urls_are_rejected(base_url):
    with pytest.raises(MemoryApiError) as caught:
        MemoryClient(base_url=base_url, api_key=_KEY)
    assert caught.value.kind == "validation"


def test_unexpected_success_body_and_non_utc_timestamp_are_rejected():
    def reply_with_bytes(_request):
        return httpx.Response(204, content=b"not empty", headers={"x-request-id": _ID})
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(reply_with_bytes)) as client:
        with pytest.raises(MemoryApiError, match="invalid response"):
            client.delete(user_id=_USER, id=_ID)
    def invalid_date(_request):
        return reply(201, {"id": _ID, "created_at": "2026-01-02 03:04:05.678+00:00"})
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(invalid_date)) as client:
        with pytest.raises(MemoryApiError, match="invalid response"):
            client.add(user_id=_USER, text="fact")


def test_owned_handles_close_and_borrowed_handles_are_left_open(monkeypatch):
    class TrackingTransport(httpx.MockTransport):
        closed = False
        async def aclose(self):
            self.closed = True
    transport = TrackingTransport(lambda request: reply(200, {"status": "ok"}))

    def make_owned(*, trust_env):
        assert trust_env is False
        return TrackingTransport(lambda request: reply(200, {"status": "ok"}))

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", make_owned)

    async def exercise():
        client = AsyncMemoryClient(base_url=_BASE, api_key=_KEY)
        async with client:
            assert (await client.health()).status == "ok"
            owned = client._transport
            assert not owned.closed
        assert owned.closed
        async with AsyncMemoryClient(base_url=_BASE, api_key=_KEY, transport=transport) as borrowed:
            assert (await borrowed.health()).status == "ok"
        assert not transport.closed
        await client.aclose()
        with pytest.raises(MemoryApiError):
            await client.health()

        def inspect_no_ambient_auth(request):
            assert "authorization" not in request.headers
            return reply(200, {"status": "ok"})
        async with httpx.AsyncClient(transport=httpx.MockTransport(inspect_no_ambient_auth),
                                     auth=("synthetic", "ignored"), follow_redirects=True) as injected:
            async with AsyncMemoryClient(base_url=_BASE, api_key=_KEY, client=injected) as scoped:
                assert (await scoped.health()).status == "ok"
            assert not injected.is_closed

    asyncio.run(exercise())
    sync = MemoryClient(base_url=_BASE, api_key=_KEY, transport=transport)
    sync.close()
    sync.close()
    with pytest.raises(MemoryApiError):
        sync.health()


def test_async_caller_cancellation_propagates_and_sync_refuses_running_loop():
    async def exercise():
        entered = asyncio.Event()
        finished = asyncio.Event()
        async def hold(_request):
            entered.set()
            try:
                await asyncio.sleep(5)
            finally:
                finished.set()
        async with AsyncMemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(hold)) as client:
            task = asyncio.create_task(client.health())
            await entered.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert finished.is_set()
        with pytest.raises(MemoryApiError):
            MemoryClient(base_url=_BASE, api_key=_KEY).health()

    asyncio.run(exercise())


@pytest.fixture
def servers():
    running = []
    def start(handle):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass
            def do_GET(self):
                handle(self)
            def do_POST(self):
                handle(self)
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = Thread(target=lambda: server.serve_forever(poll_interval=0.02), daemon=True)
        thread.start()
        running.append((server, thread))
        return f"http://127.0.0.1:{server.server_port}"
    yield start
    for server, thread in reversed(running):
        server.shutdown()
        server.server_close()
        thread.join(1)


def test_real_redirect_has_no_second_hop_even_with_injected_redirect_default(servers):
    hits = []
    def sink(handler):
        hits.append(handler.path)
        handler.send_response(200)
        handler.end_headers()
    target = servers(sink)
    def redirect(handler):
        handler.send_response(307 if handler.command == "POST" else 308)
        handler.send_header("Location", target + "/unused")
        handler.end_headers()
    base = servers(redirect)
    with MemoryClient(base_url=base, api_key=_KEY) as client:
        with pytest.raises(MemoryApiError) as caught:
            client.add(user_id=_USER, text="fact")
        assert caught.value.kind == "redirect" and caught.value.status == 307
    async def exercise():
        async with httpx.AsyncClient(follow_redirects=True, trust_env=False) as injected:
            async with AsyncMemoryClient(base_url=base, api_key=_KEY, client=injected) as client:
                with pytest.raises(MemoryApiError) as caught:
                    await client.get(user_id=_USER, id=_ID)
                assert caught.value.kind == "redirect" and caught.value.status == 308
    asyncio.run(exercise())
    assert hits == []


def test_real_trickled_body_spends_a_single_deadline_in_both_facades(servers):
    def trickle(handler):
        body = b'{"status":"ok","extra":"' + b'a' * 60 + b'"}'
        handler.send_response(200)
        handler.send_header("X-Request-Id", _ID)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(body)))
        handler.end_headers()
        try:
            for byte in body:
                handler.wfile.write(bytes([byte]))
                handler.wfile.flush()
                time.sleep(0.019)
        except (BrokenPipeError, ConnectionResetError):
            pass
    base = servers(trickle)
    started = time.monotonic()
    with MemoryClient(base_url=base, api_key=_KEY) as client:
        with pytest.raises(MemoryApiError) as caught:
            client.health(timeout=0.1)
        assert caught.value.kind == "timeout" and caught.value.retryable
    assert time.monotonic() - started < 0.8
    async def exercise():
        async with AsyncMemoryClient(base_url=base, api_key=_KEY, timeout=0.1) as client:
            with pytest.raises(MemoryApiError) as caught:
                await client.health()
            assert caught.value.kind == "timeout"
    asyncio.run(exercise())


@pytest.mark.parametrize("location", ["http://example.test:bad/a", "http://example.test/a\n"])
def test_invalid_redirect_location_is_terminal_with_and_without_borrowed_client(location):
    attempts = 0

    def handler(_request):
        nonlocal attempts
        attempts += 1
        return httpx.Response(302, headers={"Location": location})

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(MemoryApiError) as caught:
            client.health()
        assert caught.value.kind == "redirect" and caught.value.status == 302 and not caught.value.retryable

    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as transport:
            async with AsyncMemoryClient(base_url=_BASE, api_key=_KEY, client=transport) as client:
                with pytest.raises(MemoryApiError) as caught:
                    await client.health()
                assert caught.value.kind == "redirect" and not caught.value.retryable
                assert caught.value.__context__ is None and location not in str(caught.value)

    asyncio.run(exercise())
    assert attempts == 2


def test_owned_transport_logs_omit_query_scope_and_cursor(servers, caplog):
    cursor = "synthetic-private-cursor"
    body = b'{"items":[],"next_cursor":null}'

    def listing(handler):
        assert cursor in handler.path and quote_plus(_USER) in handler.path
        handler.send_response(200)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("X-Request-Id", _ID)
        handler.end_headers()
        handler.wfile.write(body)

    base = servers(listing)
    with caplog.at_level(logging.DEBUG), MemoryClient(base_url=base, api_key=_KEY) as client:
        assert client.list(user_id=_USER, cursor=cursor).items == []
    assert caplog.records
    for value in (cursor, _USER, quote_plus(_USER), _KEY):
        assert value not in caplog.text


@pytest.mark.parametrize(
    "case,operation,status,code,header,body_id,kind,retryable",
    [
        ("get-503-unavailable", "get", 503, "unavailable", _ID, _ID, "http", True),
        ("search-503-unavailable", "search", 503, "unavailable", _ID, _ID, "http", True),
        ("add-503-unavailable", "add", 503, "unavailable", _ID, _ID, "http", False),
        ("update-503-unavailable", "update", 503, "unavailable", _ID, _ID, "http", False),
        ("read-500-unavailable", "get", 500, "unavailable", _ID, _ID, "http", False),
        ("read-503-other-code", "get", 503, "future_safe_code", _ID, _ID, "http", False),
        ("mismatched-error-id", "get", 404, "not_found", _ID, "00000000-0000-4000-8000-000000000000", "response", False),
        ("invalid-error-id", "get", 503, "unavailable", "synthetic-invalid-id", "synthetic-invalid-id", "response", False),
        ("invalid-success-id", "health", 200, None, "synthetic-invalid-id", None, "response", False),
    ],
    ids=[
        "get-503-unavailable", "search-503-unavailable", "add-503-unavailable", "update-503-unavailable",
        "read-500-unavailable", "read-503-other-code", "mismatched-error-id", "invalid-error-id", "invalid-success-id",
    ],
)
def test_response_correlation_and_read_retryability(case, operation, status, code, header, body_id, kind, retryable):
    args = {
        "get": {"user_id": _USER, "id": _ID},
        "search": {"user_id": _USER, "query": "fact"},
        "add": {"user_id": _USER, "text": "fact", "idempotency_key": "fixture-retry"},
        "update": {"user_id": _USER, "id": _ID, "patch": {"text": "fact", "if_revision": _ID}},
        "health": {},
    }[operation]
    method = {"get": "GET", "search": "POST", "add": "POST", "update": "PATCH", "health": "GET"}[operation]
    marker = f"Wire response [{case}]"
    calls = []
    upstream = "Synthetic upstream error message"

    def handler(request):
        calls.append((request.method, request.headers.get("authorization")))
        body = {"status": "ok"} if status == 200 else {
            "error": {"code": code, "message": upstream, "request_id": body_id}
        }
        return reply(status, body, request_id=header)

    def assert_outcome(fault):
        assert fault is not None, marker
        assert (fault.kind, fault.status, fault.request_id, fault.code) == (
            kind, status, _ID if header == _ID else None, code if kind == "http" else None,
        ), marker
        assert fault.retryable is retryable, marker
        assert fault.__cause__ is None and fault.__context__ is None
        assert all(value not in repr(fault) and value not in str(fault) for value in (
            upstream, _KEY, "synthetic-invalid-id",
        ))

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        fault = None
        try:
            getattr(client, operation)(**args)
        except MemoryApiError as error:
            fault = error
        assert_outcome(fault)
    assert len(calls) == 1

    async def exercise():
        async with AsyncMemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
            fault = None
            try:
                await getattr(client, operation)(**args)
            except MemoryApiError as error:
                fault = error
            assert_outcome(fault)

    asyncio.run(exercise())
    assert len(calls) == 2
    expected = (method, None if operation == "health" else f"Bearer {_KEY}")
    matches = all(request == expected for request in calls)
    assert matches, "SDK request method and credential scope"
