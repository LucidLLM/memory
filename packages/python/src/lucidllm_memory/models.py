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
class AssistantResolveResult:
    state: Literal["absent", "retired", "live"]
    id: str | None = None
    revision: str | None = None


class AssistantTarget(TypedDict):
    id: str
    revision: str


@dataclass(frozen=True, slots=True)
class AssistantApplyReceipt:
    outcome: Literal["created", "corrected", "deleted"]
    id: str
    revision: str
    sequence: str


@dataclass(frozen=True, slots=True)
class AuditEventHeader:
    workspace_id: str
    user_id: str
    sequence: str
    format_version: int
    operation: str
    occurred_at: datetime
    principal_id: str
    previous_hash: str
    event_hash: str


type AuditEffect = tuple[str, str] | tuple[str, str, str | None] | tuple[str, str, str | None, int, int]


@dataclass(frozen=True, slots=True)
class AuditEvent(AuditEventHeader):
    approval_digest: str | None
    effects: list[AuditEffect]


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
    evidence_refs: list[str] | None = None


@dataclass(frozen=True, slots=True)
class Page:
    items: list[Memory]
    next_cursor: str | None


SearchMode = Literal["lexical", "semantic"]


@dataclass(frozen=True, slots=True)
class SemanticIndexReceipt:
    id: str
    revision: str


@dataclass(frozen=True, slots=True)
class SemanticIndexCoverage:
    scanned_count: int
    indexed_count: int
    truncated: bool


@dataclass(frozen=True, slots=True)
class FilteredSemanticIndexCoverage(SemanticIndexCoverage):
    matching_count: int


@dataclass(frozen=True, slots=True)
class ProfileEvidence:
    id: str
    revision: str
    source_ref: str | None = None
    evidence_refs: list[str] | None = None


@dataclass(frozen=True, slots=True)
class ProfileAttribute:
    key: str
    value: str | int | float | bool
    evidence: ProfileEvidence


@dataclass(frozen=True, slots=True)
class DerivedProfile:
    attributes: list[ProfileAttribute]


class RetentionTarget(TypedDict):
    id: str
    revision: str


@dataclass(frozen=True, slots=True)
class RetentionApplyReceipt:
    deleted_ids: list[str]


@dataclass(frozen=True, slots=True)
class HistoryPruneReceipt:
    pruned_count: int


@dataclass(frozen=True, slots=True)
class HistoryHoldReceipt:
    held: bool


@dataclass(frozen=True, slots=True)
class RetentionCandidate(Receipt):
    revision: str


@dataclass(frozen=True, slots=True)
class EvidenceMatch:
    id: str
    current_revision: str
    live: bool
    retained: bool


@dataclass(frozen=True, slots=True)
class EvidenceLookupPage:
    items: list[EvidenceMatch]
    next_cursor: str | None


class EvidenceWithdrawalTarget(TypedDict):
    id: str
    revision: str


@dataclass(frozen=True, slots=True)
class EvidenceWithdrawalItem:
    id: str
    revision: str
    action: Literal["delete", "keep"]
    remaining_evidence_refs: list[str]
    retained_removed: int
    retained_updated: int


@dataclass(frozen=True, slots=True)
class EvidenceWithdrawalPreview:
    items: list[EvidenceWithdrawalItem]
    review_token: str


@dataclass(frozen=True, slots=True)
class EvidenceWithdrawalReceipt:
    deleted_ids: list[str]
    kept_ids: list[str]


@dataclass(frozen=True, slots=True)
class RetentionPreview:
    items: list[RetentionCandidate]
    has_more: bool
    next_cursor: str | None = None


@dataclass(frozen=True, slots=True)
class SearchExplanation:
    mode: SearchMode
    matched_on: Literal["live_text", "live_embedding"]
    source_filter_applied: bool


@dataclass(frozen=True, slots=True)
class SearchResult:
    items: list[Memory]
    explanation: SearchExplanation | None = None


@dataclass(frozen=True, slots=True)
class ConsolidationCandidates:
    groups: list[list[str]]
    scanned_count: int
    truncated: bool


@dataclass(frozen=True, slots=True)
class ConsolidationLineage:
    id: str
    revision: str


@dataclass(frozen=True, slots=True)
class PreviousVersion:
    revision: str
    text: str
    metadata: JsonObject
    updated_at: datetime
    change_reason: str | None = None
    evidence_refs: list[str] | None = None
    consolidated_from: ConsolidationLineage | None = None


@dataclass(frozen=True, slots=True)
class PreviousResult:
    current_revision: str
    previous: PreviousVersion | None


@dataclass(frozen=True, slots=True)
class RevisionHistoryResult:
    current_revision: str
    items: list[PreviousVersion]


@dataclass(frozen=True, slots=True)
class ConsolidationRecord:
    id: str
    revision: str
    source_ref: str | None = None
    evidence_refs: list[str] | None = None


@dataclass(frozen=True, slots=True)
class ConsolidationReplacement:
    text: str
    metadata: JsonObject
    source_ref: str | None = None
    evidence_refs: list[str] | None = None


@dataclass(frozen=True, slots=True)
class ConsolidationPreview:
    keep: ConsolidationRecord
    remove: ConsolidationRecord
    replacement: ConsolidationReplacement


type ConsolidationDecision = Literal["approve", "reject"]


@dataclass(frozen=True, slots=True)
class ConsolidationDecisionReceipt:
    keep_id: str
    remove_id: str
    keep_revision: str
    decision: ConsolidationDecision


class Patch(TypedDict, total=False):
    text: str
    metadata: JsonObject
    if_revision: str
    retain_previous: bool
    retain_history: bool
    change_reason: str
    evidence_refs: list[str]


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
