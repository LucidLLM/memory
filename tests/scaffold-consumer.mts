import { contractState, matchesAssistantApplyReceipt, schemas, type Add, type AssistantApplyInput,
  type AssistantApplyReceipt, type AssistantResolveInput, type AssistantResolveResult, type ScaffoldState } from "@lucidllm/memory-contracts";
import { addFingerprint, coreState } from "@lucidllm/memory-core";
import { createCredentialRegistry, createMemoryApp, createReadinessMonitor, serverState, type CredentialRegistry,
  type MemoryAppCredentialOptions, type MemoryAppOptions, type ReadinessGate } from "@lucidllm/memory-server";
import { clientState, createMemoryClient, type EvidenceLookupPage, type EvidenceWithdrawalPreview,
  type EvidenceWithdrawalReceipt } from "@lucidllm/memory";
import { browserClientState, createHostMemoryClient, type ConsolidationCandidates, type ConsolidationDecisionReceipt, type ConsolidationPreview, type DerivedProfile, type RetentionApplyReceipt, type RetentionPreview, type FilteredSemanticIndexCoverage, type SemanticIndexCoverage, type SemanticIndexReceipt, type HostMemoryClient } from "@lucidllm/memory/browser";
import { reactState, MemoryProvider, useMemoryClient, useMemorySearch } from "@lucidllm/memory-react";

export const states: ScaffoldState[] = [
  contractState,
  coreState,
  serverState,
  clientState,
  browserClientState,
  reactState,
];

export function checkAssistantReview(scope: AssistantResolveInput, result: AssistantResolveResult,
  receipt: AssistantApplyReceipt): boolean {
  if (result.state !== "live") return false;
  const input: AssistantApplyInput = {
    ...scope, actor: "reviewer", expires_at: "2026-12-16T12:05:00.000Z", action: "delete",
    expected: { id: result.id, revision: result.revision },
  };
  return matchesAssistantApplyReceipt(input, receipt);
}

export const typedAdd: Add = schemas.Add.parse({ user_id: "fixture", text: "synthetic" });
export const typedFingerprint: string = addFingerprint(typedAdd);
export const buildApp: (options: MemoryAppOptions) => ReturnType<typeof createMemoryApp> = createMemoryApp;
export function buildReloadableApp(options: Omit<MemoryAppCredentialOptions, "credentialRegistry">, configuration: unknown) {
  const credentialRegistry: CredentialRegistry = createCredentialRegistry(configuration, options.cursorSecret);
  return { app: createMemoryApp({ ...options, credentialRegistry }), credentialRegistry };
}
export function buildReadiness(pool: MemoryAppOptions["pool"]): ReadinessGate & {
  start(): Promise<void>;
  stop(): Promise<void>;
} {
  return createReadinessMonitor(pool);
}

const browser = createHostMemoryClient({ basePath: "/api/memory" });
export const browserConsumer: HostMemoryClient = browser;
export const browserAssistantApplyAbsent: "applyAssistantWrite" extends keyof typeof browser ? never : true = true;
export const browserAssistantResolveAbsent: "resolveAssistantKey" extends keyof typeof browser ? never : true = true;
export const browserAuditRangeAbsent: "getAuditEventRange" extends keyof typeof browser ? never : true = true;

export function lookupReferences(userId: string, evidenceRef: string): [Promise<EvidenceLookupPage>, Promise<EvidenceLookupPage>] {
  const node = createMemoryClient({ baseUrl: "http://127.0.0.1:8787", apiKey: "fixture-credential" });
  return [node.lookupEvidence({ userId, evidenceRef }), browser.lookupEvidence({ userId, evidenceRef })];
}

export function reviewWithdrawal(userId: string, evidenceRef: string): Promise<EvidenceWithdrawalPreview> {
  const node = createMemoryClient({ baseUrl: "http://127.0.0.1:8787", apiKey: "fixture-credential" });
  return node.previewEvidenceWithdrawal({ userId, evidenceRef });
}

export function approveWithdrawal(userId: string, evidenceRef: string, review: EvidenceWithdrawalPreview): Promise<EvidenceWithdrawalReceipt> {
  const items = review.items.map(({ id, revision }) => ({ id, revision }));
  return browser.applyEvidenceWithdrawal({ userId, evidenceRef, reviewToken: review.reviewToken, items });
}

export function browserDiscover(userId: string): Promise<ConsolidationCandidates> {
  return browser.discoverConsolidationCandidates({ userId });
}

export function browserPreview(userId: string, keepId: string, removeId: string): Promise<ConsolidationPreview> {
  return browser.previewConsolidation({ userId, keepId, removeId });
}
export { MemoryProvider, useMemoryClient, useMemorySearch };

export function decideDuplicates(userId: string, keepId: string, removeId: string, keepRevision: string, removeRevision: string): Promise<ConsolidationDecisionReceipt> {
  return browser.decideConsolidation({ userId, keepId, removeId, keepRevision, removeRevision, decision: "reject" });
}

export function inspectSemanticCoverage(userId: string): Promise<SemanticIndexCoverage> {
  return browser.semanticIndexCoverage({ userId });
}

export function inspectFilteredCoverage(userId: string): Promise<FilteredSemanticIndexCoverage> {
  return browser.filteredSemanticIndexCoverage({ userId, metadataEquals: { key: "Fixture.Cohort", value: "" } });
}

export function indexCurrentRecord(userId: string, id: string, ifRevision: string): Promise<SemanticIndexReceipt> {
  return createHostMemoryClient({ basePath: "/memory" }).indexMemory({ userId, id, ifRevision });
}

export function refreshPreferences(userId: string, keys: readonly string[]): Promise<DerivedProfile> {
  return browser.refreshProfile({ userId, keys });
}

export function previewOldMemories(userId: string, createdThrough: string): Promise<RetentionPreview> {
  return browser.previewRetention({ userId, createdThrough });
}

export function removeReviewedMemories(userId: string, createdThrough: string, items: { id: string; revision: string }[]): Promise<RetentionApplyReceipt> {
  return browser.applyRetention({ userId, createdThrough, items });
}
