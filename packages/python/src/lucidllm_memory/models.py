"""Public value models for the Memory HTTP SDK."""

from dataclasses import dataclass
from datetime import datetime
from typing import Literal, TypedDict

type Json = None | bool | int | float | str | list[Json] | dict[str, Json]
type JsonObject = dict[str, Json]
type FailureKind = Literal["http", "network", "timeout", "cancelled", "response", "validation", "redirect"]


class MetadataEquals(TypedDict):
    key: str
    value: str


@dataclass(frozen=True, slots=True)
class Status:
    status: Literal["ok"]


@dataclass(frozen=True, slots=True)
class Receipt:
    id: str
    created_at: datetime


@dataclass(frozen=True, slots=True)
class Memory(Receipt):
    user_id: str
    text: str
    metadata: JsonObject
    updated_at: datetime
    source_ref: str | None = None
    revision: str | None = None


@dataclass(frozen=True, slots=True)
class Page:
    items: list[Memory]
    next_cursor: str | None


@dataclass(frozen=True, slots=True)
class SearchExplanation:
    mode: Literal["lexical"]
    matched_on: Literal["live_text"]
    source_filter_applied: bool


@dataclass(frozen=True, slots=True)
class SearchResult:
    items: list[Memory]
    explanation: SearchExplanation | None = None


@dataclass(frozen=True, slots=True)
class PreviousVersion:
    revision: str
    text: str
    metadata: JsonObject
    updated_at: datetime


@dataclass(frozen=True, slots=True)
class PreviousResult:
    current_revision: str
    previous: PreviousVersion | None


class Patch(TypedDict, total=False):
    text: str
    metadata: JsonObject
    if_revision: str
    retain_previous: bool


_MESSAGES = {
    "http": "The Memory request was rejected.",
    "network": "The Memory service could not be reached.",
    "timeout": "The Memory request deadline expired.",
    "cancelled": "The Memory request was cancelled.",
    "response": "The Memory service returned an invalid response.",
    "validation": "Check the Memory request settings and fields.",
    "redirect": "The Memory request encountered a redirect.",
}


class MemoryApiError(Exception):
    """A bounded failure with safe service correlation fields when available."""

    def __init__(
        self,
        kind: FailureKind,
        *,
        status: int | None = None,
        code: str | None = None,
        request_id: str | None = None,
        retryable: bool = False,
    ) -> None:
        super().__init__(_MESSAGES[kind])
        self.kind = kind
        self.status = status
        self.code = code
        self.request_id = request_id
        self.retryable = retryable
