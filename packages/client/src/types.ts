import type { AssistantApplyReceipt, AssistantResolveResult, AuditEvent as WireAuditEvent, AuditEventHeader as WireAuditEventHeader, JsonObject, MetadataEquals } from "@lucidllm/memory-contracts";

export type { AssistantApplyReceipt, AssistantResolveResult, Json, JsonObject, MetadataEquals } from "@lucidllm/memory-contracts";

export type RequestOptions = { timeoutMs?: number; signal?: AbortSignal };
export type AddOptions = RequestOptions & { idempotencyKey?: string };
export type Status = { status: "ok" };
export type Receipt = { id: string; createdAt: string };
export type Memory = Receipt & {
  userId: string; text: string; metadata: JsonObject; updatedAt: string;
  sourceRef?: string; revision?: string; evidenceRefs?: string[];
};
export type Page = { items: Memory[]; nextCursor: string | null };
export type SearchMode = "lexical" | "semantic";
export type SearchExplanation<Mode extends SearchMode = "lexical"> = {
  mode: Mode;
  matchedOn: Mode extends "semantic" ? "live_embedding" : "live_text";
  sourceFilterApplied: boolean;
};
export type SemanticIndexReceipt = { id: string; revision: string };
export type SemanticIndexCoverage = { scannedCount: number; indexedCount: number; truncated: boolean };
export type FilteredSemanticIndexCoverage = SemanticIndexCoverage & { matchingCount: number };
export type SearchResult<Mode extends SearchMode = "lexical"> = { items: Memory[]; explanation?: SearchExplanation<Mode> };
export type UserScope = { userId: string };
export type AuditEventHeader = {
  workspaceId: string; userId: string; sequence: string; formatVersion: WireAuditEventHeader["format_version"];
  operation: WireAuditEventHeader["operation"]; occurredAt: string; principalId: string;
  previousHash: string; eventHash: string;
};
export type AuditEvent = AuditEventHeader & { approvalDigest: string | null; effects: WireAuditEvent["effects"] };
export type AuditEventRangeInput = UserScope & { startSequence: string; endSequence: string };
export type MemoryId = UserScope & { id: string };
export type GetMemoryInput = MemoryId & { asOf?: string };
export type AddInput = UserScope & { text: string; metadata?: JsonObject; sourceRef?: string; evidenceRefs?: string[] };
export type ListInput = UserScope & { limit?: number; cursor?: string };
export type SearchInput<Mode extends SearchMode = "lexical"> = UserScope & {
  query: string;
  limit?: number;
  sourceRef?: string;
  createdFrom?: string;
  metadataEquals?: MetadataEquals;
  explain?: boolean;
  mode?: Mode;
};
export type FilteredSemanticIndexCoverageInput = Pick<SearchInput, "userId" | "sourceRef" | "createdFrom" | "metadataEquals">;
export type SemanticSearchInput = SearchInput<"semantic"> & { mode: "semantic" };
export type RetentionPreviewInput = UserScope & {
  createdThrough: string; limit?: number; cursor?: string | null; sourceRef?: string; metadataEquals?: MetadataEquals;
};
export type RetentionApplyInput = Omit<RetentionPreviewInput, "limit" | "cursor"> & {
  items: { id: string; revision: string }[];
};
export type EvidenceLookupInput = UserScope & { evidenceRef: string; limit?: number; cursor?: string };
export type EvidenceMatch = { id: string; currentRevision: string; live: boolean; retained: boolean };
export type EvidenceLookupPage = { items: EvidenceMatch[]; nextCursor: string | null };
export type EvidenceWithdrawalPreviewInput = UserScope & { evidenceRef: string };
export type EvidenceWithdrawalApplyInput = EvidenceWithdrawalPreviewInput & {
  reviewToken: string;
  items: readonly { id: string; revision: string }[];
  actor?: string;
};
export type EvidenceWithdrawalItem = {
  id: string; revision: string; action: "delete" | "keep"; remainingEvidenceRefs: string[];
  retainedRemoved: number; retainedUpdated: number;
};
export type EvidenceWithdrawalPreview = { reviewToken: string; items: EvidenceWithdrawalItem[] };
export type EvidenceWithdrawalReceipt = { deletedIds: string[]; keptIds: string[] };
export type RefreshProfileInput = UserScope & { keys: readonly string[] };
export type ProfileAttribute = {
  key: string;
  value: string | number | boolean;
  evidence: RevisionEvidence;
};
export type DerivedProfile = { attributes: ProfileAttribute[] };
export type RetentionApplyReceipt = { deletedIds: string[] };
export type RetentionCandidate = Receipt & { revision: string };
export type RetentionPreview = { items: RetentionCandidate[]; hasMore: boolean; nextCursor?: string | null };
export type ConsolidationCandidates = { groups: string[][]; scannedCount: number; truncated: boolean };
export type ConsolidationPreviewInput = UserScope & { keepId: string; removeId: string };
type SourceEvidence = { sourceRef?: string; evidenceRefs?: string[] };
export type RevisionEvidence = { id: string; revision: string } & SourceEvidence;
export type ConsolidationRecord = RevisionEvidence;
export type ConsolidationPreview = {
  keep: ConsolidationRecord;
  remove: ConsolidationRecord;
  replacement: { text: string; metadata: JsonObject } & SourceEvidence;
};
export type ConsolidationDecision = "approve" | "reject";
export type ConsolidationDecisionInput = ConsolidationPreviewInput & {
  keepRevision: string; removeRevision: string; decision: ConsolidationDecision;
};
export type ConsolidationDecisionReceipt = {
  keepId: string; removeId: string; keepRevision: string; decision: ConsolidationDecision;
};
export type ConsolidationLineage = { id: string; revision: string };
export type Patch = {
  text?: string; metadata?: JsonObject; ifRevision?: string;
  retainPrevious?: boolean; retainHistory?: boolean; changeReason?: string; evidenceRefs?: string[];
};
export type PreviousVersion = { revision: string; text: string; metadata: JsonObject; updatedAt: string; evidenceRefs?: string[] };
export type PreviousResult = { currentRevision: string; previous: PreviousVersion | null };
export type RevisionHistoryResult = { currentRevision: string; items: (PreviousVersion & { changeReason?: string; consolidatedFrom?: ConsolidationLineage })[] };

export interface MemoryClient<Mode extends SearchMode = "lexical"> {
  health(options?: RequestOptions): Promise<Status>;
  ready(options?: RequestOptions): Promise<Status>;
  add(input: AddInput, options?: AddOptions): Promise<Receipt>;
  list(input: ListInput, options?: RequestOptions): Promise<Page>;
  search(input: SearchInput<Mode>, options?: RequestOptions): Promise<SearchResult<Mode>>;
  semanticIndexCoverage?(input: UserScope, options?: RequestOptions): Promise<SemanticIndexCoverage>;
  filteredSemanticIndexCoverage?(input: FilteredSemanticIndexCoverageInput, options?: RequestOptions): Promise<FilteredSemanticIndexCoverage>;
  indexMemory?(input: MemoryId & { ifRevision: string }, options?: RequestOptions): Promise<SemanticIndexReceipt>;
  applyRetention?(input: RetentionApplyInput, options?: RequestOptions): Promise<RetentionApplyReceipt>;
  lookupEvidence?(input: EvidenceLookupInput, options?: RequestOptions): Promise<EvidenceLookupPage>;
  previewEvidenceWithdrawal?(input: EvidenceWithdrawalPreviewInput, options?: RequestOptions): Promise<EvidenceWithdrawalPreview>;
  applyEvidenceWithdrawal?(input: EvidenceWithdrawalApplyInput, options?: RequestOptions): Promise<EvidenceWithdrawalReceipt>;
  refreshProfile?(input: RefreshProfileInput, options?: RequestOptions): Promise<DerivedProfile>;
  previewRetention?(input: RetentionPreviewInput, options?: RequestOptions): Promise<RetentionPreview>;
  discoverConsolidationCandidates?(input: UserScope, options?: RequestOptions): Promise<ConsolidationCandidates>;
  previewConsolidation?(input: ConsolidationPreviewInput, options?: RequestOptions): Promise<ConsolidationPreview>;
  decideConsolidation?(input: ConsolidationDecisionInput, options?: RequestOptions): Promise<ConsolidationDecisionReceipt>;
  get(input: GetMemoryInput, options?: RequestOptions): Promise<Memory>;
  previous?(input: MemoryId, options?: RequestOptions): Promise<PreviousResult>;
  history?(input: MemoryId, options?: RequestOptions): Promise<RevisionHistoryResult>;
  update(input: MemoryId & { patch: Patch }, options?: RequestOptions): Promise<Memory>;
  delete(input: MemoryId, options?: RequestOptions): Promise<void>;
}

export type MemoryHistoryClient = MemoryClient & Required<Pick<MemoryClient, "previous">>;
export type MemoryRevisionClient = MemoryHistoryClient & Required<Pick<MemoryClient, "history">>;

export type MemoryConsolidationClient = MemoryRevisionClient & Required<Pick<MemoryClient, "previewConsolidation">>;

export type MemoryConsolidationDecisionClient = MemoryConsolidationClient & Required<Pick<MemoryClient, "decideConsolidation">>;

export type MemorySemanticClient = Omit<MemoryConsolidationDecisionClient, "search"> &
  Required<Pick<MemoryClient, "indexMemory">> & {
    search(input: SearchInput, options?: RequestOptions): Promise<SearchResult>;
    search(input: SemanticSearchInput, options?: RequestOptions): Promise<SearchResult<"semantic">>;
    search(input: SearchInput<SearchMode>, options?: RequestOptions): Promise<SearchResult<SearchMode>>;
  };

export type MemoryRetentionClient = MemorySemanticClient & Required<Pick<MemoryClient, "previewRetention" | "applyRetention">>;

export type MemoryProfileClient = MemoryRetentionClient & Required<Pick<MemoryClient, "refreshProfile">>;

export type MemoryDiscoveryClient = MemoryProfileClient & Required<Pick<MemoryClient, "discoverConsolidationCandidates">>;

export type MemorySemanticCoverageClient = MemoryDiscoveryClient & Required<Pick<MemoryClient, "semanticIndexCoverage">>;

export type MemoryEvidenceClient = MemorySemanticCoverageClient & Required<Pick<MemoryClient, "lookupEvidence">>;

export type MemoryFilteredSemanticCoverageClient = MemoryEvidenceClient &
  Required<Pick<MemoryClient, "filteredSemanticIndexCoverage">>;

export type MemoryEvidenceWithdrawalClient = MemoryFilteredSemanticCoverageClient &
  Required<Pick<MemoryClient, "previewEvidenceWithdrawal" | "applyEvidenceWithdrawal">>;

export type MemoryAuditClient = MemoryEvidenceWithdrawalClient & {
  getAuditEventHeader(input: UserScope & { sequence: string }, options?: RequestOptions): Promise<AuditEventHeader>;
};

export type HistoryHoldInput = UserScope & { held: boolean; idempotencyKey: string };
export type HistoryHoldReceipt = { held: boolean };
export type MemoryHistoryHoldClient = MemoryAuditClient & {
  setHistoryHold(input: HistoryHoldInput, options?: RequestOptions): Promise<HistoryHoldReceipt>;
};

export type HistoryPruneInput = UserScope & { idempotencyKey: string };
export type HistoryPruneReceipt = { prunedCount: number };
export type MemoryHistoryPruneClient = MemoryHistoryHoldClient & {
  pruneHistory(input: HistoryPruneInput, options?: RequestOptions): Promise<HistoryPruneReceipt>;
};
export type MemoryEraseInput = UserScope & { id: string; ifRevision: string; idempotencyKey: string };
export type MemoryEraseClient = MemoryHistoryPruneClient & {
  eraseMemory(input: MemoryEraseInput, options?: RequestOptions): Promise<void>;
};

export type MemoryAuditRangeClient = MemoryEraseClient & {
  getAuditEventRange(input: AuditEventRangeInput, options?: RequestOptions): Promise<AuditEvent[]>;
};

export type AssistantResolveInput = UserScope & { namespace: string; key: string };
export type MemoryAssistantClient = MemoryAuditRangeClient & {
  resolveAssistantKey(input: AssistantResolveInput, options?: RequestOptions): Promise<AssistantResolveResult>;
};

type AssistantTarget = { id: string; revision: string };
export type AssistantApplyInput = AssistantResolveInput & {
  actor: string; expiresAt: string; idempotencyKey: string;
} & (
  | { action: "put"; expected: "absent" | AssistantTarget; text: string }
  | { action: "delete"; expected: AssistantTarget; text?: never }
);
export type MemoryAssistantWriteClient = MemoryAssistantClient & {
  applyAssistantWrite(input: AssistantApplyInput, options?: RequestOptions): Promise<AssistantApplyReceipt>;
};

export type FailureKind = "http" | "network" | "timeout" | "cancelled" | "response" | "validation" | "redirect";
const messages: Record<FailureKind, string> = {
  http: "The Memory request was rejected.",
  network: "The Memory service could not be reached.",
  timeout: "The Memory request deadline expired.",
  cancelled: "The Memory request was cancelled.",
  response: "The Memory service returned an invalid response.",
  validation: "Check the Memory request settings and fields.",
  redirect: "The Memory request encountered a redirect.",
};

type FailureDetails = { status?: number; code?: string; requestId?: string; retryable?: boolean };
export class MemoryApiError extends Error {
  readonly kind: FailureKind;
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly requestId: string | undefined;
  readonly retryable: boolean;

  constructor(kind: FailureKind, details: FailureDetails = {}) {
    super(messages[kind]);
    this.kind = kind;
    this.name = "MemoryApiError";
    this.status = details.status;
    this.code = details.code;
    this.requestId = details.requestId;
    this.retryable = details.retryable ?? false;
  }
}
