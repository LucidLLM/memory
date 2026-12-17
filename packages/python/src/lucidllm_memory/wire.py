"""Request construction and response decoding shared by both public clients."""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
import json
import math
import re
import unicodedata
from typing import Literal
from urllib.parse import urlencode, urlsplit
from uuid import uuid4

from .models import (
    AssistantApplyReceipt, AssistantResolveResult, AssistantTarget, AuditEffect, AuditEvent, AuditEventHeader, ConsolidationCandidates, ConsolidationDecision, ConsolidationDecisionReceipt, ConsolidationLineage,
    ConsolidationPreview, ConsolidationRecord, ConsolidationReplacement, DerivedProfile, EvidenceLookupPage, EvidenceMatch,
    EvidenceWithdrawalItem, EvidenceWithdrawalPreview, EvidenceWithdrawalReceipt, EvidenceWithdrawalTarget, FilteredSemanticIndexCoverage, HistoryHoldReceipt, HistoryPruneReceipt, Json, JsonObject, Memory,
    MemoryApiError, MetadataEquals, Page, PreviousResult, PreviousVersion, ProfileAttribute, ProfileEvidence, Receipt, RetentionApplyReceipt, RetentionCandidate, RetentionPreview, RetentionTarget, RevisionHistoryResult,
    SearchExplanation, SearchMode, SearchResult, SemanticIndexCoverage, SemanticIndexReceipt, Status,
)

_UUID = re.compile(
    r"(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)", re.IGNORECASE
)
_TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z")
_KEY = re.compile(r"[A-Za-z0-9._~-]{1,128}")
_PROFILE_KEY = re.compile(r"[A-Za-z0-9_-]{1,64}")
_SOURCE_REF = re.compile(r"[A-Za-z0-9._~-]{1,128}")
_REVIEW_TOKEN = re.compile(r"[0-9a-f]{64}")
_AUDIT_SEQUENCE = re.compile(r"(?:0|[1-9][0-9]{0,18})")
_AUDIT_MAX_SEQUENCE = 9_223_372_036_854_775_807
_AUDIT_MAX_RANGE = 1_000
_AUDIT_UUID = re.compile(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")
_AUDIT_EVENT_KEYS = frozenset((
    "workspace_id", "user_id", "sequence", "format_version", "operation", "occurred_at", "principal_id",
    "previous_hash", "event_hash", "approval_digest", "effects",
))
_AUDIT_FORMAT_2_OPERATIONS = frozenset((
    "memory.created", "memory.patched", "memory.deleted", "memory.erased", "memory.indexed",
    "consolidation.applied", "consolidation.rejected", "retention.applied", "history.hold_set", "history.hold_released", "history.pruned",
))
_MAX_RETAINED_IMPACT = 2_147_483_647
_WITHDRAWAL_ACTOR = re.compile(r"[A-Za-z0-9._~:-]{1,128}")
_BEARER = re.compile(r"[A-Za-z0-9._~-]{1,512}")
_SEGMENT = re.compile(r"[A-Za-z0-9._~-]+")
_MEDIA = re.compile(r'application/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?', re.IGNORECASE)
_ASSISTANT_RESOLVE = "/v1/assistant/resolve"
_ASSISTANT_KEY = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_ROOT = "/v1/memories"
_WITHDRAWAL_PATH = _ROOT + "/evidence/withdrawal"
_CONSOLIDATION_SCAN = 256
_SEMANTIC_COVERAGE_SCAN = 4096
# ECMAScript trim characters are used by the executable HTTP contract.
_TRIM = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


class Unset:
    __slots__ = ()


UNSET = Unset()


@dataclass(frozen=True, slots=True)
class RequestSpec[T]:
    method: str
    path: str
    success: int
    decode: Callable[[object], T]
    protected: bool = True
    body: JsonObject | None = None
    key: str | None = None

    @property
    def read_only(self) -> bool:
        return self.method == "GET" or self.path in (
            _ROOT + "/search", _ROOT + "/evidence/lookup", _ROOT + "/semantic-index/coverage",
            _WITHDRAWAL_PATH + "/preview", _ASSISTANT_RESOLVE,
        )


def _require(condition: bool) -> None:
    if not condition:
        raise ValueError("Invalid Memory fields.")


def _encoded(value: str) -> bytes:
    _require("\0" not in value)
    return value.encode("utf-8")


def _text(value: object, maximum: int, *, user: bool = False) -> str:
    _require(isinstance(value, str))
    assert isinstance(value, str)
    trimmed = value.strip(_TRIM)
    _require(bool(trimmed) and len(_encoded(value)) <= maximum)
    if user:
        _require(value == trimmed and not any(unicodedata.category(character) == "Cc" for character in value))
    return value


def _number(value: int | float) -> str:
    if isinstance(value, int) or value.is_integer():
        _require(abs(value) <= 9_007_199_254_740_991)
        return str(int(value))
    _require(math.isfinite(value))
    if abs(value) >= 1e-6:
        return format(Decimal(repr(value)), "f")
    mantissa, exponent = repr(value).split("e")
    return f"{mantissa}e{int(exponent)}"


def _json_size(value: object, depth: int = 0) -> int:
    _require(depth <= 16)
    if value is None:
        return 4
    if isinstance(value, bool):
        return 4 if value else 5
    if isinstance(value, (int, float)):
        return len(_number(value))
    if isinstance(value, str):
        _encoded(value)
        return len(json.dumps(value, ensure_ascii=False).encode("utf-8"))
    if isinstance(value, list):
        return 2 + max(0, len(value) - 1) + sum(_json_size(entry, depth + 1) for entry in value)
    if isinstance(value, dict):
        size = 2 + max(0, len(value) - 1)
        for key, entry in value.items():
            _require(isinstance(key, str))
            size += _json_size(key) + 1 + _json_size(entry, depth + 1)
        return size
    raise ValueError("Invalid Memory fields.")


def _metadata(value: object) -> JsonObject:
    _require(isinstance(value, dict) and _json_size(value) <= 16_384)
    assert isinstance(value, dict)
    return value


def _uuid(value: object) -> str:
    _require(isinstance(value, str) and bool(_UUID.fullmatch(value)))
    assert isinstance(value, str)
    return value


def _date(value: object) -> datetime:
    _require(isinstance(value, str) and bool(_TIMESTAMP.fullmatch(value)))
    assert isinstance(value, str)
    return datetime.fromisoformat(value[:-1] + "+00:00")


def _object(value: object) -> JsonObject:
    _require(isinstance(value, dict))
    assert isinstance(value, dict)
    return value


def _receipt(value: object) -> Receipt:
    data = _object(value)
    return Receipt(_uuid(data.get("id")), _date(data.get("created_at")))


def _status(value: object) -> Status:
    _require(_object(value).get("status") == "ok")
    return Status("ok")


def _source_reference(value: object) -> str:
    _require(isinstance(value, str) and bool(_SOURCE_REF.fullmatch(value)))
    assert isinstance(value, str)
    return value


def _evidence_references(value: object, *, allow_empty: bool = False) -> list[str]:
    _require(isinstance(value, list))
    assert isinstance(value, list)
    _require(len(value) <= 8 and (allow_empty or bool(value)))
    refs = [_source_reference(ref) for ref in value]
    _require(len(set(refs)) == len(refs))
    return refs


def _source_evidence(data: JsonObject) -> tuple[str | None, list[str] | None]:
    return (
        _source_reference(data["source_ref"]) if "source_ref" in data else None,
        _evidence_references(data["evidence_refs"]) if "evidence_refs" in data else None,
    )


def _consolidation_record(value: object, expected_id: str) -> ConsolidationRecord:
    data = _object(value)
    id = _uuid(data.get("id"))
    _require(id.lower() == expected_id.lower())
    return ConsolidationRecord(id, _uuid(data.get("revision")), *_source_evidence(data))


def _consolidation_preview(value: object, keep_id: str, remove_id: str) -> ConsolidationPreview:
    data = _object(value)
    replacement = _object(data.get("replacement"))
    return ConsolidationPreview(
        _consolidation_record(data.get("keep"), keep_id), _consolidation_record(data.get("remove"), remove_id),
        ConsolidationReplacement(
            _text(replacement.get("text"), 32_768), _metadata(replacement.get("metadata")),
            *_source_evidence(replacement),
        ),
    )


def _memory(value: object) -> Memory:
    data = _object(value)
    receipt = _receipt(value)
    return Memory(receipt.id, receipt.created_at, _text(data.get("user_id"), 256, user=True),
                  _text(data.get("text"), 32_768), _metadata(data.get("metadata")), _date(data.get("updated_at")),
                  _source_reference(data["source_ref"]) if "source_ref" in data else None,
                  _uuid(data["revision"]) if "revision" in data else None,
                  _evidence_references(data["evidence_refs"]) if "evidence_refs" in data else None)


def _consolidation_lineage(value: object) -> ConsolidationLineage:
    data = _object(value)
    return ConsolidationLineage(_uuid(data.get("id")), _uuid(data.get("revision")))


def _version(value: object, *, history: bool = False) -> PreviousVersion:
    data = _object(value)
    return PreviousVersion(
        _uuid(data.get("revision")), _text(data.get("text"), 32_768),
        _metadata(data.get("metadata")), _date(data.get("updated_at")),
        _text(data["change_reason"], 512) if history and "change_reason" in data else None,
        _evidence_references(data["evidence_refs"]) if "evidence_refs" in data else None,
        _consolidation_lineage(data["consolidated_from"]) if history and "consolidated_from" in data else None,
    )


def _previous(value: object) -> PreviousResult:
    data = _object(value)
    _require("previous" in data)
    previous = data["previous"]
    return PreviousResult(_uuid(data.get("current_revision")), None if previous is None else _version(previous))


def _history(value: object) -> RevisionHistoryResult:
    data = _object(value)
    items = data.get("items")
    _require(isinstance(items, list) and len(items) <= 5)
    assert isinstance(items, list)
    return RevisionHistoryResult(_uuid(data.get("current_revision")), [_version(item, history=True) for item in items])


def _items(data: JsonObject) -> list[Memory]:
    items = data.get("items")
    _require(isinstance(items, list) and len(items) <= 100)
    assert isinstance(items, list)
    return [_memory(item) for item in items]


def _cursor(value: object) -> str:
    _require(isinstance(value, str) and 1 <= len(value) <= 1_024)
    assert isinstance(value, str)
    _encoded(value)
    return value


def _page(value: object) -> Page:
    data = _object(value)
    _require("next_cursor" in data)
    cursor = data["next_cursor"]
    return Page(_items(data), _cursor(cursor) if cursor is not None else None)


def _search(value: object, expected_source_filter: bool | None, mode: SearchMode) -> SearchResult:
    data = _object(value)
    items = _items(data)
    if expected_source_filter is None:
        _require("explanation" not in data)
        return SearchResult(items)
    explanation = _object(data.get("explanation"))
    matched_on = "live_embedding" if mode == "semantic" else "live_text"
    _require(
        set(explanation) == {"mode", "matched_on", "source_filter_applied"}
        and explanation["mode"] == mode
        and explanation["matched_on"] == matched_on
        and explanation["source_filter_applied"] is expected_source_filter
    )
    return SearchResult(items, SearchExplanation(mode, matched_on, expected_source_filter))


def _get_path(user_id: str, id: str = "", suffix: str = "") -> str:
    path = _ROOT + ("/" + _uuid(id) if id else "")
    return path + suffix + "?" + urlencode({"user_id": _text(user_id, 256, user=True)})


def _optional_page(limit: int | Unset) -> dict[str, int]:
    if isinstance(limit, Unset):
        return {}
    _require(type(limit) is int and 1 <= limit <= 100)
    return {"limit": limit}


def health() -> RequestSpec[Status]:
    return RequestSpec("GET", "/health", 200, _status, protected=False)


def ready() -> RequestSpec[Status]:
    return RequestSpec("GET", "/ready", 200, _status, protected=False)


def add(
    user_id: str, text: str, metadata: JsonObject | Unset, source_ref: str | Unset,
    evidence_refs: list[str] | Unset, key: str | Unset,
) -> RequestSpec[Receipt]:
    body: JsonObject = {"user_id": _text(user_id, 256, user=True), "text": _text(text, 32_768)}
    if not isinstance(metadata, Unset):
        body["metadata"] = _metadata(metadata)
    if not isinstance(source_ref, Unset):
        body["source_ref"] = _source_reference(source_ref)
    if not isinstance(evidence_refs, Unset):
        body["evidence_refs"] = [*_evidence_references(evidence_refs)]
    key = str(uuid4()) if isinstance(key, Unset) else key
    _require(isinstance(key, str) and bool(_KEY.fullmatch(key)))
    return RequestSpec("POST", _ROOT, 201, _receipt, body=body, key=key)


def listing(user_id: str, limit: int | Unset, cursor: str | Unset) -> RequestSpec[Page]:
    query: dict[str, int | str] = {"user_id": _text(user_id, 256, user=True), **_optional_page(limit)}
    if not isinstance(cursor, Unset):
        query["cursor"] = _cursor(cursor)
    return RequestSpec("GET", _ROOT + "?" + urlencode(query), 200, _page)


def _exact_filters(source_ref: str | Unset, metadata_equals: MetadataEquals | Unset) -> JsonObject:
    body: JsonObject = {}
    if not isinstance(source_ref, Unset):
        body["source_ref"] = _source_reference(source_ref)
    if not isinstance(metadata_equals, Unset):
        _require(isinstance(metadata_equals, dict) and set(metadata_equals) == {"key", "value"})
        key, value = metadata_equals["key"], metadata_equals["value"]
        _require(isinstance(key, str) and 1 <= len(_encoded(key)) <= 128)
        _require(isinstance(value, str) and len(_encoded(value)) <= 256)
        body["metadata_equals"] = {"key": key, "value": value}
    return body


def search(
    user_id: str, query: str, limit: int | Unset, source_ref: str | Unset, created_from: str | Unset,
    metadata_equals: MetadataEquals | Unset, explain: bool | Unset, mode: SearchMode | Unset = UNSET,
) -> RequestSpec[SearchResult]:
    body: JsonObject = {"user_id": _text(user_id, 256, user=True), "query": _text(query, 1_024),
                        **_optional_page(limit), **_exact_filters(source_ref, metadata_equals)}
    if not isinstance(created_from, Unset):
        _date(created_from)
        body["created_from"] = created_from
    _require(isinstance(explain, Unset) or type(explain) is bool)
    if explain is True:
        body["explain"] = True
    expected_source_filter = "source_ref" in body if explain is True else None
    expected_mode: SearchMode = "lexical"
    if not isinstance(mode, Unset):
        _require(mode in ("lexical", "semantic"))
        expected_mode = mode
        body["mode"] = mode
    return RequestSpec("POST", _ROOT + "/search", 200, lambda data: _search(data, expected_source_filter, expected_mode), body=body)


def _retention_candidate(value: object) -> RetentionCandidate:
    data = _object(value)
    return RetentionCandidate(_uuid(data.get("id")), _date(data.get("created_at")), _uuid(data.get("revision")))


def _reviewed_targets(items: object, *, allow_empty: bool = False) -> tuple[list[Json], set[str]]:
    _require(isinstance(items, list) and len(items) <= 100 and (allow_empty or bool(items)))
    assert isinstance(items, list)
    targets: list[Json] = []
    ids: set[str] = set()
    for item in items:
        target = _object(item)
        _require(target.keys() == {"id", "revision"})
        id, revision = _uuid(target["id"]), _uuid(target["revision"])
        ids.add(id.lower())
        targets.append({"id": id, "revision": revision})
    _require(len(ids) == len(items))
    return targets, ids


def apply_retention(
    user_id: str, created_through: str, items: list[RetentionTarget], source_ref: str | Unset,
    metadata_equals: MetadataEquals | Unset,
) -> RequestSpec[RetentionApplyReceipt]:
    _date(created_through)
    targets, ids = _reviewed_targets(items)
    expected = sorted(ids)

    def decode(value: object) -> RetentionApplyReceipt:
        deleted = _object(value).get("deleted_ids")
        _require(isinstance(deleted, list) and len(deleted) == len(expected))
        assert isinstance(deleted, list)
        decoded = [_uuid(id) for id in deleted]
        _require([id.lower() for id in decoded] == expected)
        return RetentionApplyReceipt(decoded)

    body: JsonObject = {"user_id": _text(user_id, 256, user=True), "created_through": created_through,
                        "items": targets, **_exact_filters(source_ref, metadata_equals)}
    return RequestSpec("POST", _ROOT + "/retention/apply", 200, decode, body=body)


def prune_history(user_id: str, key: str) -> RequestSpec[HistoryPruneReceipt]:
    _require(isinstance(key, str) and bool(_KEY.fullmatch(key)))

    def decode(value: object) -> HistoryPruneReceipt:
        count = _object(value).get("pruned_count")
        _require(type(count) is int and 0 <= count <= 100)
        assert isinstance(count, int)
        return HistoryPruneReceipt(count)

    return RequestSpec("POST", _ROOT + "/history/prune", 200, decode,
                       body={"user_id": _text(user_id, 256, user=True)}, key=key)


def set_history_hold(user_id: str, held: bool, key: str) -> RequestSpec[HistoryHoldReceipt]:
    _require(isinstance(held, bool) and isinstance(key, str) and bool(_KEY.fullmatch(key)))

    def decode(value: object) -> HistoryHoldReceipt:
        _require(_object(value).get("held") is held)
        return HistoryHoldReceipt(held)

    return RequestSpec("POST", _ROOT + "/history/hold", 200, decode,
                       body={"user_id": _text(user_id, 256, user=True), "held": held}, key=key)


def refresh_profile(user_id: str, keys: list[str]) -> RequestSpec[DerivedProfile]:
    _require(isinstance(keys, list) and 1 <= len(keys) <= 16)
    _require(all(isinstance(key, str) and bool(_PROFILE_KEY.fullmatch(key)) for key in keys))
    positions = {key: index for index, key in enumerate(keys)}
    _require(len(positions) == len(keys))

    def decode(value: object) -> DerivedProfile:
        attributes = _object(value).get("attributes")
        _require(isinstance(attributes, list) and len(attributes) <= len(positions))
        assert isinstance(attributes, list)
        decoded: list[ProfileAttribute] = []
        last = -1
        for item in attributes:
            data = _object(item)
            key = data.get("key")
            _require(isinstance(key, str))
            assert isinstance(key, str)
            position = positions.get(key, -1)
            _require(position > last)
            last = position
            scalar = data.get("value")
            _require(isinstance(scalar, (str, bool, int, float)))
            assert isinstance(scalar, (str, bool, int, float))
            if isinstance(scalar, str):
                _require(len(_encoded(scalar)) <= 256)
            elif not isinstance(scalar, bool):
                _number(scalar)
            evidence = _object(data.get("evidence"))
            decoded.append(ProfileAttribute(key, scalar, ProfileEvidence(
                _uuid(evidence.get("id")), _uuid(evidence.get("revision")), *_source_evidence(evidence),
            )))
        return DerivedProfile(decoded)

    return RequestSpec("POST", _ROOT + "/profile/refresh", 200, decode,
                       body={"user_id": _text(user_id, 256, user=True), "keys": list(keys)})


def lookup_evidence(user_id: str, evidence_ref: str, limit: int | Unset, cursor: str | Unset) -> RequestSpec[EvidenceLookupPage]:
    body: JsonObject = {"user_id": _text(user_id, 256, user=True), "evidence_ref": _source_reference(evidence_ref),
                        **_optional_page(limit)}
    if not isinstance(cursor, Unset):
        body["cursor"] = _cursor(cursor)

    def match(value: object) -> EvidenceMatch:
        data = _object(value)
        live, retained = data.get("live"), data.get("retained")
        _require(isinstance(live, bool) and isinstance(retained, bool) and (live or retained))
        assert isinstance(live, bool) and isinstance(retained, bool)
        return EvidenceMatch(_uuid(data.get("id")), _uuid(data.get("current_revision")), live, retained)

    def decode(value: object) -> EvidenceLookupPage:
        data = _object(value)
        items = data.get("items")
        _require(isinstance(items, list) and len(items) <= 100 and "next_cursor" in data)
        assert isinstance(items, list)
        next_cursor = data["next_cursor"]
        return EvidenceLookupPage([match(item) for item in items], None if next_cursor is None else _cursor(next_cursor))

    return RequestSpec("POST", _ROOT + "/evidence/lookup", 200, decode, body=body)


def _review_token(value: object) -> str:
    _require(isinstance(value, str) and bool(_REVIEW_TOKEN.fullmatch(value)))
    assert isinstance(value, str)
    return value


def preview_evidence_withdrawal(user_id: str, evidence_ref: str) -> RequestSpec[EvidenceWithdrawalPreview]:
    ref = _source_reference(evidence_ref)

    def decode(value: object) -> EvidenceWithdrawalPreview:
        data = _object(value)
        token = _review_token(data.get("review_token"))
        items = data.get("items")
        _require(isinstance(items, list) and len(items) <= 100)
        assert isinstance(items, list)
        decoded: list[EvidenceWithdrawalItem] = []
        for item in items:
            data = _object(item)
            action = data.get("action")
            removed, updated = data.get("retained_removed"), data.get("retained_updated")
            _require(action == "delete" or action == "keep")
            assert action == "delete" or action == "keep"
            _require(type(removed) is int and type(updated) is int)
            assert type(removed) is int and type(updated) is int
            remaining = _evidence_references(data.get("remaining_evidence_refs"), allow_empty=True)
            _require(removed >= 0 and updated >= 0 and removed + updated <= _MAX_RETAINED_IMPACT and ref not in remaining)
            _require(action != "delete" or (not remaining and updated == 0))
            decoded.append(EvidenceWithdrawalItem(
                _uuid(data.get("id")), _uuid(data.get("revision")), action, remaining, removed, updated,
            ))
        _require(len({item.id.lower() for item in decoded}) == len(decoded))
        return EvidenceWithdrawalPreview(decoded, token)

    return RequestSpec("POST", _WITHDRAWAL_PATH + "/preview", 200, decode,
                       body={"user_id": _text(user_id, 256, user=True), "evidence_ref": ref})


def apply_evidence_withdrawal(
    user_id: str, evidence_ref: str, review_token: str, items: list[EvidenceWithdrawalTarget], actor: str | Unset,
) -> RequestSpec[EvidenceWithdrawalReceipt]:
    targets, expected = _reviewed_targets(items, allow_empty=True)
    body: JsonObject = {"user_id": _text(user_id, 256, user=True), "evidence_ref": _source_reference(evidence_ref),
                        "review_token": _review_token(review_token), "items": targets}
    if not isinstance(actor, Unset):
        _require(isinstance(actor, str) and bool(_WITHDRAWAL_ACTOR.fullmatch(actor)))
        body["actor"] = actor

    def decode(value: object) -> EvidenceWithdrawalReceipt:
        data = _object(value)
        deleted, kept = data.get("deleted_ids"), data.get("kept_ids")
        _require(isinstance(deleted, list) and isinstance(kept, list) and len(deleted) + len(kept) == len(expected))
        assert isinstance(deleted, list) and isinstance(kept, list)
        deleted_ids, kept_ids = [_uuid(id) for id in deleted], [_uuid(id) for id in kept]
        _require({id.lower() for id in (*deleted_ids, *kept_ids)} == expected)
        return EvidenceWithdrawalReceipt(deleted_ids, kept_ids)

    return RequestSpec("POST", _WITHDRAWAL_PATH + "/apply", 200, decode, body=body)


def preview_retention(
    user_id: str, created_through: str, limit: int | Unset, source_ref: str | Unset,
    metadata_equals: MetadataEquals | Unset, cursor: str | None | Unset,
) -> RequestSpec[RetentionPreview]:
    _date(created_through)
    body: JsonObject = {"user_id": _text(user_id, 256, user=True), "created_through": created_through,
                        **_optional_page(limit), **_exact_filters(source_ref, metadata_equals)}
    if not isinstance(cursor, Unset):
        body["cursor"] = _cursor(cursor) if cursor is not None else None

    def decode(value: object) -> RetentionPreview:
        data = _object(value)
        items, has_more = data.get("items"), data.get("has_more")
        _require(isinstance(items, list) and len(items) <= 100 and isinstance(has_more, bool))
        assert isinstance(items, list) and isinstance(has_more, bool)
        raw_cursor = data.get("next_cursor")
        if "cursor" in body or "next_cursor" in data:
            _require("next_cursor" in data and has_more == (raw_cursor is not None) and (not has_more or bool(items)))
        next_cursor = _cursor(raw_cursor) if raw_cursor is not None else None
        return RetentionPreview([_retention_candidate(item) for item in items], has_more, next_cursor)

    return RequestSpec("POST", _ROOT + "/retention/preview", 200, decode, body=body)


def index_memory(user_id: str, id: str, if_revision: str) -> RequestSpec[SemanticIndexReceipt]:
    id, if_revision = _uuid(id), _uuid(if_revision)

    def decode(value: object) -> SemanticIndexReceipt:
        data = _object(value)
        indexed_id, revision = _uuid(data.get("id")), _uuid(data.get("revision"))
        _require(indexed_id.lower() == id.lower() and revision.lower() == if_revision.lower())
        return SemanticIndexReceipt(indexed_id, revision)

    body: JsonObject = {"user_id": _text(user_id, 256, user=True), "if_revision": if_revision}
    return RequestSpec("POST", _ROOT + "/" + id + "/semantic-index", 200, decode, body=body)


def _coverage_counts(data: JsonObject) -> tuple[int, int, bool]:
    scanned_count, indexed_count, truncated = data.get("scanned_count"), data.get("indexed_count"), data.get("truncated")
    _require(type(scanned_count) in (int, float) and 0 <= scanned_count <= _SEMANTIC_COVERAGE_SCAN
             and scanned_count == int(scanned_count))
    _require(type(indexed_count) in (int, float) and 0 <= indexed_count <= scanned_count
             and indexed_count == int(indexed_count))
    _require(isinstance(truncated, bool) and (not truncated or scanned_count == _SEMANTIC_COVERAGE_SCAN))
    assert isinstance(scanned_count, (int, float)) and isinstance(indexed_count, (int, float)) and isinstance(truncated, bool)
    return int(scanned_count), int(indexed_count), truncated


def semantic_index_coverage(user_id: str) -> RequestSpec[SemanticIndexCoverage]:
    def decode(value: object) -> SemanticIndexCoverage:
        return SemanticIndexCoverage(*_coverage_counts(_object(value)))

    return RequestSpec("GET", _get_path(user_id, suffix="/semantic-index/coverage"), 200, decode)


def filtered_semantic_index_coverage(
    user_id: str, source_ref: str | Unset, created_from: str | Unset, metadata_equals: MetadataEquals | Unset,
) -> RequestSpec[FilteredSemanticIndexCoverage]:
    body: JsonObject = {"user_id": _text(user_id, 256, user=True), **_exact_filters(source_ref, metadata_equals)}
    if not isinstance(created_from, Unset):
        _date(created_from)
        body["created_from"] = created_from

    def decode(value: object) -> FilteredSemanticIndexCoverage:
        data = _object(value)
        scanned, indexed, truncated = _coverage_counts(data)
        matching = data.get("matching_count")
        _require(type(matching) in (int, float) and indexed <= matching <= scanned and matching == int(matching))
        assert isinstance(matching, (int, float))
        return FilteredSemanticIndexCoverage(scanned, indexed, truncated, int(matching))

    return RequestSpec("POST", _ROOT + "/semantic-index/coverage", 200, decode, body=body)


def _consolidation_candidates(value: object) -> ConsolidationCandidates:
    data = _object(value)
    groups, scanned_count, truncated = data.get("groups"), data.get("scanned_count"), data.get("truncated")
    _require(isinstance(groups, list) and len(groups) <= _CONSOLIDATION_SCAN // 2)
    _require(type(scanned_count) in (int, float) and 0 <= scanned_count <= _CONSOLIDATION_SCAN
             and scanned_count == int(scanned_count))
    _require(isinstance(truncated, bool) and (not truncated or scanned_count == _CONSOLIDATION_SCAN))
    assert isinstance(groups, list) and isinstance(scanned_count, (int, float)) and isinstance(truncated, bool)
    decoded: list[list[str]] = []
    for group in groups:
        _require(isinstance(group, list) and 2 <= len(group) <= _CONSOLIDATION_SCAN)
        assert isinstance(group, list)
        decoded.append([_uuid(id) for id in group])
    ids = [id.lower() for group in decoded for id in group]
    _require(len(ids) <= scanned_count and len(set(ids)) == len(ids))
    return ConsolidationCandidates(decoded, int(scanned_count), truncated)


def discover_consolidation_candidates(user_id: str) -> RequestSpec[ConsolidationCandidates]:
    return RequestSpec("GET", _get_path(user_id, suffix="/consolidation/candidates"), 200, _consolidation_candidates)


def preview_consolidation(user_id: str, keep_id: str, remove_id: str) -> RequestSpec[ConsolidationPreview]:
    keep_id, remove_id = _uuid(keep_id), _uuid(remove_id)
    _require(keep_id.lower() != remove_id.lower())
    body: JsonObject = {"user_id": _text(user_id, 256, user=True), "keep_id": keep_id, "remove_id": remove_id}
    return RequestSpec("POST", _ROOT + "/consolidation/preview", 200,
                       lambda data: _consolidation_preview(data, keep_id, remove_id), body=body)


def get(user_id: str, id: str, as_of: str | Unset = UNSET) -> RequestSpec[Memory]:
    path = _get_path(user_id, _uuid(id))
    if not isinstance(as_of, Unset):
        _date(as_of)
        path += "&" + urlencode({"as_of": as_of})
    return RequestSpec("GET", path, 200, _memory)


def _audit_sequence(value: object, *, genesis: bool = False) -> int:
    _require(isinstance(value, str) and bool(_AUDIT_SEQUENCE.fullmatch(value)))
    assert isinstance(value, str)
    sequence = int(value)
    _require((genesis or sequence > 0) and sequence <= _AUDIT_MAX_SEQUENCE)
    return sequence


def _assistant_scope(user_id: str, namespace: str, key: str) -> JsonObject:
    _require(isinstance(namespace, str) and bool(re.fullmatch(r"[a-z0-9_-]{1,64}", namespace)))
    _require(isinstance(key, str) and bool(_ASSISTANT_KEY.fullmatch(key)))
    return {"user_id": _text(user_id, 256, user=True), "namespace": namespace, "key": key}


def resolve_assistant_key(user_id: str, namespace: str, key: str) -> RequestSpec[AssistantResolveResult]:
    def decode(value: object) -> AssistantResolveResult:
        data = _object(value)
        state = data.get("state")
        if state == "live":
            _require(data.keys() == {"state", "id", "revision"})
            return AssistantResolveResult("live", _uuid(data["id"]), _uuid(data["revision"]))
        _require(data.keys() == {"state"} and state in ("absent", "retired"))
        return AssistantResolveResult("absent" if state == "absent" else "retired")

    return RequestSpec("POST", _ASSISTANT_RESOLVE, 200, decode, body=_assistant_scope(user_id, namespace, key))


def apply_assistant_write(
    user_id: str, namespace: str, key: str, actor: str, expires_at: str, action: Literal["put", "delete"],
    expected: Literal["absent"] | AssistantTarget, idempotency_key: str, text: str | Unset,
) -> RequestSpec[AssistantApplyReceipt]:
    body = _assistant_scope(user_id, namespace, key)
    _require(isinstance(idempotency_key, str) and bool(_KEY.fullmatch(idempotency_key)))
    _require(isinstance(actor, str) and bool(_WITHDRAWAL_ACTOR.fullmatch(actor)))
    _date(expires_at)
    body.update(actor=actor, expires_at=expires_at, action=action)
    if action == "put":
        body["text"] = _text(text, 32_768)
    else:
        _require(action == "delete" and isinstance(text, Unset))

    if expected == "absent":
        _require(action == "put")
        body["expected"] = "absent"
        target = None
    else:
        guard = _object(expected)
        _require(guard.keys() == {"id", "revision"})
        target = (_uuid(guard["id"]), _uuid(guard["revision"]))
        body["expected"] = {"id": target[0], "revision": target[1]}

    def decode(value: object) -> AssistantApplyReceipt:
        data = _object(value)
        _require(data.keys() == {"outcome", "id", "revision", "sequence"})
        id, revision = _uuid(data["id"]), _uuid(data["revision"])
        sequence = data["sequence"]
        _audit_sequence(sequence)
        assert isinstance(sequence, str)
        if target is None:
            _require(data["outcome"] == "created" and id.lower() == revision.lower())
            return AssistantApplyReceipt("created", id, revision, sequence)
        _require(id.lower() == target[0].lower())
        same_revision = revision.lower() == target[1].lower()
        if action == "delete":
            _require(data["outcome"] == "deleted" and same_revision)
            return AssistantApplyReceipt("deleted", id, revision, sequence)
        _require(data["outcome"] == "corrected" and not same_revision)
        return AssistantApplyReceipt("corrected", id, revision, sequence)

    return RequestSpec("POST", "/v1/assistant/apply", 200, decode, body=body, key=idempotency_key)


def _audit_event_header(data: JsonObject, user_id: str, sequence: str) -> AuditEventHeader:
    format_version, operation = data.get("format_version"), data.get("operation")
    _require(not isinstance(format_version, bool) and isinstance(format_version, (int, float))
             and isinstance(operation, str) and (
                 (format_version == 1 and operation == "evidence.withdrawn")
                 or (format_version == 2 and operation in _AUDIT_FORMAT_2_OPERATIONS)
             ))
    assert isinstance(format_version, (int, float)) and isinstance(operation, str)
    _require(data.get("user_id") == user_id and data.get("sequence") == sequence)
    previous_hash, event_hash = _review_token(data.get("previous_hash")), _review_token(data.get("event_hash"))
    return AuditEventHeader(_source_reference(data.get("workspace_id")), user_id, sequence, int(format_version),
                            operation, _date(data.get("occurred_at")), _source_reference(data.get("principal_id")),
                            previous_hash, event_hash)


def get_audit_event_header(user_id: str, sequence: str) -> RequestSpec[AuditEventHeader]:
    user_id = _text(user_id, 256, user=True)
    _audit_sequence(sequence)

    path = f"/v1/audit/events/{sequence}?" + urlencode({"user_id": user_id})
    return RequestSpec("GET", path, 200, lambda value: _audit_event_header(_object(value), user_id, sequence))


def _audit_id(value: Json) -> str:
    _require(isinstance(value, str) and bool(_AUDIT_UUID.fullmatch(value)))
    assert isinstance(value, str)
    return value


def _audit_count(value: Json) -> int:
    _require(type(value) in (int, float) and 0 <= value <= _MAX_RETAINED_IMPACT and value == int(value))
    assert isinstance(value, (int, float))
    return int(value)


def _audit_tuple(value: Json, size: int) -> list[Json]:
    _require(isinstance(value, list) and len(value) == size)
    assert isinstance(value, list)
    return value


def _withdrawal_audit_effect(effect: Json) -> tuple[str, str, str | None, int, int]:
    id, reviewed, resulting, removed, updated = _audit_tuple(effect, 5)
    remaining = None if resulting is None else _audit_id(resulting)
    removed_count, updated_count = _audit_count(removed), _audit_count(updated)
    _require(removed_count + updated_count <= _MAX_RETAINED_IMPACT and (remaining is not None or updated_count == 0))
    return _audit_id(id), _audit_id(reviewed), remaining, removed_count, updated_count


def _audit_revision_pair(effect: Json) -> tuple[str, str]:
    id, revision = _audit_tuple(effect, 2)
    return _audit_id(id), _audit_id(revision)


def _audit_revision_change(effect: Json) -> tuple[str, str, str | None]:
    id, previous, resulting = _audit_tuple(effect, 3)
    return _audit_id(id), _audit_id(previous), None if resulting is None else _audit_id(resulting)


def _audit_effects(operation: str, value: Json) -> list[AuditEffect]:
    _require(isinstance(value, list) and len(value) <= 100)
    assert isinstance(value, list)
    if operation == "evidence.withdrawn":
        withdrawn = [_withdrawal_audit_effect(item) for item in value]
        _require(all(previous[0] < current[0] for previous, current in zip(withdrawn, withdrawn[1:])))
        return list(withdrawn)
    if operation in ("history.hold_set", "history.hold_released"):
        _require(len(value) == 0)
        return []
    if operation in ("consolidation.applied", "consolidation.rejected"):
        keep, remove = _audit_tuple(value, 2)
        kept, removed = _audit_revision_change(keep), _audit_revision_change(remove)
        _require(kept[0] != removed[0])
        if operation == "consolidation.applied":
            _require(kept[2] is not None and kept[2] != kept[1] and removed[2] is None)
        else:
            _require(kept[2] == kept[1] and removed[2] == removed[1])
        return [kept, removed]
    if operation == "memory.patched":
        (item,) = _audit_tuple(value, 1)
        patched = _audit_revision_change(item)
        _require(patched[2] is not None and patched[2] != patched[1])
        return [patched]
    pairs = [_audit_revision_pair(item) for item in value]
    if operation == "history.pruned":
        _require(bool(pairs) and all(previous < current for previous, current in zip(pairs, pairs[1:])))
    elif operation == "retention.applied":
        _require(bool(pairs) and all(previous[0] < current[0] for previous, current in zip(pairs, pairs[1:])))
    else:
        _require(len(pairs) == 1 and (operation != "memory.created" or pairs[0][0] == pairs[0][1]))
    return list(pairs)


def _audit_event(value: Json, user_id: str, sequence: str) -> AuditEvent:
    data = _object(value)
    _require(data.keys() == _AUDIT_EVENT_KEYS)
    header = _audit_event_header(data, user_id, sequence)
    digest = data["approval_digest"]
    if header.format_version == 1:
        digest = _review_token(digest)
    else:
        _require(digest is None)
    assert isinstance(digest, str) or digest is None
    return AuditEvent(
        header.workspace_id, header.user_id, header.sequence, header.format_version, header.operation, header.occurred_at,
        header.principal_id, header.previous_hash, header.event_hash, digest, _audit_effects(header.operation, data["effects"]),
    )


def get_audit_event_range(user_id: str, start_sequence: str, end_sequence: str) -> RequestSpec[list[AuditEvent]]:
    user_id = _text(user_id, 256, user=True)
    start = _audit_sequence(start_sequence, genesis=True)
    count = _audit_sequence(end_sequence) - start
    _require(1 <= count <= _AUDIT_MAX_RANGE)

    def decode(value: object) -> list[AuditEvent]:
        _require(isinstance(value, list) and len(value) == count)
        assert isinstance(value, list)
        events = [_audit_event(event, user_id, str(sequence)) for sequence, event in enumerate(value, start + 1)]
        _require(all(event.workspace_id == events[0].workspace_id for event in events))
        return events

    path = "/v1/audit/events?" + urlencode(
        {"user_id": user_id, "start_sequence": start_sequence, "end_sequence": end_sequence},
    )
    return RequestSpec("GET", path, 200, decode)


def previous(user_id: str, id: str) -> RequestSpec[PreviousResult]:
    return RequestSpec("GET", _get_path(user_id, _uuid(id), "/previous"), 200, _previous)


def decide_consolidation(
    user_id: str, keep_id: str, remove_id: str, keep_revision: str, remove_revision: str,
    decision: ConsolidationDecision,
) -> RequestSpec[ConsolidationDecisionReceipt]:
    keep_id, remove_id = _uuid(keep_id), _uuid(remove_id)
    keep_revision, remove_revision = _uuid(keep_revision), _uuid(remove_revision)
    _require(keep_id.lower() != remove_id.lower() and decision in ("approve", "reject"))
    body = {"user_id": _text(user_id, 256, user=True), "keep_id": keep_id, "remove_id": remove_id,
            "keep_revision": keep_revision, "remove_revision": remove_revision, "decision": decision}

    def decode(value: object) -> ConsolidationDecisionReceipt:
        data = _object(value)
        keep, remove, revision = _uuid(data.get("keep_id")), _uuid(data.get("remove_id")), _uuid(data.get("keep_revision"))
        _require(keep.lower() == keep_id.lower() and remove.lower() == remove_id.lower()
                 and data.get("decision") == decision and (revision.lower() == keep_revision.lower()) == (decision == "reject"))
        return ConsolidationDecisionReceipt(keep, remove, revision, decision)

    return RequestSpec("POST", _ROOT + "/consolidation/decision", 200, decode, body=body)


def history(user_id: str, id: str) -> RequestSpec[RevisionHistoryResult]:
    return RequestSpec("GET", _get_path(user_id, _uuid(id), "/history"), 200, _history)


def update(user_id: str, id: str, patch: object) -> RequestSpec[Memory]:
    data = _object(patch)
    _require(bool(data.keys() & {"text", "metadata", "evidence_refs"}) and
             data.keys() <= {"text", "metadata", "if_revision", "retain_previous", "retain_history", "change_reason", "evidence_refs"})
    body: JsonObject = {}
    if "text" in data:
        body["text"] = _text(data["text"], 32_768)
    if "metadata" in data:
        body["metadata"] = _metadata(data["metadata"])
    if "if_revision" in data:
        body["if_revision"] = _uuid(data["if_revision"])
    if "retain_previous" in data:
        retain = data["retain_previous"]
        _require(isinstance(retain, bool) and (not retain or "if_revision" in body))
        body["retain_previous"] = retain
    if "retain_history" in data:
        retain_history = data["retain_history"]
        _require(isinstance(retain_history, bool) and
                 (not retain_history or ("if_revision" in body and body.get("retain_previous") is not False)))
        body["retain_history"] = retain_history
    if "evidence_refs" in data:
        _require("if_revision" in body)
        body["evidence_refs"] = [*_evidence_references(data["evidence_refs"], allow_empty=True)]
    if "change_reason" in data:
        _require(body.get("retain_history") is True)
        body["change_reason"] = _text(data["change_reason"], 512)
    return RequestSpec("PATCH", _get_path(user_id, _uuid(id)), 200, _memory, body=body)


def erase_memory(user_id: str, id: str, if_revision: str, key: str) -> RequestSpec[None]:
    _require(isinstance(key, str) and bool(_KEY.fullmatch(key)))
    return RequestSpec("POST", f"{_ROOT}/{_uuid(id)}/erase", 204, lambda _: None,
                       body={"user_id": _text(user_id, 256, user=True), "if_revision": _uuid(if_revision)}, key=key)


def delete(user_id: str, id: str) -> RequestSpec[None]:
    return RequestSpec("DELETE", _get_path(user_id, _uuid(id)), 204, lambda _: None)


def settings(base_url: str, api_key: str, timeout: float) -> tuple[str, float]:
    _require(isinstance(base_url, str) and bool(re.fullmatch(r"https?://[^/]+(?:/.*)?", base_url)))
    _require(not re.search(r"[\\\s?#\x00-\x1f\x7f]", base_url))
    _require(isinstance(api_key, str) and bool(_BEARER.fullmatch(api_key)))
    url = urlsplit(base_url)
    _require(bool(url.hostname) and "@" not in url.netloc and (url.port is None or url.port > 0))
    _require(url.scheme == "https" or url.hostname in ("localhost", "127.0.0.1", "::1"))
    prefix = url.path.removesuffix("/")
    if prefix:
        _require(all(segment not in (".", "..") and bool(_SEGMENT.fullmatch(segment)) for segment in prefix[1:].split("/")))
    return f"{url.scheme}://{url.netloc}{prefix}", deadline(timeout)


def deadline(value: float) -> float:
    _require(type(value) in (int, float) and 0.001 <= value <= 120)
    return float(value)


def _invalid_constant(_constant: str) -> None:
    raise ValueError("Invalid JSON constant.")


def decode[T](spec: RequestSpec[T], status: int, request_id: str, media: str, raw: bytes) -> T:
    correlation = request_id if _UUID.fullmatch(request_id) else None
    details = {"status": status, "request_id": correlation}
    if 300 <= status < 400:
        raise MemoryApiError("redirect", **details)
    if correlation is None or (status != spec.success and not 400 <= status <= 599):
        raise MemoryApiError("response", **details)
    if status == 204:
        if raw:
            raise MemoryApiError("response", **details)
        return spec.decode(None)
    if not _MEDIA.fullmatch(media):
        raise MemoryApiError("response", **details)
    try:
        value = json.loads(raw.decode("utf-8"), parse_constant=_invalid_constant)
        if status == spec.success:
            return spec.decode(value)
        body = _object(_object(value).get("error"))
        code = body.get("code")
        message = body.get("message")
        _require(isinstance(code, str) and 1 <= len(code) <= 80)
        _require(isinstance(message, str) and 1 <= len(message) <= 256 and body.get("request_id") == correlation)
    except (ValueError, TypeError, OverflowError, RecursionError):
        pass
    else:
        assert isinstance(code, str)
        read = spec.read_only
        raise MemoryApiError("http", **details, code=code, retryable=read and status == 503 and code == "unavailable")
    raise MemoryApiError("response", **details)
