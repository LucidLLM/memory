export const contractState = "scaffold";
export type ScaffoldState = typeof contractState;

export { memoryRoles, operations } from "./operations.js";
export type { MemoryRole } from "./operations.js";
export { errorCodes, limits, schemas } from "./schema.js";
export { isCompleteAuditEventRange, matchesAssistantApplyReceipt } from "./schema.js";
export type { AssistantApplyInput, AssistantApplyReceipt, AssistantResolveInput, AssistantResolveResult } from "./schema.js";
export type { AuditEvent, AuditEventHeader, AuditEventRangeQuery } from "./schema.js";
export type { Add, ConsolidationCandidates, ConsolidationDecisionInput, ConsolidationDecisionReceipt, ConsolidationLineage, ConsolidationPreview, ConsolidationRecord, DerivedProfile, ErrorCode, EvidenceLookupPage, EvidenceMatch, EvidenceWithdrawalApplyInput, EvidenceWithdrawalItem, EvidenceWithdrawalPreview, EvidenceWithdrawalPreviewInput, EvidenceWithdrawalReceipt, FilteredSemanticIndexCoverage, HistoryHoldInput, HistoryHoldReceipt, HistoryPruneInput, HistoryPruneReceipt, HistoryVersion, Json, JsonObject, Memory, MemoryEraseInput, MetadataEquals, Patch, PreviousResult, PreviousVersion, ProfileAttribute, Receipt, RetentionApplyInput, RetentionApplyReceipt, RetentionCandidate, RetentionPreview, RetentionPreviewInput, RevisionEvidence, RevisionHistoryResult, SearchExplanation, SemanticIndexCoverage } from "./schema.js";
