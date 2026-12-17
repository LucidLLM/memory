"""Public TypeScript-compatible HTTP models and clients for LucidLLM Memory."""

from typing import Final, Literal

from .client import AsyncMemoryClient, MemoryClient
from .models import (
    AssistantApplyReceipt, AssistantResolveResult, AssistantTarget, AuditEffect, AuditEvent, AuditEventHeader, ConsolidationCandidates, ConsolidationDecision, ConsolidationDecisionReceipt, ConsolidationLineage, ConsolidationPreview, ConsolidationRecord, ConsolidationReplacement, DerivedProfile, EvidenceLookupPage, EvidenceMatch,
    EvidenceWithdrawalItem, EvidenceWithdrawalPreview, EvidenceWithdrawalReceipt, EvidenceWithdrawalTarget, FilteredSemanticIndexCoverage, HistoryHoldReceipt, HistoryPruneReceipt, FailureKind, Json, JsonObject,
    Memory, MemoryApiError, MetadataEquals, Page, Patch, PreviousResult, PreviousVersion, ProfileAttribute, ProfileEvidence, Receipt, RetentionApplyReceipt, RetentionCandidate,
    RetentionPreview, RetentionTarget, RevisionHistoryResult, SearchExplanation, SearchMode, SearchResult, SemanticIndexCoverage, SemanticIndexReceipt, Status,
)

scaffold_state: Final[Literal["scaffold"]] = "scaffold"

__all__ = [
    "AssistantApplyReceipt", "AssistantResolveResult", "AssistantTarget", "AsyncMemoryClient", "AuditEffect", "AuditEvent", "AuditEventHeader", "ConsolidationCandidates", "ConsolidationDecision", "ConsolidationDecisionReceipt", "ConsolidationLineage", "ConsolidationPreview", "ConsolidationRecord", "ConsolidationReplacement", "DerivedProfile", "EvidenceLookupPage", "EvidenceMatch",
    "EvidenceWithdrawalItem", "EvidenceWithdrawalPreview", "EvidenceWithdrawalReceipt", "EvidenceWithdrawalTarget", "FailureKind", "FilteredSemanticIndexCoverage", "HistoryHoldReceipt", "HistoryPruneReceipt", "Json", "JsonObject", "Memory", "MemoryApiError",
    "MemoryClient", "MetadataEquals", "Page", "Patch", "PreviousResult", "PreviousVersion", "ProfileAttribute", "ProfileEvidence", "Receipt", "RetentionApplyReceipt", "RetentionCandidate", "RetentionPreview", "RetentionTarget", "RevisionHistoryResult", "SearchExplanation", "SearchMode", "SearchResult", "SemanticIndexCoverage", "SemanticIndexReceipt", "Status", "scaffold_state",
]
