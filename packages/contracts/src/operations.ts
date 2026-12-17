import type { schemas } from "./schema.js";

type SchemaName = keyof typeof schemas;

export const memoryRoles = Object.freeze(["read", "write", "admin"] as const);
export type MemoryRole = typeof memoryRoles[number];
type Operation = {
  id: string;
  method: "get" | "post" | "patch" | "delete";
  path: string;
  success: number;
  response?: SchemaName;
  body?: SchemaName;
  query?: SchemaName;
  params?: SchemaName;
  idempotency?: true;
  errors: readonly number[];
} & ({ protected: false } | { protected: true; permission: MemoryRole | "auditor" | "assistant_writer" });

export const operations = [
  { id: "health", method: "get", path: "/health", protected: false, success: 200, response: "Status", errors: [400, 500] },
  { id: "ready", method: "get", path: "/ready", protected: false, success: 200, response: "Status", errors: [400, 500, 503] },
  { id: "resolveAssistantKey", method: "post", path: "/v1/assistant/resolve", protected: true, permission: "assistant_writer", success: 200, response: "AssistantResolveResult", body: "AssistantResolveInput", errors: [400, 401, 403, 413, 415, 500, 503] },
  { id: "applyAssistantWrite", method: "post", path: "/v1/assistant/apply", protected: true, permission: "assistant_writer", success: 200, response: "AssistantApplyReceipt", body: "AssistantApplyInput", idempotency: true, errors: [400, 401, 403, 404, 409, 413, 415, 500, 503] },
  { id: "getAuditEventRange", method: "get", path: "/v1/audit/events", protected: true, permission: "auditor", success: 200, response: "AuditEventRange", query: "AuditEventRangeQuery", errors: [400, 401, 403, 404, 500, 503] },
  { id: "getAuditEventHeader", method: "get", path: "/v1/audit/events/{sequence}", protected: true, permission: "auditor", success: 200, response: "AuditEventHeader", params: "AuditSequencePath", query: "UserQuery", errors: [400, 401, 403, 404, 500, 503] },
  { id: "addMemory", method: "post", path: "/v1/memories", protected: true, permission: "write", success: 201, response: "Receipt", body: "Add", idempotency: true, errors: [400, 401, 403, 409, 413, 415, 500, 503] },
  { id: "listMemories", method: "get", path: "/v1/memories", protected: true, permission: "read", success: 200, response: "ListResult", query: "ListQuery", errors: [400, 401, 403, 500, 503] },
  { id: "searchMemories", method: "post", path: "/v1/memories/search", protected: true, permission: "read", success: 200, response: "SearchResult", body: "Search", errors: [400, 401, 403, 409, 413, 415, 500, 503] },
  { id: "indexMemory", method: "post", path: "/v1/memories/{id}/semantic-index", protected: true, permission: "write", success: 200, response: "SemanticIndexReceipt", body: "SemanticIndexInput", params: "IdPath", errors: [400, 401, 403, 404, 409, 413, 415, 500, 503] },
  { id: "semanticIndexCoverage", method: "get", path: "/v1/memories/semantic-index/coverage", protected: true, permission: "read", success: 200, response: "SemanticIndexCoverage", query: "UserQuery", errors: [400, 401, 403, 500, 503] },
  { id: "filteredSemanticIndexCoverage", method: "post", path: "/v1/memories/semantic-index/coverage", protected: true, permission: "read", success: 200, response: "FilteredSemanticIndexCoverage", body: "FilteredSemanticIndexCoverageInput", errors: [400, 401, 403, 413, 415, 500, 503] },
  { id: "discoverConsolidationCandidates", method: "get", path: "/v1/memories/consolidation/candidates", protected: true, permission: "read", success: 200, response: "ConsolidationCandidates", query: "UserQuery", errors: [400, 401, 403, 500, 503] },
  { id: "previewConsolidation", method: "post", path: "/v1/memories/consolidation/preview", protected: true, permission: "read", success: 200, response: "ConsolidationPreview", body: "ConsolidationPreviewInput", errors: [400, 401, 403, 404, 409, 413, 415, 500, 503] },
  { id: "decideConsolidation", method: "post", path: "/v1/memories/consolidation/decision", protected: true, permission: "admin", success: 200, response: "ConsolidationDecisionReceipt", body: "ConsolidationDecisionInput", errors: [400, 401, 403, 404, 409, 413, 415, 500, 503] },
  { id: "applyRetention", method: "post", path: "/v1/memories/retention/apply", protected: true, permission: "admin", success: 200, response: "RetentionApplyReceipt", body: "RetentionApplyInput", errors: [400, 401, 403, 404, 409, 413, 415, 500, 503] },
  { id: "pruneHistory", method: "post", path: "/v1/memories/history/prune", protected: true, permission: "admin", success: 200, response: "HistoryPruneReceipt", body: "HistoryPruneInput", idempotency: true, errors: [400, 401, 403, 409, 413, 415, 500, 503] },
  { id: "setHistoryHold", method: "post", path: "/v1/memories/history/hold", protected: true, permission: "admin", success: 200, response: "HistoryHoldReceipt", body: "HistoryHoldInput", idempotency: true, errors: [400, 401, 403, 409, 413, 415, 500, 503] },
  { id: "previewRetention", method: "post", path: "/v1/memories/retention/preview", protected: true, permission: "read", success: 200, response: "RetentionPreview", body: "RetentionPreviewInput", errors: [400, 401, 403, 413, 415, 500, 503] },
  { id: "lookupEvidence", method: "post", path: "/v1/memories/evidence/lookup", protected: true, permission: "read", success: 200, response: "EvidenceLookupPage", body: "EvidenceLookupInput", errors: [400, 401, 403, 413, 415, 500, 503] },
  { id: "previewEvidenceWithdrawal", method: "post", path: "/v1/memories/evidence/withdrawal/preview", protected: true, permission: "read", success: 200, response: "EvidenceWithdrawalPreview", body: "EvidenceWithdrawalPreviewInput", errors: [400, 401, 403, 409, 413, 415, 500, 503] },
  { id: "applyEvidenceWithdrawal", method: "post", path: "/v1/memories/evidence/withdrawal/apply", protected: true, permission: "admin", success: 200, response: "EvidenceWithdrawalReceipt", body: "EvidenceWithdrawalApplyInput", errors: [400, 401, 403, 409, 413, 415, 500, 503] },
  { id: "refreshProfile", method: "post", path: "/v1/memories/profile/refresh", protected: true, permission: "read", success: 200, response: "DerivedProfile", body: "RefreshProfileInput", errors: [400, 401, 403, 413, 415, 500, 503] },
  { id: "getMemory", method: "get", path: "/v1/memories/{id}", protected: true, permission: "read", success: 200, response: "Memory", params: "IdPath", query: "GetMemoryQuery", errors: [400, 401, 403, 404, 500, 503] },
  { id: "getPreviousMemory", method: "get", path: "/v1/memories/{id}/previous", protected: true, permission: "read", success: 200, response: "PreviousResult", params: "IdPath", query: "UserQuery", errors: [400, 401, 403, 404, 500, 503] },
  { id: "getMemoryHistory", method: "get", path: "/v1/memories/{id}/history", protected: true, permission: "read", success: 200, response: "RevisionHistoryResult", params: "IdPath", query: "UserQuery", errors: [400, 401, 403, 404, 500, 503] },
  { id: "patchMemory", method: "patch", path: "/v1/memories/{id}", protected: true, permission: "write", success: 200, response: "Memory", body: "Patch", params: "IdPath", query: "UserQuery", errors: [400, 401, 403, 404, 409, 413, 415, 500, 503] },
  { id: "eraseMemory", method: "post", path: "/v1/memories/{id}/erase", protected: true, permission: "admin", success: 204, body: "MemoryEraseInput", params: "IdPath", idempotency: true, errors: [400, 401, 403, 404, 409, 413, 415, 500, 503] },
  { id: "deleteMemory", method: "delete", path: "/v1/memories/{id}", protected: true, permission: "write", success: 204, params: "IdPath", query: "UserQuery", errors: [400, 401, 403, 404, 409, 500, 503] },
] as const satisfies readonly Operation[];
