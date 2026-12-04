import asyncio
import json
from pathlib import Path
from urllib.parse import parse_qsl

import httpx
import pytest

from lucidnodes_memory import AsyncMemoryClient, MemoryApiError, MemoryClient


MATRIX = json.loads(
    (Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/unicode-v1.json").read_text(encoding="utf-8")
)
assert MATRIX["format"] == 1
USER = "unicode-fixture"
REQUEST_ID = "af07bdcc-cb21-4aa7-8eb8-22066afb103c"
RECEIPT = {"id": REQUEST_ID, "created_at": "2026-01-02T03:04:05.678Z"}
EMPTY_PAGE = {"items": [], "next_cursor": None}


def _boundaries(limits, units, size_of):
    for field, limit in limits.items():
        for unit in units:
            for delta in MATRIX["deltas"]:
                size = limit + delta
                quotient, tail = divmod(size, unit["width"])
                value = unit["value"] * quotient + "x" * tail
                case_id = f"{field}-{unit['id']}-{size}"
                assert size_of(value) == size, case_id
                yield {"id": case_id, "field": field, "value": value, "valid": delta <= 0}


CASES = {case["id"]: case for case in (
    *_boundaries(MATRIX["byte_limits"], MATRIX["byte_units"], lambda value: len(value.encode("utf-8"))),
    *_boundaries(MATRIX["wire_limits"], MATRIX["wire_units"], len),
    *MATRIX["literal"],
)}


def _reply(code, payload):
    return httpx.Response(code, headers={"x-request-id": REQUEST_ID, "content-type": "application/json"},
                          content=json.dumps(payload, ensure_ascii=True).encode("ascii"))


def _requests(field, value):
    if field == "user_id":
        return "list", {"user_id": value}, EMPTY_PAGE
    if field == "cursor":
        return "list", {"user_id": USER, "cursor": value}, EMPTY_PAGE
    if field == "query":
        return "search", {"user_id": USER, "query": value}, {"items": []}
    if field.startswith("filter_"):
        metadata_equals = {"key": value if field == "filter_key" else "literal.key",
                           "value": value if field == "filter_value" else ""}
        return "search", {"user_id": USER, "query": "fixture", "metadata_equals": metadata_equals}, {"items": []}
    args = {"user_id": USER, "text": value if field == "text" else "fixture"}
    if field in {"metadata_key", "metadata_value"}:
        args["metadata"] = {value: "value"} if field == "metadata_key" else {"key": value}
    return "add", args, RECEIPT


def _exercise(handler, method, args):
    sent = []

    def observe(request):
        sent.append(dict(parse_qsl(request.url.query.decode("ascii"), keep_blank_values=True))
                    if request.method == "GET" else json.loads(request.content))
        return handler(request)

    options = {"base_url": "https://example.test", "api_key": "synthetic-unicode-key"}
    with MemoryClient(**options, transport=httpx.MockTransport(observe)) as client:
        try:
            result = getattr(client, method)(**args)
        except MemoryApiError as failure:
            result = failure
    yield "sync", result, sent.copy()
    sent.clear()

    async def async_request():
        async with AsyncMemoryClient(**options, transport=httpx.MockTransport(observe)) as client:
            try:
                return await getattr(client, method)(**args)
            except MemoryApiError as failure:
                return failure

    yield "async", asyncio.run(async_request()), sent.copy()


@pytest.mark.parametrize("case_id", [key for key, case in CASES.items() if not case["field"].startswith("error_")])
def test_unicode_request_matrix(case_id):
    case = CASES[case_id]
    method, expected, payload = _requests(case["field"], case["value"])
    args = {**expected, "idempotency_key": "unicode-case"} if method == "add" else expected
    for facade, value, sent in _exercise(lambda _request: _reply(201 if method == "add" else 200, payload), method, args):
        correct = (not isinstance(value, MemoryApiError) and sent == [expected] if case["valid"] else
                   isinstance(value, MemoryApiError) and value.kind == "validation" and not sent)
        if not correct:
            pytest.fail(f"{case_id} ({facade}): expected validation or exact wire value, saw {len(sent)} dispatches", pytrace=False)


@pytest.mark.parametrize("case_id", [key for key, case in CASES.items() if case["field"] == "cursor"])
def test_unicode_cursor_response_matrix(case_id):
    case = CASES[case_id]
    payload = {**EMPTY_PAGE, "next_cursor": case["value"]}
    for facade, value, sent in _exercise(lambda _request: _reply(200, payload), "list", {"user_id": USER}):
        correct = (getattr(value, "next_cursor", None) == case["value"] if case["valid"] else
                   isinstance(value, MemoryApiError) and value.kind == "response" and value.request_id == REQUEST_ID)
        if not correct or len(sent) != 1:
            pytest.fail(f"{case_id} ({facade}): unexpected cursor response outcome", pytrace=False)


@pytest.mark.parametrize("case_id", [key for key, case in CASES.items() if case["field"].startswith("error_")])
def test_unicode_error_response_matrix(case_id):
    case = CASES[case_id]
    code = case["value"] if case["field"] == "error_code" else "fixture_unknown"
    message = case["value"] if case["field"] == "error_message" else "Fixture detail"
    payload = {"error": {"code": code, "message": message, "request_id": REQUEST_ID}}
    for facade, value, sent in _exercise(lambda _request: _reply(400, payload), "list", {"user_id": USER}):
        correct = (isinstance(value, MemoryApiError) and value.kind == ("http" if case["valid"] else "response")
                   and value.request_id == REQUEST_ID and value.code == (code if case["valid"] else None)
                   and (not message or message not in str(value)))
        if not correct or len(sent) != 1:
            pytest.fail(f"{case_id} ({facade}): unexpected error response outcome", pytrace=False)
