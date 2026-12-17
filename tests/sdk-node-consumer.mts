import {
  createMemoryClient, MemoryApiError, type AddOptions, type AssistantApplyInput, type AssistantApplyReceipt, type MemoryAssistantClient, type AssistantResolveInput, type AssistantResolveResult, type AuditEvent, type AuditEventHeader, type HistoryHoldInput, type HistoryHoldReceipt, type HistoryPruneInput, type MemoryEraseInput, type HistoryPruneReceipt, type ConsolidationCandidates, type ConsolidationDecisionReceipt, type ConsolidationPreview, type DerivedProfile, type RetentionApplyReceipt, type RetentionPreview, type JsonObject, type Memory, type MetadataEquals, type Page, type RevisionHistoryResult, type FilteredSemanticIndexCoverage, type SemanticIndexCoverage,
} from "@lucidllm/memory";

const client = createMemoryClient({ baseUrl: "http://127.0.0.1:8787", apiKey: "synthetic" });
export function resolvePreference(input: AssistantResolveInput): Promise<AssistantResolveResult> {
  return client.resolveAssistantKey(input);
}

export const resolutionOnly: "applyAssistantWrite" extends keyof MemoryAssistantClient ? never : true = true;

export function applyPreference(input: AssistantApplyInput): Promise<AssistantApplyReceipt> {
  return client.applyAssistantWrite(input);
}

export function eraseReviewedMemory(input: MemoryEraseInput): Promise<void> {
  return client.eraseMemory(input);
}

export function removeExpiredHistory(input: HistoryPruneInput): Promise<HistoryPruneReceipt> {
  return client.pruneHistory(input);
}

export function configureHistoryHold(input: HistoryHoldInput): Promise<HistoryHoldReceipt> {
  return client.setHistoryHold(input);
}
export function inspectAuditRange(userId: string, startSequence: string, endSequence: string): Promise<AuditEvent[]> {
  return client.getAuditEventRange({ userId, startSequence, endSequence });
}
export function inspectAuditHeader(userId: string, sequence: string): Promise<AuditEventHeader> {
  return client.getAuditEventHeader({ userId, sequence });
}

export async function consume(userId: string, metadata: JsonObject, options: AddOptions): Promise<Page> {
  const receipt = await client.add({ userId, text: "synthetic", metadata }, options);
  const result: Memory = await client.get({ userId, id: receipt.id });
  if (!result.userId) throw new MemoryApiError("validation");
  if (result.revision) {
    await client.update({ userId, id: result.id, patch: { metadata, ifRevision: result.revision, retainHistory: true, changeReason: "Reviewed a synthetic record" } });
  }
  const previous = await client.previous({ userId, id: receipt.id });
  if (previous.previous?.text === "") throw new MemoryApiError("response");
  const history: RevisionHistoryResult = await client.history({ userId, id: receipt.id });
  if (history.items.some(({ text }) => text === "")) throw new MemoryApiError("response");
  const metadataEquals: MetadataEquals = { key: "Notebook.Tag", value: "" };
  const resultWithExplanation = await client.search({
    userId, query: "synthetic", sourceRef: "Notebook.Page-12", metadataEquals, explain: true,
  });
  const mode: "lexical" | undefined = resultWithExplanation.explanation?.mode;
  if (mode === undefined) throw new MemoryApiError("response");
  return client.list({ userId });
}

export function discoverDuplicates(userId: string): Promise<ConsolidationCandidates> {
  return client.discoverConsolidationCandidates({ userId });
}

export function previewDuplicates(userId: string, keepId: string, removeId: string): Promise<ConsolidationPreview> {
  return client.previewConsolidation({ userId, keepId, removeId });
}

export function decideDuplicates(userId: string, keepId: string, removeId: string, keepRevision: string, removeRevision: string): Promise<ConsolidationDecisionReceipt> {
  return client.decideConsolidation({ userId, keepId, removeId, keepRevision, removeRevision, decision: "approve" });
}

export function inspectSemanticCoverage(userId: string): Promise<SemanticIndexCoverage> {
  return client.semanticIndexCoverage({ userId });
}

export function inspectFilteredCoverage(userId: string): Promise<FilteredSemanticIndexCoverage> {
  return client.filteredSemanticIndexCoverage({ userId, metadataEquals: { key: "Fixture.Cohort", value: "" } });
}

export async function semanticMode(userId: string, id: string, revision: string): Promise<"semantic" | undefined> {
  await client.indexMemory({ userId, id, ifRevision: revision });
  const result = await client.search({ userId, query: "synthetic paraphrase", mode: "semantic", explain: true });
  return result.explanation?.mode;
}

export function refreshPreferences(userId: string, keys: readonly string[]): Promise<DerivedProfile> {
  return client.refreshProfile({ userId, keys });
}

export function previewOldMemories(userId: string, createdThrough: string): Promise<RetentionPreview> {
  return client.previewRetention({ userId, createdThrough });
}

export function removeReviewedMemories(userId: string, createdThrough: string, items: { id: string; revision: string }[]): Promise<RetentionApplyReceipt> {
  return client.applyRetention({ userId, createdThrough, items });
}
