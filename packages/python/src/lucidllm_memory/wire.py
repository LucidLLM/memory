"""Request construction and response decoding shared by both public clients."""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
import json
import math
import re
import unicodedata
from urllib.parse import urlencode, urlsplit
from uuid import uuid4

from .models import Json, JsonObject, Memory, MemoryApiError, MetadataEquals, Page, PreviousResult, PreviousVersion, Receipt, SearchExplanation, SearchResult, Status

_UUID = re.compile(
    r"(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)", re.IGNORECASE
)
_TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z")
_KEY = re.compile(r"[A-Za-z0-9._~-]{1,128}")
_SOURCE_REF = re.compile(r"[A-Za-z0-9._~-]{1,128}")
_BEARER = re.compile(r"[A-Za-z0-9._~-]{1,512}")
_SEGMENT = re.compile(r"[A-Za-z0-9._~-]+")
_MEDIA = re.compile(r'application/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?', re.IGNORECASE)
_ROOT = "/v1/memories"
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


def _memory(value: object) -> Memory:
    data = _object(value)
    receipt = _receipt(value)
    return Memory(receipt.id, receipt.created_at, _text(data.get("user_id"), 256, user=True),
                  _text(data.get("text"), 32_768), _metadata(data.get("metadata")), _date(data.get("updated_at")),
                  _source_reference(data["source_ref"]) if "source_ref" in data else None,
                  _uuid(data["revision"]) if "revision" in data else None)


def _previous(value: object) -> PreviousResult:
    data = _object(value)
    _require("previous" in data)
    revision = _uuid(data.get("current_revision"))
    if data["previous"] is None:
        return PreviousResult(revision, None)
    snapshot = _object(data["previous"])
    return PreviousResult(revision, PreviousVersion(
        _uuid(snapshot.get("revision")), _text(snapshot.get("text"), 32_768),
        _metadata(snapshot.get("metadata")), _date(snapshot.get("updated_at")),
    ))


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


def _search(value: object, expected_source_filter: bool | None) -> SearchResult:
    data = _object(value)
    items = _items(data)
    if expected_source_filter is None:
        _require("explanation" not in data)
        return SearchResult(items)
    explanation = _object(data.get("explanation"))
    _require(
        set(explanation) == {"mode", "matched_on", "source_filter_applied"}
        and explanation["mode"] == "lexical"
        and explanation["matched_on"] == "live_text"
        and explanation["source_filter_applied"] is expected_source_filter
    )
    return SearchResult(items, SearchExplanation("lexical", "live_text", expected_source_filter))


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


def add(user_id: str, text: str, metadata: JsonObject | Unset, source_ref: str | Unset, key: str | Unset) -> RequestSpec[Receipt]:
    body: JsonObject = {"user_id": _text(user_id, 256, user=True), "text": _text(text, 32_768)}
    if not isinstance(metadata, Unset):
        body["metadata"] = _metadata(metadata)
    if not isinstance(source_ref, Unset):
        body["source_ref"] = _source_reference(source_ref)
    key = str(uuid4()) if isinstance(key, Unset) else key
    _require(isinstance(key, str) and bool(_KEY.fullmatch(key)))
    return RequestSpec("POST", _ROOT, 201, _receipt, body=body, key=key)


def listing(user_id: str, limit: int | Unset, cursor: str | Unset) -> RequestSpec[Page]:
    query: dict[str, int | str] = {"user_id": _text(user_id, 256, user=True), **_optional_page(limit)}
    if not isinstance(cursor, Unset):
        query["cursor"] = _cursor(cursor)
    return RequestSpec("GET", _ROOT + "?" + urlencode(query), 200, _page)


def search(
    user_id: str, query: str, limit: int | Unset, source_ref: str | Unset, created_from: str | Unset,
    metadata_equals: MetadataEquals | Unset, explain: bool | Unset,
) -> RequestSpec[SearchResult]:
    body: JsonObject = {"user_id": _text(user_id, 256, user=True), "query": _text(query, 1_024), **_optional_page(limit)}
    if not isinstance(source_ref, Unset):
        body["source_ref"] = _source_reference(source_ref)
    if not isinstance(created_from, Unset):
        _date(created_from)
        body["created_from"] = created_from
    if not isinstance(metadata_equals, Unset):
        _require(isinstance(metadata_equals, dict) and set(metadata_equals) == {"key", "value"})
        key, value = metadata_equals["key"], metadata_equals["value"]
        _require(isinstance(key, str) and 1 <= len(_encoded(key)) <= 128)
        _require(isinstance(value, str) and len(_encoded(value)) <= 256)
        body["metadata_equals"] = {"key": key, "value": value}
    _require(isinstance(explain, Unset) or type(explain) is bool)
    if explain is True:
        body["explain"] = True
    expected_source_filter = "source_ref" in body if explain is True else None
    return RequestSpec("POST", _ROOT + "/search", 200, lambda data: _search(data, expected_source_filter), body=body)


def get(user_id: str, id: str) -> RequestSpec[Memory]:
    return RequestSpec("GET", _get_path(user_id, _uuid(id)), 200, _memory)


def previous(user_id: str, id: str) -> RequestSpec[PreviousResult]:
    return RequestSpec("GET", _get_path(user_id, _uuid(id), "/previous"), 200, _previous)


def update(user_id: str, id: str, patch: object) -> RequestSpec[Memory]:
    data = _object(patch)
    _require(bool(data.keys() & {"text", "metadata"}) and data.keys() <= {"text", "metadata", "if_revision", "retain_previous"})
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
    return RequestSpec("PATCH", _get_path(user_id, _uuid(id)), 200, _memory, body=body)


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
        read = spec.method == "GET" or spec.path == _ROOT + "/search"
        raise MemoryApiError("http", **details, code=code, retryable=read and status == 503 and code == "unavailable")
    raise MemoryApiError("response", **details)
