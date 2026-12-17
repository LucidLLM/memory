import asyncio
from dataclasses import asdict
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
from pathlib import Path
from threading import Thread
import time
from urllib.parse import parse_qsl, quote_plus

import httpx
import pytest

from lucidllm_memory import (
    AssistantApplyReceipt, AssistantResolveResult, AsyncMemoryClient, AuditEvent, AuditEventHeader, EvidenceWithdrawalPreview, EvidenceWithdrawalReceipt, HistoryHoldReceipt, HistoryPruneReceipt, MemoryApiError, MemoryClient,
    SearchExplanation,
)

_FIXTURE = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/sdk-http.json").read_text())
_KEY = "synthetic-bearer"
_BASE = "https://example.test/memory-host"
_ID = _FIXTURE["request_id"]
_USER = "fixture +/青"
_REVIEW_TOKEN = "a" * 64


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
    if which == "resolve_assistant_key":
        assert result == AssistantResolveResult(**wire)
    if which == "prune_history":
        assert result == HistoryPruneReceipt(pruned_count=wire["pruned_count"])
    if which == "set_history_hold":
        assert result == HistoryHoldReceipt(held=wire["held"])
    if which == "get_audit_event_header":
        assert isinstance(result, AuditEventHeader)
        expected = {key: value for key, value in wire.items() if key != "future"}
        expected["occurred_at"] = datetime.fromisoformat(wire["occurred_at"])
        assert asdict(result) == expected
    if which == "get_audit_event_range":
        assert len(result) == len(wire)
        for event, received in zip(result, wire, strict=True):
            assert isinstance(event, AuditEvent)
            expected = {**received, "occurred_at": datetime.fromisoformat(received["occurred_at"]),
                        "effects": [tuple(effect) for effect in received["effects"]]}
            assert asdict(event) == expected
    if which == "refresh_profile":
        assert asdict(result) == {"attributes": [
            {"key": item["key"], "value": item["value"], "evidence": {
                field: item["evidence"].get(field) for field in ("id", "revision", "source_ref", "evidence_refs")
            }} for item in wire["attributes"]
        ]}
    if which == "lookup_evidence":
        assert asdict(result) == {"next_cursor": wire["next_cursor"], "items": [
            {key: item[key] for key in ("id", "current_revision", "live", "retained")} for item in wire["items"]
        ]}
    if which == "preview_evidence_withdrawal":
        assert isinstance(result, EvidenceWithdrawalPreview)
        assert asdict(result) == {
            "review_token": wire["review_token"],
            "items": [
                {key: item[key] for key in (
                    "id", "revision", "action", "remaining_evidence_refs", "retained_removed", "retained_updated",
                )} for item in wire["items"]
            ],
        }
    if which == "apply_evidence_withdrawal":
        assert isinstance(result, EvidenceWithdrawalReceipt)
        assert asdict(result) == {key: wire[key] for key in ("deleted_ids", "kept_ids")}
    if which == "apply_retention":
        assert asdict(result) == {"deleted_ids": wire["deleted_ids"]}
    if which == "preview_retention":
        assert result.has_more == wire["has_more"]
        assert result.next_cursor == wire.get("next_cursor")
        for candidate, expected in zip(result.items, wire["items"], strict=True):
            assert asdict(candidate) == {
                "id": expected["id"], "created_at": datetime.fromisoformat(expected["created_at"]),
                "revision": expected["revision"],
            }
    if which == "semantic_index_coverage":
        assert asdict(result) == {key: wire[key] for key in ("scanned_count", "indexed_count", "truncated")}
    if which == "filtered_semantic_index_coverage":
        assert asdict(result) == {key: wire[key] for key in ("scanned_count", "matching_count", "indexed_count", "truncated")}
    if which == "index_memory":
        assert asdict(result) == wire
    if which == "previous":
        assert result.current_revision == wire["current_revision"]
        if wire["previous"] is None:
            assert result.previous is None
        else:
            assert result.previous.revision == wire["previous"]["revision"]
            assert result.previous.text == wire["previous"]["text"]
            assert result.previous.metadata == wire["previous"]["metadata"]
            assert result.previous.updated_at.tzinfo is UTC
            assert result.previous.evidence_refs == wire["previous"].get("evidence_refs")
            assert not hasattr(result.previous, "future")
    if which == "discover_consolidation_candidates":
        assert asdict(result) == {key: wire[key] for key in ("groups", "scanned_count", "truncated")}
    if which == "preview_consolidation":
        assert asdict(result) == {
            "keep": {**{key: wire["keep"][key] for key in ("id", "revision", "evidence_refs")}, "source_ref": None},
            "remove": {**wire["remove"], "evidence_refs": None},
            "replacement": {key: wire["replacement"][key] for key in ("text", "metadata", "source_ref", "evidence_refs")},
        }
    if which == "decide_consolidation":
        assert asdict(result) == {key: wire[key] for key in ("keep_id", "remove_id", "keep_revision", "decision")}
    if which == "history":
        assert result.current_revision == wire["current_revision"]
        assert len(result.items) == len(wire["items"])
        for version, expected in zip(result.items, wire["items"], strict=True):
            assert version.revision == expected["revision"]
            assert version.text == expected["text"]
            assert version.metadata == expected["metadata"]
            assert version.updated_at.tzinfo is UTC
            assert version.change_reason == expected.get("change_reason")
            assert version.evidence_refs == expected.get("evidence_refs")
            lineage = expected.get("consolidated_from")
            assert (asdict(version.consolidated_from) if version.consolidated_from else None) == (
                {key: lineage[key] for key in ("id", "revision")} if lineage else None
            )
            assert not hasattr(version, "future")
    if which in ("delete", "erase_memory"):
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
        assert memory.evidence_refs == expected.get("evidence_refs")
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


def test_assistant_resolution_refuses_invalid_scope_malformed_results_and_unsupported_routes():
    cases = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/assistant.json").read_text())["schemas"]
    args = next(case["input"] for case in cases if case["name"] == "resolve")
    calls = []

    def handler(request):
        calls.append((request.method, request.url.path))
        return reply(status, body)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for case in cases:
            if case["schema"] != "AssistantResolveInput" or case["valid"]:
                continue
            if case["name"] == "asserted-workspace":
                with pytest.raises(TypeError):
                    client.resolve_assistant_key(**case["input"])
            else:
                with pytest.raises(MemoryApiError) as failure:
                    client.resolve_assistant_key(**case["input"])
                assert failure.value.kind == "validation"
        assert not calls
        status = 200
        for case in cases:
            if case["schema"] != "AssistantResolveResult":
                continue
            body = case["input"]
            if case["valid"]:
                assert client.resolve_assistant_key(**args) == AssistantResolveResult(**body)
            else:
                with pytest.raises(MemoryApiError) as failure:
                    client.resolve_assistant_key(**args)
                assert failure.value.kind == "response" and failure.value.request_id == _ID
        for status, code in ((403, "forbidden"), (404, "not_found"), (503, "unavailable")):
            body = {"error": {"code": code, "message": "Rejected.", "request_id": _ID}}
            calls.clear()
            with pytest.raises(MemoryApiError) as failure:
                client.resolve_assistant_key(**args)
            assert failure.value.kind == "http" and failure.value.code == code
            assert failure.value.status == status and failure.value.retryable == (status == 503)
            assert calls == [("POST", "/memory-host/v1/assistant/resolve")]


def test_assistant_apply_requires_a_key_and_matches_the_review_before_accepting_a_receipt():
    vectors = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/assistant.json").read_text())
    cases = {case["name"]: case["input"] for case in vectors["schemas"]}
    calls = []

    def handler(request):
        calls.append((request.method, request.url.path, request.url.query, request.headers.get("authorization"),
                      request.headers.get("idempotency-key"), json.loads(request.content)))
        if status is None:
            raise httpx.ReadError("Lost response")
        return reply(status, body)

    def check_call(payload):
        assert calls == [("POST", "/memory-host/v1/assistant/apply", b"", "Bearer " + _KEY, "review-17", payload)]
        calls.clear()

    create = {**cases["create"], "idempotency_key": "review-17"}
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(TypeError):
            client.apply_assistant_write(**cases["create"])
        for case in vectors["schemas"]:
            if case["schema"] != "AssistantApplyInput" or case["valid"]:
                continue
            if case["name"] in ("asserted-principal", "apply-asserted-workspace", "missing-actor"):
                with pytest.raises(TypeError):
                    client.apply_assistant_write(**case["input"], idempotency_key="review-17")
            else:
                with pytest.raises(MemoryApiError) as failure:
                    client.apply_assistant_write(**case["input"], idempotency_key="review-17")
                assert failure.value.kind == "validation"
        for change in ({"idempotency_key": None}, {"idempotency_key": "bad key"}, {"action": "patch"},
                       {"namespace": "UPPER"}, {"key": "invalid"}, {"text": None}, {"user_id": None}):
            with pytest.raises(MemoryApiError) as failure:
                client.apply_assistant_write(**{**create, **change})
            assert failure.value.kind == "validation"
        assert not calls
        status = 200
        for case in vectors["schemas"]:
            if case["schema"] != "AssistantApplyReceipt" or case["valid"]:
                continue
            body = case["input"]
            request = cases[{"created": "create", "deleted": "delete"}.get(body["outcome"], "correct")]
            with pytest.raises(MemoryApiError) as failure:
                client.apply_assistant_write(**request, idempotency_key="review-17")
            assert failure.value.kind == "response" and failure.value.request_id == _ID
            check_call(request)
        for status, code in ((403, "forbidden"), (404, "not_found"), (409, "idempotency_conflict"), (503, "unavailable")):
            body = {"error": {"code": code, "message": "Rejected.", "request_id": _ID}}
            with pytest.raises(MemoryApiError) as failure:
                client.apply_assistant_write(**create)
            assert failure.value.kind == "http" and failure.value.code == code
            assert failure.value.status == status and not failure.value.retryable
            check_call(cases["create"])
        status = None
        with pytest.raises(MemoryApiError) as failure:
            client.apply_assistant_write(**create)
        assert failure.value.kind == "network" and not failure.value.retryable
        check_call(cases["create"])
        status, body = 200, cases["created"]
        assert client.apply_assistant_write(**create) == AssistantApplyReceipt(**body)
        check_call(cases["create"])

    async def exercise():
        nonlocal body
        async with AsyncMemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
            for pair in vectors["pairs"]:
                request, body = cases[pair["request"]], cases[pair["receipt"]]
                result = client.apply_assistant_write(**request, idempotency_key="review-17")
                if pair["matches"]:
                    assert await result == AssistantApplyReceipt(**body)
                else:
                    with pytest.raises(MemoryApiError) as failure:
                        await result
                    assert failure.value.kind == "response" and failure.value.request_id == _ID
                check_call(request)

    asyncio.run(exercise())


def test_erase_validates_review_and_replays_with_the_original_key():
    vector = next(vector for vector in _FIXTURE["vectors"] if vector["call"] == "erase_memory")
    target = vector["args"]
    statuses = iter((None, 204, 200))
    attempts = []

    async def handler(request):
        check_request(request, vector)
        attempts.append(request.method)
        status = next(statuses)
        if status is None:
            raise httpx.ReadError("response lost", request=request)
        return reply(status)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for field, invalid in (("id", "bad-id"), ("if_revision", None), ("user_id", ""), ("idempotency_key", "")):
            with pytest.raises(MemoryApiError) as failure:
                client.erase_memory(**{**target, field: invalid})
            assert failure.value.kind == "validation"
        assert not attempts
        with pytest.raises(MemoryApiError) as failure:
            client.erase_memory(**target)
        assert failure.value.kind == "network"
        assert not failure.value.retryable
        assert client.erase_memory(**target) is None
        with pytest.raises(MemoryApiError) as failure:
            client.erase_memory(**target)
        assert failure.value.kind == "response"
    assert attempts == ["POST"] * 3


def test_history_pruning_validates_counts_and_replays_the_explicit_key():
    contracts = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    keys = []
    payload = None

    async def handler(request):
        keys.append(request.headers["idempotency-key"])
        if payload is None:
            raise httpx.ReadError("response lost", request=request)
        return reply(200, payload)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for user, key in ((_USER, ""), (_USER, None), ("", "fixture-prune")):
            with pytest.raises(MemoryApiError) as failure:
                client.prune_history(user_id=user, idempotency_key=key)
            assert failure.value.kind == "validation"
        assert keys == []
        with pytest.raises(MemoryApiError) as failure:
            client.prune_history(user_id=_USER, idempotency_key="fixture-prune")
        assert failure.value.kind == "network"
        assert keys == ["fixture-prune"]
        for case in contracts["schemas"]:
            if case["schema"] != "HistoryPruneReceipt":
                continue
            payload = case["input"]
            if case["valid"]:
                actual = client.prune_history(user_id=_USER, idempotency_key="fixture-prune")
                assert actual == HistoryPruneReceipt(payload["pruned_count"])
            else:
                with pytest.raises(MemoryApiError) as failure:
                    client.prune_history(user_id=_USER, idempotency_key="fixture-prune")
                assert failure.value.kind == "response"
        assert set(keys) == {"fixture-prune"}


def test_hold_rejects_bad_keys_and_malformed_or_mismatched_receipts():
    calls = []
    payload = {"held": True}

    async def handler(request):
        calls.append(request.method)
        return reply(200, payload)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for held, key in ((False, ""), (False, None), ("false", "hold-key")):
            with pytest.raises(MemoryApiError) as failure:
                client.set_history_hold(user_id=_USER, held=held, idempotency_key=key)
            assert failure.value.kind == "validation"
        assert calls == []
        for payload in ({"held": True}, {"held": 0}, {"held": "false"}, {}):
            with pytest.raises(MemoryApiError) as failure:
                client.set_history_hold(user_id=_USER, held=False, idempotency_key="hold-key")
            assert failure.value.kind == "response"
        assert calls == ["POST"] * 4


def test_point_in_time_get_rejects_malformed_instants_and_preserves_scoped_missing_errors():
    vector = next(vector for vector in _FIXTURE["vectors"] if vector["call"] == "get" and "as_of" in vector["args"])
    sent = 0

    def handler(request):
        nonlocal sent
        check_request(request, vector)
        sent += 1
        return reply(404, {"error": {"code": "not_found", "message": "The resource was not found.", "request_id": _ID}})

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for as_of in ("0000-01-01T00:00:00.000Z", "2026-01-02T03:04:05Z", None):
            with pytest.raises(MemoryApiError) as invalid:
                client.get(user_id=_USER, id=_ID, as_of=as_of)
            assert invalid.value.kind == "validation"
        assert sent == 0
        with pytest.raises(MemoryApiError) as missing:
            client.get(**vector["args"])
        assert (missing.value.kind, missing.value.status, missing.value.code, missing.value.request_id) == (
            "http", 404, "not_found", _ID,
        )
    assert sent == 1


def test_audit_event_header_denies_invalid_sequences_mismatched_evidence_and_missing_permissions():
    vector = next(vector for vector in _FIXTURE["vectors"] if vector["call"] == "get_audit_event_header")
    calls = 0

    def handler(request):
        nonlocal calls
        calls += 1
        check_request(request, vector)
        return incoming

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for sequence in ("0", "01", 1, "9223372036854775808"):
            with pytest.raises(MemoryApiError) as violation:
                client.get_audit_event_header(user_id=_USER, sequence=sequence)
            assert violation.value.kind == "validation"
        assert calls == 0
        for override in ({"user_id": "other"}, {"sequence": "1"}, {"previous_hash": "a"}, {"format_version": 1}):
            incoming = reply(200, {**vector["response"]["body"], **override})
            with pytest.raises(MemoryApiError) as mismatch:
                client.get_audit_event_header(**vector["args"])
            assert (mismatch.value.kind, mismatch.value.request_id) == ("response", _ID)
        incoming = reply(403, {"error": {"code": "forbidden", "message": "Denied.", "request_id": _ID}})
        with pytest.raises(MemoryApiError) as denial:
            client.get_audit_event_header(**vector["args"])
        assert (denial.value.kind, denial.value.status, denial.value.code, denial.value.retryable) == (
            "http", 403, "forbidden", False,
        )


def test_audit_event_range_rejects_bad_bounds_incomplete_cross_scope_or_malformed_events():
    vector = next(vector for vector in _FIXTURE["vectors"] if vector["call"] == "get_audit_event_range")
    args, events = vector["args"], vector["response"]["body"]
    calls = 0
    payload = None

    def handler(request):
        nonlocal calls
        calls += 1
        check_request(request, vector)
        return reply(200, payload)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for field, invalid in (("start_sequence", "00"), ("start_sequence", 0), ("end_sequence", "0"),
                               ("end_sequence", "1001"), ("end_sequence", "9223372036854775808")):
            with pytest.raises(MemoryApiError) as violation:
                client.get_audit_event_range(**{**args, field: invalid})
            assert violation.value.kind == "validation"
        assert calls == 0
        for payload in (events[1:], [events[1], events[0], *events[2:]], {},
                        [events[0], {**events[1], "user_id": "other"}, *events[2:]],
                        [events[0], {**events[1], "workspace_id": "other"}, *events[2:]]):
            with pytest.raises(MemoryApiError) as violation:
                client.get_audit_event_range(**args)
            assert (violation.value.kind, violation.value.request_id) == ("response", _ID)

        first_id = events[1]["effects"][0][0]
        second_id = events[6]["effects"][1][0]
        for index, override in (
            (0, {"effects": [[first_id, first_id, "private-text", 0, 0]]}),
            (0, {"effects": [[first_id, first_id, None, 1, 1]]}),
            (0, {"effects": [[first_id, first_id, None, True, 0]]}),
            (0, {"effects": [[first_id, first_id, None, 2**31, 0]]}),
            (0, {"effects": [[first_id, first_id, None, 1]]}),
            (0, {"effects": [events[0]["effects"][0]] * 101}),
            (0, {"effects": list(reversed(events[0]["effects"]))}),
            (0, {"approval_digest": None}),
            (1, {"effects": [[first_id, second_id]]}),
            (1, {"approval_digest": "a" * 64}),
            (1, {"extra": "private-text"}),
            (2, {"effects": [[first_id, first_id, first_id]]}),
            (2, {"effects": [[first_id, first_id, None]]}),
            (6, {"effects": [[first_id, first_id, second_id], [first_id, second_id, None]]}),
            (6, {"effects": [[first_id, first_id, None], [second_id, second_id, None]]}),
            (6, {"effects": [[first_id, first_id, first_id], [second_id, second_id, None]]}),
            (6, {"effects": [[first_id, first_id, second_id], [second_id, second_id, first_id]]}),
            (7, {"effects": [[first_id, first_id, second_id], [second_id, second_id, second_id]]}),
            (7, {"effects": [[first_id, first_id, first_id], [second_id, second_id, None]]}),
            (8, {"effects": []}),
            (8, {"effects": list(reversed(events[8]["effects"]))}),
            (9, {"effects": [[first_id, first_id]]}),
            (11, {"effects": []}),
            (11, {"effects": list(reversed(events[11]["effects"]))}),
        ):
            payload = [*events[:index], {**events[index], **override}, *events[index + 1:]]
            with pytest.raises(MemoryApiError) as violation:
                client.get_audit_event_range(**args)
            assert (violation.value.kind, violation.value.request_id) == ("response", _ID)


def test_invalid_revision_history_contract():
    contract = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    for vector in contract["schemas"]:
        if vector["valid"]:
            continue
        if vector["schema"] == "Patch" and {"retain_history", "change_reason", "evidence_refs"} & vector["input"].keys():
            with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
                lambda _request: pytest.fail("Unexpected request.")
            )) as client:
                with pytest.raises(MemoryApiError) as caught:
                    client.update(user_id=_USER, id=_ID, patch=vector["input"])
                assert caught.value.kind == "validation"
        if vector["schema"] == "RevisionHistoryResult":
            with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
                lambda _request: reply(200, vector["input"])
            )) as client:
                with pytest.raises(MemoryApiError) as caught:
                    client.history(user_id=_USER, id=_ID)
                assert caught.value.kind == "response"


def test_invalid_create_evidence_references_never_reach_transport():
    contract = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
        lambda _request: pytest.fail("Unexpected request.")
    )) as client:
        for vector in contract["schemas"]:
            if vector["schema"] == "Add" and not vector["valid"] and "evidence_refs" in vector["input"]:
                with pytest.raises(MemoryApiError) as caught:
                    client.add(**vector["input"])
                assert caught.value.kind == "validation"


def test_profile_refresh_rejects_invalid_fields_and_unbound_results():
    contract = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    valid = next(vector for vector in _FIXTURE["vectors"] if vector["call"] == "refresh_profile")
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
        lambda _request: pytest.fail("Unexpected request.")
    )) as client:
        for vector in contract["schemas"]:
            if vector["schema"] == "RefreshProfileInput" and not vector["valid"]:
                if "workspace_id" in vector["input"]:
                    # The keyword-only method has no workspace authority parameter.
                    with pytest.raises(TypeError):
                        client.refresh_profile(**vector["input"])
                else:
                    with pytest.raises(MemoryApiError) as caught:
                        client.refresh_profile(**vector["input"])
                    assert caught.value.kind == "validation"

    first, second, _ = valid["response"]["body"]["attributes"]
    malformed = [
        vector["input"] for vector in contract["schemas"] if vector["schema"] == "DerivedProfile" and not vector["valid"]
    ] + [{"attributes": [{**first, "key": "unsolicited"}]}, {"attributes": [second, first]}]
    for payload in malformed:
        with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
            lambda _request: reply(200, payload)
        )) as client:
            with pytest.raises(MemoryApiError) as caught:
                client.refresh_profile(**valid["args"])
            assert caught.value.kind == "response"


def test_retention_apply_rejects_invalid_inputs_and_unbound_receipts():
    contract = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
        lambda _request: pytest.fail("Unexpected request.")
    )) as client:
        for vector in contract["schemas"]:
            if vector["schema"] == "RetentionApplyInput" and not vector["valid"]:
                with pytest.raises(MemoryApiError) as caught:
                    client.apply_retention(**vector["input"])
                assert caught.value.kind == "validation"

    valid = next(vector for vector in _FIXTURE["vectors"] if vector["call"] == "apply_retention")
    ids = valid["response"]["body"]["deleted_ids"]
    bad_payloads = [
        vector["input"] for vector in contract["schemas"]
        if vector["schema"] == "RetentionApplyReceipt" and not vector["valid"]
    ] + [{"deleted_ids": ids[:1]}, {"deleted_ids": list(reversed(ids))}, {"deleted_ids": [ids[0], "00000000-0000-0000-0000-000000000000"]},
         {"deleted_ids": None}]
    for payload in bad_payloads:
        with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
            lambda _request: reply(200, payload)
        )) as client:
            with pytest.raises(MemoryApiError) as caught:
                client.apply_retention(**valid["args"])
            assert caught.value.kind == "response"


def test_evidence_lookup_rejects_invalid_wire_values():

    contract = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    for vector in contract["schemas"]:
        if vector["schema"] == "EvidenceLookupInput" and not vector["valid"] and "workspace_id" not in vector["input"]:
            with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
                lambda _: pytest.fail("Invalid evidence fields reached transport"),
            )) as client:
                with pytest.raises(MemoryApiError) as failure:
                    client.lookup_evidence(**vector["input"])
                assert failure.value.kind == "validation"
        if vector["schema"] == "EvidenceLookupPage" and not vector["valid"]:
            with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
                lambda _: reply(200, vector["input"]),
            )) as client:
                with pytest.raises(MemoryApiError) as failure:
                    client.lookup_evidence(user_id=_USER, evidence_ref="Fixture.Revoked")
                assert failure.value.kind == "response"


def test_evidence_withdrawal_rejects_invalid_fields_before_transport():
    contract = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    methods = {
        "EvidenceWithdrawalPreviewInput": "preview_evidence_withdrawal",
        "EvidenceWithdrawalApplyInput": "apply_evidence_withdrawal",
    }
    target = {"id": _ID, "revision": _ID}
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
        lambda _: pytest.fail("Invalid withdrawal fields reached transport"),
    )) as client:
        for vector in contract["schemas"]:
            if vector["valid"] or vector["schema"] not in methods:
                continue
            operation = getattr(client, methods[vector["schema"]])
            fields = vector["input"]
            missing_approval = (
                vector["schema"] == "EvidenceWithdrawalApplyInput" and not {"review_token", "items"} <= fields.keys()
            )
            if "workspace_id" in fields or "principal_id" in fields or missing_approval:
                with pytest.raises(TypeError):
                    operation(**fields)
            else:
                with pytest.raises(MemoryApiError) as failure:
                    operation(**fields)
                assert failure.value.kind == "validation"
        for items in (None, [target] * 101):
            with pytest.raises(MemoryApiError) as failure:
                client.apply_evidence_withdrawal(user_id=_USER, evidence_ref="Fixture.Revoked",
                                                 review_token=_REVIEW_TOKEN, items=items)
            assert failure.value.kind == "validation"
        for token in (None, _REVIEW_TOKEN.upper(), _REVIEW_TOKEN[:-1]):
            with pytest.raises(MemoryApiError) as failure:
                client.apply_evidence_withdrawal(user_id=_USER, evidence_ref="Fixture.Revoked",
                                                 review_token=token, items=[target])
            assert failure.value.kind == "validation"


@pytest.mark.parametrize("changes", [
    {"remaining_evidence_refs": ["Fixture.Revoked"]},
    {"remaining_evidence_refs": ["Fixture.Independent", "Fixture.Independent"]},
    {"action": "delete"},
    {"retained_updated": 2_147_483_647},
    {"retained_removed": True},
])
def test_evidence_withdrawal_rejects_malformed_preview(changes):
    item = {"id": _ID, "revision": _ID, "action": "keep", "remaining_evidence_refs": ["Fixture.Independent"],
            "retained_removed": 1, "retained_updated": 1}
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
        lambda _: reply(200, {"items": [{**item, **changes}], "review_token": _REVIEW_TOKEN}),
    )) as client:
        with pytest.raises(MemoryApiError) as failure:
            client.preview_evidence_withdrawal(user_id=_USER, evidence_ref="Fixture.Revoked")
        assert failure.value.kind == "response"


@pytest.mark.parametrize("fields", [{}, {"review_token": None}, {"review_token": _REVIEW_TOKEN.upper()}])
def test_evidence_withdrawal_preview_requires_a_valid_review_token(fields):
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
        lambda _: reply(200, {"items": [], **fields}),
    )) as client:
        with pytest.raises(MemoryApiError) as failure:
            client.preview_evidence_withdrawal(user_id=_USER, evidence_ref="Fixture.Revoked")
        assert failure.value.kind == "response"


@pytest.mark.parametrize("receipt", [
    {"deleted_ids": [], "kept_ids": []},
    {"deleted_ids": [_ID], "kept_ids": [_ID.upper()]},
    {"deleted_ids": [], "kept_ids": ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]},
    {"deleted_ids": None, "kept_ids": [_ID]},
])
def test_evidence_withdrawal_rejects_unbound_receipts(receipt):
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
        lambda _: reply(200, receipt),
    )) as client:
        with pytest.raises(MemoryApiError) as failure:
            client.apply_evidence_withdrawal(user_id=_USER, evidence_ref="Fixture.Revoked",
                                             review_token=_REVIEW_TOKEN,
                                             items=[{"id": _ID, "revision": _ID}])
        assert failure.value.kind == "response"


def test_retention_preview_rejects_invalid_wire_values():
    contract = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    for vector in contract["schemas"]:
        if vector["valid"]:
            continue
        if vector["schema"] == "RetentionPreviewInput" and "created_through" in vector["input"] and "workspace_id" not in vector["input"]:
            with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
                lambda _request: pytest.fail("Unexpected request.")
            )) as client:
                with pytest.raises(MemoryApiError, match="settings and fields"):
                    client.preview_retention(**vector["input"])
        if vector["schema"] == "RetentionPreview":
            with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
                lambda _request: reply(200, vector["input"])
            )) as client:
                with pytest.raises(MemoryApiError, match="invalid response"):
                    client.preview_retention(user_id=_USER, created_through="2026-01-02T03:04:05.678Z")
    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(
        lambda _request: reply(200, {"items": [], "has_more": False})
    )) as client:
        with pytest.raises(MemoryApiError, match="invalid response"):
            client.preview_retention(user_id=_USER, created_through="2026-01-02T03:04:05.678Z", cursor=None)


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


@pytest.mark.parametrize("vector", _FIXTURE["errors"], ids=lambda vector: vector.get("code", str(vector["status"])))
@pytest.mark.parametrize("use_async", [False, True], ids=["sync", "async"])
def test_safe_error_envelopes(vector, use_async):
    calls = []
    def handler(request):
        calls.append(request)
        return reply(vector["status"], vector.get("body"), request_id=vector.get("request_id", _ID),
                     media=vector.get("content_type", "application/json"), raw=vector.get("raw"))

    def invoke(client):
        if vector.get("code") == "forbidden":
            return client.add(user_id=_USER, text="Synthetic denied add")
        return client.health()

    async def exercise():
        async with AsyncMemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
            await invoke(client)

    with pytest.raises(MemoryApiError) as caught:
        if use_async:
            asyncio.run(exercise())
        else:
            with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
                invoke(client)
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
        ("evidence-503-unavailable", "lookup_evidence", 503, "unavailable", _ID, _ID, "http", True),
        ("preview-withdrawal-503", "preview_evidence_withdrawal", 503, "unavailable", _ID, _ID, "http", True),
        ("apply-withdrawal-503", "apply_evidence_withdrawal", 503, "unavailable", _ID, _ID, "http", False),
        ("apply-withdrawal-stale", "apply_evidence_withdrawal", 409, "evidence_withdrawal_conflict", _ID, _ID, "http", False),
        ("filtered-coverage-503-unavailable", "filtered_semantic_index_coverage", 503, "unavailable", _ID, _ID, "http", True),
        ("add-503-unavailable", "add", 503, "unavailable", _ID, _ID, "http", False),
        ("update-503-unavailable", "update", 503, "unavailable", _ID, _ID, "http", False),
        ("read-500-unavailable", "get", 500, "unavailable", _ID, _ID, "http", False),
        ("read-503-other-code", "get", 503, "future_safe_code", _ID, _ID, "http", False),
        ("mismatched-error-id", "get", 404, "not_found", _ID, "00000000-0000-4000-8000-000000000000", "response", False),
        ("invalid-error-id", "get", 503, "unavailable", "synthetic-invalid-id", "synthetic-invalid-id", "response", False),
        ("invalid-success-id", "health", 200, None, "synthetic-invalid-id", None, "response", False),
    ],
    ids=[
        "get-503-unavailable", "search-503-unavailable", "evidence-503-unavailable", "preview-withdrawal-503",
        "apply-withdrawal-503", "apply-withdrawal-stale", "filtered-coverage-503-unavailable", "add-503-unavailable", "update-503-unavailable",
        "read-500-unavailable", "read-503-other-code", "mismatched-error-id", "invalid-error-id", "invalid-success-id",
    ],
)
def test_response_correlation_and_read_retryability(case, operation, status, code, header, body_id, kind, retryable):
    args = {
        "get": {"user_id": _USER, "id": _ID},
        "search": {"user_id": _USER, "query": "fact"},
        "lookup_evidence": {"user_id": _USER, "evidence_ref": "Fixture.Revoked"},
        "preview_evidence_withdrawal": {"user_id": _USER, "evidence_ref": "Fixture.Revoked"},
        "apply_evidence_withdrawal": {"user_id": _USER, "evidence_ref": "Fixture.Revoked",
                                      "review_token": _REVIEW_TOKEN, "items": []},
        "filtered_semantic_index_coverage": {"user_id": _USER},
        "add": {"user_id": _USER, "text": "fact", "idempotency_key": "fixture-retry"},
        "update": {"user_id": _USER, "id": _ID, "patch": {"text": "fact", "if_revision": _ID}},
        "health": {},
    }[operation]
    method = {
        "get": "GET", "search": "POST", "lookup_evidence": "POST", "preview_evidence_withdrawal": "POST",
        "apply_evidence_withdrawal": "POST", "filtered_semantic_index_coverage": "POST", "add": "POST",
        "update": "PATCH", "health": "GET",
    }[operation]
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


def test_semantic_index_coverage_validates_scoped_request_and_counts():
    vector = next(row for row in _FIXTURE["vectors"] if row["call"] == "semantic_index_coverage")
    contracts = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    payload = None

    async def handler(request):
        check_request(request, vector)
        return reply(200, payload)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(MemoryApiError) as error:
            client.semantic_index_coverage(user_id="")
        assert error.value.kind == "validation"
        for row in contracts["schemas"]:
            if row["schema"] != "SemanticIndexCoverage":
                continue
            payload = row["input"]
            if row["valid"]:
                assert asdict(client.semantic_index_coverage(user_id=_USER)) == payload
            else:
                with pytest.raises(MemoryApiError) as error:
                    client.semantic_index_coverage(user_id=_USER)
                assert error.value.kind == "response" and error.value.request_id == _ID


def test_filtered_semantic_coverage_validates_selectors_and_counts():
    vector = next(row for row in _FIXTURE["vectors"] if row["call"] == "filtered_semantic_index_coverage")
    contracts = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    payload = None

    async def handler(request):
        check_request(request, vector)
        return reply(200, payload)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for row in contracts["schemas"]:
            if row["schema"] == "FilteredSemanticIndexCoverageInput" and not row["valid"]:
                if "workspace_id" in row["input"]:
                    with pytest.raises(TypeError):
                        client.filtered_semantic_index_coverage(**row["input"])
                    continue
                with pytest.raises(MemoryApiError) as error:
                    client.filtered_semantic_index_coverage(**row["input"])
                assert error.value.kind == "validation"
            elif row["schema"] == "FilteredSemanticIndexCoverage":
                payload = row["input"]
                if row["valid"]:
                    assert asdict(client.filtered_semantic_index_coverage(**vector["args"])) == payload
                else:
                    with pytest.raises(MemoryApiError) as error:
                        client.filtered_semantic_index_coverage(**vector["args"])
                    assert error.value.kind == "response" and error.value.request_id == _ID


def test_consolidation_discovery_validates_scoped_request_and_candidate_groups():
    vector = next(row for row in _FIXTURE["vectors"] if row["call"] == "discover_consolidation_candidates")
    contracts = json.loads((Path(__file__).resolve().parents[3] / "tests/fixtures/contracts/phase-1a.json").read_text())
    payload = None

    async def handler(request):
        check_request(request, vector)
        return reply(200, payload)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(MemoryApiError) as error:
            client.discover_consolidation_candidates(user_id="")
        assert error.value.kind == "validation"
        for row in contracts["schemas"]:
            if row["schema"] != "ConsolidationCandidates":
                continue
            payload = row["input"]
            if row["valid"]:
                assert asdict(client.discover_consolidation_candidates(user_id=_USER)) == payload
            else:
                with pytest.raises(MemoryApiError) as error:
                    client.discover_consolidation_candidates(user_id=_USER)
                assert error.value.kind == "response" and error.value.request_id == _ID


def test_consolidation_preview_rejects_duplicate_ids_and_malformed_responses():
    vector = next(row for row in _FIXTURE["vectors"] if row["call"] == "preview_consolidation")
    valid = vector["response"]["body"]
    payload = valid

    async def handler(request):
        check_request(request, vector)
        return reply(200, payload)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(MemoryApiError) as error:
            client.preview_consolidation(**{**vector["args"], "remove_id": vector["args"]["keep_id"].lower()})
        assert error.value.kind == "validation"
        for payload in [
            {**valid, "keep": {**valid["keep"], "id": valid["remove"]["id"]}},
            {**valid, "remove": {**valid["remove"], "revision": ""}},
            {**valid, "replacement": {**valid["replacement"], "evidence_refs": []}},
        ]:
            with pytest.raises(MemoryApiError) as error:
                client.preview_consolidation(**vector["args"])
            assert error.value.kind == "response" and error.value.request_id == _ID


def test_consolidation_decision_enforces_identity_and_decoded_outcome():
    vector = next(row for row in _FIXTURE["vectors"] if row["call"] == "decide_consolidation")
    arguments = vector["args"]
    expected = vector["response"]["body"]
    output = expected
    sent = 0

    async def handler(request):
        nonlocal sent
        sent += 1
        check_request(request, vector)
        return reply(200, output)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        for invalid in ({"keep_id": arguments["remove_id"].upper()}, {"decision": "merge"}, {"keep_revision": None}):
            with pytest.raises(MemoryApiError) as error:
                client.decide_consolidation(**{**arguments, **invalid})
            assert error.value.kind == "validation"
        assert sent == 0
        assert client.decide_consolidation(**arguments).keep_revision == expected["keep_revision"]
        for wrong in ({"keep_id": arguments["remove_id"]}, {"remove_id": arguments["keep_id"]},
                      {"decision": "reject"}, {"keep_revision": arguments["keep_revision"]}, {"keep_revision": []}):
            output = {**expected, **wrong}
            with pytest.raises(MemoryApiError) as error:
                client.decide_consolidation(**arguments)
            assert (error.value.kind, error.value.request_id) == ("response", _ID)
    assert sent == 6

def test_semantic_requests_reject_invalid_mode_and_mismatched_responses():
    vector = next(item for item in _FIXTURE["vectors"] if item["call"] == "index_memory")
    indexed = vector["response"]["body"]
    calls = []
    downstream = indexed

    def handler(request):
        calls.append(request.url.path)
        return reply(200, downstream)

    with MemoryClient(base_url=_BASE, api_key=_KEY, transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(MemoryApiError) as invalid_mode:
            client.search(user_id=_USER, query="icy paths", mode="hybrid")
        assert invalid_mode.value.kind == "validation" and not calls
        with pytest.raises(MemoryApiError) as invalid_revision:
            client.index_memory(**{**vector["args"], "if_revision": "invalid"})
        assert invalid_revision.value.kind == "validation" and not calls
        for field, other in (("id", "revision"), ("revision", "id")):
            downstream = {**indexed, field: indexed[other]}
            with pytest.raises(MemoryApiError) as wrong_receipt:
                client.index_memory(**vector["args"])
            assert wrong_receipt.value.kind == "response" and wrong_receipt.value.request_id == _ID
        for explanation in (
            {"mode": "lexical", "matched_on": "live_text", "source_filter_applied": False},
            {"mode": "semantic", "matched_on": "live_text", "source_filter_applied": False},
            {"mode": "semantic", "matched_on": "live_embedding", "source_filter_applied": True},
        ):
            downstream = {"items": [], "explanation": explanation}
            with pytest.raises(MemoryApiError) as wrong_explanation:
                client.search(user_id=_USER, query="icy paths", mode="semantic", explain=True)
            assert wrong_explanation.value.kind == "response" and wrong_explanation.value.request_id == _ID
