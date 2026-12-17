import {
  isCompleteAuditEventRange, matchesAssistantApplyReceipt, schemas, type AuditEventHeader as WireAuditEventHeader, type RevisionEvidence as WireRevisionEvidence, type Memory as WireMemory, type PreviousVersion as WireVersion,
} from "@lucidllm/memory-contracts";
import { requester } from "./transport.js";
import { MemoryApiError, type AuditEventHeader, type Memory, type MemoryAssistantWriteClient, type MemoryEvidenceWithdrawalClient, type PreviousVersion, type RevisionEvidence,
  type RequestOptions, type SearchInput, type SearchMode, type SearchResult, type SemanticSearchInput } from "./types.js";

function fields(input: object, allowed: readonly string[]): void {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !allowed.includes(key))) throw new MemoryApiError("validation");
}

function validate<T>(schema: { safeParse: (data: unknown) => { success: true; data: T } | { success: false } }, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new MemoryApiError("validation");
  return result.data;
}

function memory(item: WireMemory): Memory {
  return {
    id: item.id, userId: item.user_id, text: item.text, metadata: item.metadata,
    createdAt: item.created_at, updatedAt: item.updated_at,
    ...(item.source_ref === undefined ? {} : { sourceRef: item.source_ref }),
    ...(item.revision === undefined ? {} : { revision: item.revision }),
    ...(item.evidence_refs === undefined ? {} : { evidenceRefs: item.evidence_refs }),
  };
}

function version(item: WireVersion): PreviousVersion {
  return {
    revision: item.revision, text: item.text, metadata: item.metadata, updatedAt: item.updated_at,
    ...(item.evidence_refs === undefined ? {} : { evidenceRefs: item.evidence_refs }),
  };
}

function sourceEvidence({ source_ref, evidence_refs }: Pick<WireRevisionEvidence, "source_ref" | "evidence_refs">) {
  return {
    ...(source_ref === undefined ? {} : { sourceRef: source_ref }),
    ...(evidence_refs === undefined ? {} : { evidenceRefs: evidence_refs }),
  };
}

function revisionEvidence(item: WireRevisionEvidence): RevisionEvidence {
  return { id: item.id, revision: item.revision, ...sourceEvidence(item) };
}

function status(body: unknown) {
  return { status: schemas.Status.parse(body).status };
}

function createIdempotencyKey(): string {
  try {
    return globalThis.crypto.randomUUID();
  } catch {
    throw new MemoryApiError("validation");
  }
}

function auditEventHeader(item: WireAuditEventHeader): AuditEventHeader {
  return { workspaceId: item.workspace_id, userId: item.user_id, sequence: item.sequence,
    formatVersion: item.format_version, operation: item.operation, occurredAt: item.occurred_at,
    principalId: item.principal_id, previousHash: item.previous_hash, eventHash: item.event_hash };
}

export function serverMethods(send: ReturnType<typeof requester>): Pick<MemoryAssistantWriteClient, "resolveAssistantKey" | "applyAssistantWrite" | "getAuditEventRange" | "getAuditEventHeader" | "setHistoryHold" | "pruneHistory" | "eraseMemory"> {
  return {
    async resolveAssistantKey(input, options) {
      fields(input, ["userId", "namespace", "key"]);
      const body = validate(schemas.AssistantResolveInput, {
        user_id: input.userId, namespace: input.namespace, key: input.key,
      });
      return send("resolveAssistantKey", { body, decode: (value) => schemas.AssistantResolveResult.parse(value) }, options);
    },
    async applyAssistantWrite(input, options) {
      fields(input, ["userId", "namespace", "key", "actor", "expiresAt", "action", "expected", "text", "idempotencyKey"]);
      const { userId, expiresAt, idempotencyKey, ...review } = input;
      const body = validate(schemas.AssistantApplyInput, { ...review, user_id: userId, expires_at: expiresAt });
      const key = validate(schemas.IdempotencyKey, idempotencyKey);
      return send("applyAssistantWrite", { key, body, decode(value) {
        const receipt = schemas.AssistantApplyReceipt.parse(value);
        if (!matchesAssistantApplyReceipt(body, receipt)) throw new MemoryApiError("response");
        return receipt;
      } }, options);
    },
    async getAuditEventRange(input, options) {
      fields(input, ["userId", "startSequence", "endSequence"]);
      const query = validate(schemas.AuditEventRangeQuery, {
        user_id: input.userId, start_sequence: input.startSequence, end_sequence: input.endSequence,
      });
      return send("getAuditEventRange", { query, decode(value) {
        const events = schemas.AuditEventRange.parse(value);
        if (!isCompleteAuditEventRange(events, query)) throw new MemoryApiError("response");
        return events.map((event) => ({
          ...auditEventHeader(event), approvalDigest: event.approval_digest, effects: event.effects,
        }));
      } }, options);
    },
    async getAuditEventHeader(input, options) {
      fields(input, ["userId", "sequence"]);
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      const { sequence } = validate(schemas.AuditSequencePath, { sequence: input.sequence });
      return send("getAuditEventHeader", { query, sequence, decode(value) {
        const item = schemas.AuditEventHeader.parse(value);
        if (item.user_id !== query.user_id || item.sequence !== sequence) throw new MemoryApiError("response");
        return auditEventHeader(item);
      } }, options);
    },
    async eraseMemory(input, options) {
      fields(input, ["userId", "id", "ifRevision", "idempotencyKey"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const body = validate(schemas.MemoryEraseInput, { user_id: input.userId, if_revision: input.ifRevision });
      const key = validate(schemas.IdempotencyKey, input.idempotencyKey);
      return send("eraseMemory", { id, key, body, decode: () => undefined }, options);
    },
    async pruneHistory(input, options) {
      fields(input, ["userId", "idempotencyKey"]);
      const body = validate(schemas.HistoryPruneInput, { user_id: input.userId });
      const key = validate(schemas.IdempotencyKey, input.idempotencyKey);
      return send("pruneHistory", { key, body, decode(value) {
        const { pruned_count } = schemas.HistoryPruneReceipt.parse(value);
        return { prunedCount: pruned_count };
      } }, options);
    },
    async setHistoryHold(input, options) {
      fields(input, ["userId", "held", "idempotencyKey"]);
      const body = validate(schemas.HistoryHoldInput, { user_id: input.userId, held: input.held });
      const key = validate(schemas.IdempotencyKey, input.idempotencyKey);
      return send("setHistoryHold", { key, body, decode(value) {
        const { held } = schemas.HistoryHoldReceipt.parse(value);
        if (held !== body.held) throw new MemoryApiError("response");
        return { held };
      } }, options);
    },
  };
}

export function memoryMethods(send: ReturnType<typeof requester>): MemoryEvidenceWithdrawalClient {
  function search(input: SearchInput, options?: RequestOptions): Promise<SearchResult>;
  function search(input: SemanticSearchInput, options?: RequestOptions): Promise<SearchResult<"semantic">>;
  function search(input: SearchInput<SearchMode>, options?: RequestOptions): Promise<SearchResult<SearchMode>>;
  async function search(input: SearchInput<SearchMode>, options?: RequestOptions): Promise<SearchResult<SearchMode>> {
    fields(input, ["userId", "query", "limit", "sourceRef", "createdFrom", "metadataEquals", "explain", "mode"]);
    const { explain, ...search } = validate(schemas.Search, {
      user_id: input.userId, query: input.query, limit: input.limit, source_ref: input.sourceRef,
      created_from: input.createdFrom, metadata_equals: input.metadataEquals, explain: input.explain, mode: input.mode,
    });
    const body = explain === true ? { ...search, explain } : search;
    return send("searchMemories", { body, decode(value) {
      const { items, explanation } = schemas.SearchResult.parse(value);
      const records = items.map(memory);
      if (explain !== true) {
        if (explanation) throw new MemoryApiError("response");
        return { items: records };
      }
      if (explanation?.mode !== (search.mode ?? "lexical") ||
          explanation.source_filter_applied !== (search.source_ref !== undefined)) throw new MemoryApiError("response");
      return { items: records, explanation: {
        mode: explanation.mode, matchedOn: explanation.matched_on, sourceFilterApplied: explanation.source_filter_applied,
      } };
    } }, options);
  }

  return {
    health: (options) => send("health", { decode: status }, options),
    ready: (options) => send("ready", { decode: status }, options),
    async add(input, options) {
      fields(input, ["userId", "text", "metadata", "sourceRef", "evidenceRefs"]);
      const body = validate(schemas.Add, {
        user_id: input.userId, text: input.text, metadata: input.metadata, source_ref: input.sourceRef,
        evidence_refs: input.evidenceRefs,
      });
      const supplied = options?.idempotencyKey;
      const key = supplied === undefined ? createIdempotencyKey() : validate(schemas.IdempotencyKey, supplied);
      return send("addMemory", { key, body, decode(value) {
        const receipt = schemas.Receipt.parse(value);
        return { id: receipt.id, createdAt: receipt.created_at };
      } }, options);
    },
    async list(input, options) {
      fields(input, ["userId", "limit", "cursor"]);
      const query = validate(schemas.ListQuery, { user_id: input.userId, limit: input.limit, cursor: input.cursor });
      return send("listMemories", { query, decode(value) {
        const result = schemas.ListResult.parse(value);
        return { items: result.items.map(memory), nextCursor: result.next_cursor };
      } }, options);
    },
    search,
    async semanticIndexCoverage(input, options) {
      fields(input, ["userId"]);
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      return send("semanticIndexCoverage", { query, decode(value) {
        const { scanned_count, indexed_count, truncated } = schemas.SemanticIndexCoverage.parse(value);
        return { scannedCount: scanned_count, indexedCount: indexed_count, truncated };
      } }, options);
    },

    async filteredSemanticIndexCoverage(input, options) {
      fields(input, ["userId", "sourceRef", "createdFrom", "metadataEquals"]);
      const body = validate(schemas.FilteredSemanticIndexCoverageInput, {
        user_id: input.userId, source_ref: input.sourceRef,
        created_from: input.createdFrom, metadata_equals: input.metadataEquals,
      });
      return send("filteredSemanticIndexCoverage", { body, decode(value) {
        const { scanned_count, matching_count, indexed_count, truncated } = schemas.FilteredSemanticIndexCoverage.parse(value);
        return { scannedCount: scanned_count, matchingCount: matching_count, indexedCount: indexed_count, truncated };
      } }, options);
    },
    async indexMemory(input, options) {
      fields(input, ["id", "userId", "ifRevision"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const body = validate(schemas.SemanticIndexInput, { user_id: input.userId, if_revision: input.ifRevision });
      return send("indexMemory", { id, body, decode(value) {
        const result = schemas.SemanticIndexReceipt.parse(value);
        if (result.id.toLowerCase() !== id.toLowerCase() ||
            result.revision.toLowerCase() !== body.if_revision.toLowerCase()) throw new MemoryApiError("response");
        return { id: result.id, revision: result.revision };
      } }, options);
    },
    async applyRetention(input, options) {
      fields(input, ["userId", "createdThrough", "sourceRef", "metadataEquals", "items"]);
      const body = validate(schemas.RetentionApplyInput, {
        user_id: input.userId, created_through: input.createdThrough,
        source_ref: input.sourceRef, metadata_equals: input.metadataEquals, items: input.items,
      });
      const expected = body.items.map(({ id }) => id.toLowerCase()).sort();
      return send("applyRetention", { body, decode(value) {
        const { deleted_ids } = schemas.RetentionApplyReceipt.parse(value);
        if (deleted_ids.length !== expected.length || deleted_ids.some((id, index) => id.toLowerCase() !== expected[index])) {
          throw new MemoryApiError("response");
        }
        return { deletedIds: deleted_ids };
      } }, options);
    },
    async lookupEvidence(input, options) {
      fields(input, ["userId", "evidenceRef", "limit", "cursor"]);
      const body = validate(schemas.EvidenceLookupInput, {
        user_id: input.userId, evidence_ref: input.evidenceRef, limit: input.limit, cursor: input.cursor,
      });
      return send("lookupEvidence", { body, decode(value) {
        const { items, next_cursor } = schemas.EvidenceLookupPage.parse(value);
        return {
          items: items.map(({ id, current_revision, live, retained }) => ({ id, currentRevision: current_revision, live, retained })),
          nextCursor: next_cursor,
        };
      } }, options);
    },
    async previewEvidenceWithdrawal(input, options) {
      fields(input, ["userId", "evidenceRef"]);
      const body = validate(schemas.EvidenceWithdrawalPreviewInput, {
        user_id: input.userId, evidence_ref: input.evidenceRef,
      });
      return send("previewEvidenceWithdrawal", { body, decode(value) {
        const { items, review_token } = schemas.EvidenceWithdrawalPreview.parse(value);
        return { reviewToken: review_token, items: items.map((item) => {
          if (item.remaining_evidence_refs.includes(body.evidence_ref)) throw new MemoryApiError("response");
          return {
            id: item.id, revision: item.revision, action: item.action, remainingEvidenceRefs: item.remaining_evidence_refs,
            retainedRemoved: item.retained_removed, retainedUpdated: item.retained_updated,
          };
        }) };
      } }, options);
    },
    async applyEvidenceWithdrawal(input, options) {
      fields(input, ["userId", "evidenceRef", "reviewToken", "items", "actor"]);
      const body = validate(schemas.EvidenceWithdrawalApplyInput, {
        user_id: input.userId, evidence_ref: input.evidenceRef, items: input.items, review_token: input.reviewToken,
        actor: input.actor,
      });
      const reviewed = new Set(body.items.map(({ id }) => id.toLowerCase()));
      return send("applyEvidenceWithdrawal", { body, decode(value) {
        const { deleted_ids, kept_ids } = schemas.EvidenceWithdrawalReceipt.parse(value);
        const returned = [...deleted_ids, ...kept_ids];
        if (returned.length !== reviewed.size || returned.some((id) => !reviewed.has(id.toLowerCase()))) {
          throw new MemoryApiError("response");
        }
        return { deletedIds: deleted_ids, keptIds: kept_ids };
      } }, options);
    },
    async refreshProfile(input, options) {
      fields(input, ["userId", "keys"]);
      const body = validate(schemas.RefreshProfileInput, { user_id: input.userId, keys: input.keys });
      return send("refreshProfile", { body, decode(value) {
        const { attributes } = schemas.DerivedProfile.parse(value);
        let last = -1;
        return { attributes: attributes.map(({ key, value, evidence }) => {
          const position = body.keys.indexOf(key);
          if (position <= last) throw new MemoryApiError("response");
          last = position;
          return { key, value, evidence: revisionEvidence(evidence) };
        }) };
      } }, options);
    },
    async previewRetention(input, options) {
      fields(input, ["userId", "createdThrough", "limit", "cursor", "sourceRef", "metadataEquals"]);
      const body = validate(schemas.RetentionPreviewInput, {
        user_id: input.userId, created_through: input.createdThrough, limit: input.limit, cursor: input.cursor,
        source_ref: input.sourceRef, metadata_equals: input.metadataEquals,
      });
      return send("previewRetention", { body, decode(value) {
        const { items, has_more, next_cursor } = schemas.RetentionPreview.parse(value);
        if (body.cursor !== undefined && next_cursor === undefined) throw new MemoryApiError("response");
        return { items: items.map(({ id, revision, created_at }) => ({ id, revision, createdAt: created_at })),
          hasMore: has_more, ...(next_cursor === undefined ? {} : { nextCursor: next_cursor }) };
      } }, options);
    },
    async discoverConsolidationCandidates(input, options) {
      fields(input, ["userId"]);
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      return send("discoverConsolidationCandidates", { query, decode(value) {
        const { groups, scanned_count, truncated } = schemas.ConsolidationCandidates.parse(value);
        return { groups, scannedCount: scanned_count, truncated };
      } }, options);
    },
    async previewConsolidation(input, options) {
      fields(input, ["userId", "keepId", "removeId"]);
      const body = validate(schemas.ConsolidationPreviewInput, {
        user_id: input.userId, keep_id: input.keepId, remove_id: input.removeId,
      });
      return send("previewConsolidation", { body, decode(value) {
        const { keep, remove, replacement } = schemas.ConsolidationPreview.parse(value);
        if (keep.id.toLowerCase() !== body.keep_id.toLowerCase() || remove.id.toLowerCase() !== body.remove_id.toLowerCase()) {
          throw new MemoryApiError("response");
        }
        return {
          keep: revisionEvidence(keep), remove: revisionEvidence(remove),
          replacement: { text: replacement.text, metadata: replacement.metadata, ...sourceEvidence(replacement) },
        };
      } }, options);
    },
    async decideConsolidation(input, options) {
      fields(input, ["userId", "keepId", "removeId", "keepRevision", "removeRevision", "decision"]);
      const body = validate(schemas.ConsolidationDecisionInput, {
        user_id: input.userId, keep_id: input.keepId, remove_id: input.removeId,
        keep_revision: input.keepRevision, remove_revision: input.removeRevision, decision: input.decision,
      });
      return send("decideConsolidation", { body, decode(value) {
        const result = schemas.ConsolidationDecisionReceipt.parse(value);
        const unchanged = result.keep_revision.toLowerCase() === body.keep_revision.toLowerCase();
        if (result.decision !== body.decision || unchanged !== (body.decision === "reject") ||
            result.keep_id.toLowerCase() !== body.keep_id.toLowerCase() ||
            result.remove_id.toLowerCase() !== body.remove_id.toLowerCase()) {
          throw new MemoryApiError("response");
        }
        return { keepId: result.keep_id, removeId: result.remove_id, keepRevision: result.keep_revision, decision: result.decision };
      } }, options);
    },
    async get(input, options) {
      fields(input, ["userId", "id", "asOf"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const query = validate(schemas.GetMemoryQuery, { user_id: input.userId, as_of: input.asOf });
      return send("getMemory", { id, query, decode: (value) => memory(schemas.Memory.parse(value)) }, options);
    },
    async previous(input, options) {
      fields(input, ["userId", "id"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      return send("getPreviousMemory", { id, query, decode(value) {
        const { current_revision, previous } = schemas.PreviousResult.parse(value);
        return { currentRevision: current_revision, previous: previous === null ? null : version(previous) };
      } }, options);
    },
    async history(input, options) {
      fields(input, ["userId", "id"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      return send("getMemoryHistory", { id, query, decode(value) {
        const { current_revision, items } = schemas.RevisionHistoryResult.parse(value);
        return { currentRevision: current_revision, items: items.map((item) => ({
          ...version(item), ...(item.change_reason === undefined ? {} : { changeReason: item.change_reason }),
          ...(item.consolidated_from === undefined ? {} : { consolidatedFrom: {
            id: item.consolidated_from.id, revision: item.consolidated_from.revision,
          } }),
        })) };
      } }, options);
    },
    async update(input, options) {
      fields(input, ["userId", "id", "patch"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      fields(input.patch, ["text", "metadata", "ifRevision", "retainPrevious", "retainHistory", "changeReason", "evidenceRefs"]);
      const { text, metadata, ifRevision, retainPrevious, retainHistory, changeReason, evidenceRefs } = input.patch;
      const body = validate(schemas.Patch, {
        ...(text === undefined ? {} : { text }),
        ...(metadata === undefined ? {} : { metadata }),
        ...(ifRevision === undefined ? {} : { if_revision: ifRevision }),
        ...(retainPrevious === undefined ? {} : { retain_previous: retainPrevious }),
        ...(retainHistory === undefined ? {} : { retain_history: retainHistory }),
        ...(changeReason === undefined ? {} : { change_reason: changeReason }),
        ...(evidenceRefs === undefined ? {} : { evidence_refs: evidenceRefs }),
      });
      return send("patchMemory", { id, query, body, decode: (value) => memory(schemas.Memory.parse(value)) }, options);
    },
    async delete(input, options) {
      fields(input, ["userId", "id"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      return send("deleteMemory", { id, query, decode: () => undefined }, options);
    },
  };
}
