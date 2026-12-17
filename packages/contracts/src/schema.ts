import { z } from "zod";

export const limits = {
  body: 65_536,
  user: 256,
  text: 32_768,
  query: 1_024,
  metadata: 16_384,
  metadataDepth: 16,
  defaultPage: 20,
  maxPage: 100,
  maxHistory: 5,
  maxAuditRange: 1_000,
  historyPruneBatch: 100,
  changeReason: 512,
  maxEvidenceRefs: 8,
  consolidationScan: 256,
  semanticCoverageScan: 4_096,
  maxProfileFields: 16,
  profileString: 256,
} as const;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

const encoder = new TextEncoder();
const storageString = (value: string) => !value.includes("\0") && value.isWellFormed();

function boundedString(max: number) {
  return z.string().min(1).max(max).refine(
    (value) => storageString(value) && value.trim().length > 0 && encoder.encode(value).length <= max,
  ).meta({ "x-maxUtf8Bytes": max });
}

function validJson(value: unknown, depth: number): value is Json {
  if (depth > limits.metadataDepth) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return storageString(value);
  if (typeof value === "number") {
    return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  }
  if (Array.isArray(value)) return value.every((entry) => validJson(entry, depth + 1));
  if (typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.entries(value).every(([key, entry]) => storageString(key) && validJson(entry, depth + 1));
}

const userId = boundedString(limits.user).refine((value) => value === value.trim() && !/[\p{Cc}]/u.test(value)).meta({ "x-maxUtf8Bytes": limits.user });
const text = boundedString(limits.text);
const sourceReference = z.string().min(1).max(128).regex(/^[A-Za-z0-9._~-]+(?![\s\S])/);
const evidenceRefs = z.array(sourceReference).max(limits.maxEvidenceRefs)
  .refine((refs) => new Set(refs).size === refs.length).meta({
    uniqueItems: true,
    description: "Ordered, case-sensitive application reference IDs supporting this revision.",
  });
const attachedEvidence = evidenceRefs.min(1);
const uuid = z.uuid();
const timestamp = z.iso.datetime({ precision: 3 });
const withinAuditSequenceLimit = (value: string) => value.length < 19 || value <= "9223372036854775807";
const auditSequence = z.string().regex(/^[1-9][0-9]{0,18}(?![\s\S])/)
  .refine(withinAuditSequenceLimit)
  .meta({ description: "Canonical positive decimal string up to 9223372036854775807." });
const auditStartSequence = z.string().regex(/^(?:0|[1-9][0-9]{0,18})(?![\s\S])/).refine(withinAuditSequenceLimit);
const auditHash = z.string().regex(/^[a-f0-9]{64}(?![\s\S])/);
const auditScope = { workspace_id: sourceReference, user_id: userId, sequence: auditSequence };
const auditAttribution = { occurred_at: timestamp, principal_id: sourceReference, previous_hash: auditHash, event_hash: auditHash };
const auditEventHeader = z.looseObject({
  ...auditScope,
  format_version: z.union([z.literal(1), z.literal(2)]),
  operation: z.enum(["evidence.withdrawn", "memory.created", "memory.patched", "memory.deleted", "memory.erased", "memory.indexed",
    "consolidation.applied", "consolidation.rejected", "retention.applied", "history.hold_set", "history.hold_released", "history.pruned"]),
  ...auditAttribution,
}).refine(({ format_version, operation }) => (format_version === 1) === (operation === "evidence.withdrawn"));
const auditIdentity = { ...auditScope, ...auditAttribution };
const auditRangeFields = z.strictObject({
  user_id: userId,
  start_sequence: auditStartSequence.meta({ description: "Exclusive canonical decimal sequence, including zero at genesis." }),
  end_sequence: auditSequence.meta({ description: "Inclusive canonical positive decimal sequence up to 9223372036854775807, no more than 1,000 events after the start." }),
});
const auditEventRangeQuery = auditRangeFields.refine(({ start_sequence, end_sequence }) => {
  const count = BigInt(end_sequence) - BigInt(start_sequence);
  return count > 0n && count <= BigInt(limits.maxAuditRange);
}, { when: ({ value }) => auditRangeFields.safeParse(value).success });
const creationCutoff = timestamp.length(24).refine((value) => !value.startsWith("0000")).meta({
  not: { pattern: "^0000" },
});
const searchCreationCutoff = creationCutoff.meta({
  description: "Inclusive creation-time lower bound in UTC, with exactly three fractional digits and a year from 0001 to 9999.",
});
const metadataString = z.string().regex(/^[^\u0000\uD800-\uDFFF]*(?![\s\S])/u);
const metadataEquals = z.strictObject({
  key: metadataString.min(1).max(128).refine((value) => encoder.encode(value).length <= 128)
    .meta({ "x-maxUtf8Bytes": 128, description: "Literal top-level metadata key." }),
  value: metadataString.max(256).refine((value) => encoder.encode(value).length <= 256)
    .meta({ "x-maxUtf8Bytes": 256, description: "Exact metadata string, including an empty string." }),
});
const cursor = z.string().min(1).max(1_024).refine(storageString);
const page = z.number().int().min(1).max(limits.maxPage).meta({ default: limits.defaultPage });
const metadata = z.custom<JsonObject>(
  (value) => value !== null && typeof value === "object" && !Array.isArray(value) && validJson(value, 0) &&
    encoder.encode(JSON.stringify(value)).length <= limits.metadata,
).meta({ type: "object", additionalProperties: true, "x-maxCanonicalUtf8Bytes": limits.metadata, "x-maxDepth": limits.metadataDepth });

export const errorCodes = [
  "validation_error", "invalid_cursor", "unauthenticated", "forbidden", "not_found", "idempotency_conflict", "revision_conflict", "consolidation_conflict", "retention_conflict",
  "evidence_withdrawal_conflict", "evidence_withdrawal_scope_too_large", "evidence_revoked", "history_hold",
  "key_taken", "review_expired", "source_review_required", "unchanged",
  "payload_too_large", "unsupported_media_type", "internal_error", "unavailable", "semantic_unavailable", "semantic_scope_too_large",
] as const;
export type ErrorCode = typeof errorCodes[number];

const evidenceMatch = z.looseObject({
  id: uuid, current_revision: uuid, live: z.boolean(), retained: z.boolean(),
}).refine(({ live, retained }) => live || retained).meta({
  description: "One memory referencing the evidence ID in its current revision, a retained revision, or both.",
});
const evidenceWithdrawalScope = {
  user_id: userId,
  evidence_ref: sourceReference.meta({ description: "One exact, case-sensitive application evidence ID." }),
};
const reviewToken = z.string().regex(/^[a-f0-9]{64}(?![\s\S])/).meta({
  description: "Opaque preview token binding the evidence ID, authorized scope and reviewed revisions.",
});
const maxRetainedImpact = 2_147_483_647;
const historyCount = z.number().int().min(0).max(maxRetainedImpact);
// Keep exported effects in the canonical form hashed by the mutation ledger and verified offline.
const auditUuid = z.string().regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?![\s\S])/);
const auditRevision = z.tuple([auditUuid, auditUuid]);
const auditPatch = z.tuple([auditUuid, auditUuid, auditUuid]);
const auditWithdrawalEffect = z.tuple([auditUuid, auditUuid, auditUuid.nullable(), historyCount, historyCount])
  .refine(([, , resulting, removed, updated]) => removed + updated <= maxRetainedImpact && (resulting !== null || updated === 0));
const auditConsolidation = z.tuple([auditPatch, z.tuple([auditUuid, auditUuid, auditUuid.nullable()])]);
const mutationAudit = { ...auditIdentity, format_version: z.literal(2), approval_digest: z.null() };
const auditEvent = z.discriminatedUnion("operation", [
  z.strictObject({
    ...auditIdentity, format_version: z.literal(1), operation: z.literal("evidence.withdrawn"), approval_digest: auditHash,
    effects: z.array(auditWithdrawalEffect).max(limits.maxPage)
      .refine((effects) => effects.every(([id], index) => index === 0 || effects[index - 1]![0] < id)),
  }),
  z.strictObject({
    ...mutationAudit, operation: z.literal("memory.created"),
    effects: z.tuple([auditRevision.refine(([id, revision]) => id === revision)]),
  }),
  z.strictObject({
    ...mutationAudit, operation: z.enum(["memory.deleted", "memory.erased", "memory.indexed"]), effects: z.tuple([auditRevision]),
  }),
  z.strictObject({
    ...mutationAudit, operation: z.literal("memory.patched"),
    effects: z.tuple([auditPatch.refine(([, before, after]) => before !== after)]),
  }),
  z.strictObject({
    ...mutationAudit, operation: z.literal("consolidation.applied"),
    effects: auditConsolidation.refine(([[keep, before, after], [remove, , resulting]]) =>
      keep !== remove && before !== after && resulting === null),
  }),
  z.strictObject({
    ...mutationAudit, operation: z.literal("consolidation.rejected"),
    effects: auditConsolidation.refine(([[keep, before, after], [remove, reviewed, resulting]]) =>
      keep !== remove && before === after && reviewed === resulting),
  }),
  z.strictObject({
    ...mutationAudit, operation: z.literal("retention.applied"),
    effects: z.array(auditRevision).min(1).max(limits.maxPage)
      .refine((effects) => effects.every(([id], index) => index === 0 || effects[index - 1]![0] < id)),
  }),
  z.strictObject({
    ...mutationAudit, operation: z.literal("history.pruned"),
    effects: z.array(auditRevision).min(1).max(limits.historyPruneBatch)
      .refine((effects) => effects.every(([id, revision], index) => {
        if (index === 0) return true;
        const [previousId, previousRevision] = effects[index - 1]!;
        return previousId < id || (previousId === id && previousRevision < revision);
      })),
  }),
  z.strictObject({
    ...mutationAudit, operation: z.enum(["history.hold_set", "history.hold_released"]), effects: z.array(z.never()).max(0),
  }),
]);
const distinctIds = (ids: string[]) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length;
const evidenceWithdrawalItem = z.looseObject({
  id: uuid,
  revision: uuid,
  action: z.enum(["delete", "keep"]),
  remaining_evidence_refs: evidenceRefs,
  retained_removed: historyCount,
  retained_updated: historyCount,
}).refine((item) => item.retained_removed + item.retained_updated <= maxRetainedImpact &&
  (item.action === "keep" || (item.remaining_evidence_refs.length === 0 && item.retained_updated === 0))).meta({
  description: "Proposed effect on a live record and its retained revisions. Review its current revision before applying.",
});

const receiptFields = { id: uuid, created_at: timestamp };
const memory = z.looseObject({
  ...receiptFields, user_id: userId, text, metadata, source_ref: sourceReference.optional(), revision: uuid.optional(), updated_at: timestamp,
  evidence_refs: attachedEvidence.optional(),
});

const previousVersion = z.looseObject({
  revision: uuid, text, metadata, updated_at: timestamp, evidence_refs: attachedEvidence.optional(),
});
const changeReason = boundedString(limits.changeReason).meta({
  description: "Caller-supplied reason for the edit that replaced this revision.",
  "x-maxUtf8Bytes": limits.changeReason,
});
const consolidationLineage = z.looseObject({ id: uuid, revision: uuid });
const historyVersion = previousVersion.extend({
  change_reason: changeReason.optional(), consolidated_from: consolidationLineage.optional(),
});
const consolidationPair = { keep_id: uuid, remove_id: uuid };
const distinctPair = ({ keep_id, remove_id }: { keep_id: string; remove_id: string }) =>
  keep_id.toLowerCase() !== remove_id.toLowerCase();
const retentionSelection = {
  user_id: userId, created_through: creationCutoff.meta({
    description: "Inclusive creation-time upper bound in UTC, with exactly three fractional digits and a year from 0001 to 9999.",
  }), source_ref: sourceReference.optional(), metadata_equals: metadataEquals.optional(),
};
const consolidationDecision = z.enum(["approve", "reject"]);
const sourceEvidence = { source_ref: sourceReference.optional(), evidence_refs: attachedEvidence.optional() };
const revisionEvidence = z.looseObject({ id: uuid, revision: uuid, ...sourceEvidence });
const profileKey = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+(?![\s\S])/);
const profileValue = z.union([
  metadataString.max(limits.profileString).refine((value) => encoder.encode(value).length <= limits.profileString)
    .meta({ "x-maxUtf8Bytes": limits.profileString }),
  z.number().refine((value) => !Number.isInteger(value) || Number.isSafeInteger(value)),
  z.boolean(),
]);
const profileAttribute = z.looseObject({
  key: profileKey,
  value: profileValue,
  evidence: revisionEvidence,
});
const consolidationReplacement = z.looseObject({ text, metadata, ...sourceEvidence });
const sourceFilter = { source_filter_applied: z.boolean() };
const searchSelectors = {
  source_ref: sourceReference.optional(),
  created_from: searchCreationCutoff.optional(),
  metadata_equals: metadataEquals.optional(),
};
const coverageCount = z.number().int().min(0).max(limits.semanticCoverageScan);
const coverageFields = {
  scanned_count: coverageCount,
  indexed_count: coverageCount.meta({ description: "Matching live records with a current projection for the configured model identity." }),
  truncated: z.boolean().meta({ description: "True when older scoped live records were outside the scan." }),
};
const coverageIsBounded = ({ scanned_count, indexed_count, truncated }: {
  scanned_count: number; indexed_count: number; truncated: boolean;
}) => indexed_count <= scanned_count && (!truncated || scanned_count === limits.semanticCoverageScan);
const searchMode = z.enum(["lexical", "semantic"]);
const searchExplanation = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("lexical"), matched_on: z.literal("live_text"), ...sourceFilter }),
  z.strictObject({ mode: z.literal("semantic"), matched_on: z.literal("live_embedding"), ...sourceFilter }),
]);

const actorId = z.string().min(1).max(128).regex(/^[A-Za-z0-9._~:-]+(?![\s\S])/);
const assistantScope = {
  user_id: userId,
  namespace: z.string().regex(/^[a-z0-9_-]{1,64}(?![\s\S])/),
  key: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/),
};
const assistantReview = { ...assistantScope, actor: actorId, expires_at: creationCutoff };
const assistantTarget = { id: uuid, revision: uuid };
const assistantGuard = z.strictObject(assistantTarget);
const sameUuid = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

export const schemas = {
  AssistantResolveInput: z.strictObject(assistantScope).meta({
    description: "Resolve a logical key within the credential’s user and namespace.",
  }),
  AssistantResolveResult: z.discriminatedUnion("state", [
    z.strictObject({ state: z.enum(["absent", "retired"]) }),
    z.strictObject({ state: z.literal("live"), ...assistantTarget }),
  ]).meta({ description: "Content-free assistant lookup result. A retired key remains allocated." }),
  AssistantApplyInput: z.discriminatedUnion("action", [
    z.strictObject({ ...assistantReview, action: z.literal("put"), expected: z.union([z.literal("absent"), assistantGuard]), text }),
    z.strictObject({ ...assistantReview, action: z.literal("delete"), expected: assistantGuard }),
  ]).meta({ description: "Reviewed preference change with a required absence or live revision guard." }),
  AssistantApplyReceipt: z.strictObject({
    outcome: z.enum(["created", "corrected", "deleted"]), ...assistantTarget, sequence: auditSequence,
  }).refine(({ outcome, id, revision }) => outcome !== "created" || sameUuid(id, revision)).meta({
    description: "Content-free receipt for the committed change. A created record starts with its ID as its revision.",
  }),
  Add: z.strictObject({
    user_id: userId, text, metadata: metadata.optional(), source_ref: sourceReference.optional(),
    evidence_refs: attachedEvidence.optional(),
  }),
  Search: z.strictObject({
    user_id: userId, query: boundedString(limits.query), limit: page.optional(), ...searchSelectors,
    explain: z.boolean().optional(),
    mode: searchMode.optional(),
  }),
  SemanticIndexInput: z.strictObject({ user_id: userId, if_revision: uuid }),
  SemanticIndexReceipt: z.looseObject({ id: uuid, revision: uuid }),
  SemanticIndexCoverage: z.looseObject(coverageFields).refine(coverageIsBounded)
    .meta({ description: "Embedding coverage of the newest scoped live records in one read." }),
  FilteredSemanticIndexCoverageInput: z.strictObject({ user_id: userId, ...searchSelectors }),
  FilteredSemanticIndexCoverage: z.looseObject({
    ...coverageFields,
    matching_count: coverageCount.meta({ description: "Scanned live records that match every supplied selector." }),
  }).refine((value) => coverageIsBounded(value) &&
    value.indexed_count <= value.matching_count && value.matching_count <= value.scanned_count,
  ).meta({ description: "Embedding coverage for a selector within the newest scoped live window in one read." }),
  Patch: z.strictObject({
    text: text.optional(), metadata: metadata.optional(), if_revision: uuid.optional(), retain_previous: z.boolean().optional(),
    retain_history: z.boolean().optional(), change_reason: changeReason.optional(), evidence_refs: evidenceRefs.optional(),
  }).refine((value) => (value.text !== undefined || value.metadata !== undefined || value.evidence_refs !== undefined) &&
    ((value.retain_previous !== true && value.retain_history !== true && value.evidence_refs === undefined) ||
      value.if_revision !== undefined) &&
    (value.retain_history !== true || value.retain_previous !== false) &&
    (value.change_reason === undefined || value.retain_history === true)).meta({
    minProperties: 1, anyOf: [{ required: ["text"] }, { required: ["metadata"] }, { required: ["evidence_refs"] }],
    allOf: [
      { if: { required: ["evidence_refs"] }, then: { required: ["if_revision"] } },
      { if: { properties: { retain_previous: { const: true } }, required: ["retain_previous"] }, then: { required: ["if_revision"] } },
      { if: { properties: { retain_history: { const: true } }, required: ["retain_history"] },
        then: { required: ["if_revision"], properties: { retain_previous: { const: true } } } },
      { if: { required: ["change_reason"] },
        then: { required: ["retain_history"], properties: { retain_history: { const: true } } } },
    ],
  }),
  ConsolidationCandidates: z.looseObject({
    groups: z.array(z.array(uuid).min(2).max(limits.consolidationScan).meta({ uniqueItems: true }))
      .max(limits.consolidationScan / 2).meta({ description: "Non-singleton groups of exact text and metadata matches. IDs ascend within a group. Groups ascend by first ID." }),
    scanned_count: z.number().int().min(0).max(limits.consolidationScan),
    truncated: z.boolean().meta({ description: "True when older scoped live records were outside the scan." }),
  }).refine(({ groups, scanned_count, truncated }) => {
    const ids = groups.flat().map((id) => id.toLowerCase());
    return ids.length <= scanned_count && new Set(ids).size === ids.length &&
      (!truncated || scanned_count === limits.consolidationScan);
  }).meta({ description: "Candidate IDs from one bounded read of live memories. Use pair preview for current revisions and eligibility." }),
  ConsolidationPreviewInput: z.strictObject({ user_id: userId, ...consolidationPair })
    .refine(distinctPair)
    .meta({ description: "Two distinct live memory IDs in the supplied user scope. The keep ID identifies the proposed survivor." }),
  ConsolidationPreview: z.looseObject({
    keep: revisionEvidence, remove: revisionEvidence, replacement: consolidationReplacement,
  }),
  ConsolidationDecisionInput: z.strictObject({
    user_id: userId, ...consolidationPair, keep_revision: uuid, remove_revision: uuid, decision: consolidationDecision,
  }).refine(distinctPair).meta({ description: "Explicit terminal decision for an ordered pair of reviewed revisions in the user scope." }),
  ConsolidationDecisionReceipt: z.looseObject({
    ...consolidationPair, keep_revision: uuid, decision: consolidationDecision,
  }).meta({ description: "Content-free outcome. The survivor revision is the new revision on approval, or the reviewed revision on rejection." }),
  EvidenceLookupInput: z.strictObject({
    user_id: userId,
    evidence_ref: sourceReference.meta({ description: "One exact, case-sensitive application evidence ID." }),
    limit: page.optional().meta({ description: "Number of live records to inspect per page, regardless of the number of matches." }),
    cursor: cursor.optional(),
  }),
  EvidenceLookupPage: z.looseObject({
    items: z.array(evidenceMatch).max(limits.maxPage),
    next_cursor: cursor.nullable().meta({ description: "Continue with the same user and evidence ID, even if items is empty. Null ends the scan." }),
  }),
  EvidenceWithdrawalPreviewInput: z.strictObject(evidenceWithdrawalScope),
  EvidenceWithdrawalPreview: z.looseObject({
    review_token: reviewToken,
    items: z.array(evidenceWithdrawalItem).max(limits.maxPage)
      .refine((items) => distinctIds(items.map(({ id }) => id))),
  }),
  EvidenceWithdrawalApplyInput: z.strictObject({
    ...evidenceWithdrawalScope,
    review_token: reviewToken,
    actor: actorId.optional().meta({
      description: "Opaque actor ID asserted by the trusted host. It does not authenticate the actor or affect scope or replay.",
    }),
    items: z.array(z.strictObject({ id: uuid, revision: uuid })).max(limits.maxPage)
      .refine((items) => distinctIds(items.map(({ id }) => id)))
      .meta({ description: "The complete reviewed set of ID and revision pairs. IDs must be distinct, ignoring case." }),
  }),
  EvidenceWithdrawalReceipt: z.looseObject({
    deleted_ids: z.array(uuid).max(limits.maxPage).meta({ uniqueItems: true }),
    kept_ids: z.array(uuid).max(limits.maxPage).meta({ uniqueItems: true }),
  }).refine(({ deleted_ids, kept_ids }) => {
    const ids = [...deleted_ids, ...kept_ids];
    return ids.length <= limits.maxPage && distinctIds(ids);
  }).meta({ description: "Content-free outcome containing exactly the reviewed IDs, partitioned by action." }),
  RetentionPreviewInput: z.strictObject({
    ...retentionSelection, limit: page.optional(),
    cursor: cursor.nullable().optional().meta({
      description: "Omit for a single batch, send null to start paging, or send the previous page's next_cursor.",
    }),
  }),
  RetentionApplyInput: z.strictObject({
    ...retentionSelection,
    items: z.array(z.strictObject({ id: uuid, revision: uuid })).min(1).max(limits.maxPage)
      .refine((items) => new Set(items.map(({ id }) => id.toLowerCase())).size === items.length)
      .meta({ description: "Explicit reviewed ID and revision pairs. IDs must be distinct, ignoring case." }),
  }),
  RetentionApplyReceipt: z.looseObject({
    deleted_ids: z.array(uuid).min(1).max(limits.maxPage)
      .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length).meta({
      uniqueItems: true, description: "Only the approved IDs, in ascending UUID order.",
    }),
  }),
  HistoryHoldInput: z.strictObject({ user_id: userId, held: z.boolean() }),
  HistoryHoldReceipt: z.looseObject({ held: z.boolean() }).meta({
    description: "The state returned by the original operation, including on replay.",
  }),
  MemoryEraseInput: z.strictObject({ user_id: userId, if_revision: uuid }),
  HistoryPruneInput: z.strictObject({ user_id: userId }),
  HistoryPruneReceipt: z.looseObject({
    pruned_count: z.number().int().min(0).max(limits.historyPruneBatch),
  }).meta({ description: "Count of predecessor rows removed by the original operation, including on replay." }),
  RetentionPreview: z.looseObject({
    items: z.array(z.looseObject({ ...receiptFields, revision: uuid })).max(limits.maxPage),
    has_more: z.boolean().meta({ description: "True when additional matching live records are outside the returned batch." }),
    next_cursor: cursor.nullable().optional().meta({
      description: "Present for paged requests. Send this token with the same scope and selector, or stop when it is null.",
    }),
  }).refine(({ items, has_more, next_cursor }) =>
    next_cursor === undefined || (has_more === (next_cursor !== null) && (!has_more || items.length > 0)),
  ),
  RefreshProfileInput: z.strictObject({
    user_id: userId,
    keys: z.array(profileKey).min(1).max(limits.maxProfileFields)
      .refine((keys) => new Set(keys).size === keys.length)
      .meta({ uniqueItems: true, description: "Case-sensitive keys inside metadata.profile, in desired response order." }),
  }),
  DerivedProfile: z.looseObject({
    attributes: z.array(profileAttribute).max(limits.maxProfileFields)
      .refine((attributes) => new Set(attributes.map(({ key }) => key)).size === attributes.length)
      .meta({ description: "At most one supported value per requested key. Missing keys are omitted." }),
  }),
  ListQuery: z.strictObject({ user_id: userId, limit: page.optional(), cursor: cursor.optional() }),
  UserQuery: z.strictObject({ user_id: userId }),
  GetMemoryQuery: z.strictObject({
    user_id: userId,
    as_of: creationCutoff.meta({
      description: "Database-effective time for a point-in-time read, in UTC with exactly three fractional digits and a year from 0001 to 9999. Requires service opt-in.",
    }).optional(),
  }),
  IdPath: z.strictObject({ id: uuid }),
  AuditSequencePath: z.strictObject({ sequence: auditSequence }),
  AuditEventHeader: auditEventHeader,
  AuditEventRangeQuery: auditEventRangeQuery,
  AuditEventRange: z.array(auditEvent).min(1).max(limits.maxAuditRange).meta({
    description: "Complete content-free audit events in ascending sequence order within the requested workspace and user scope.",
  }),
  IdempotencyKey: z.string().min(1).max(128).regex(/^[A-Za-z0-9._~-]+$/),
  RequestId: uuid,
  Status: z.looseObject({ status: z.literal("ok") }),
  Receipt: z.looseObject(receiptFields),
  Memory: memory,
  PreviousResult: z.looseObject({ current_revision: uuid, previous: previousVersion.nullable() }),
  RevisionHistoryResult: z.looseObject({ current_revision: uuid, items: z.array(historyVersion).max(limits.maxHistory) }),
  ListResult: z.looseObject({ items: z.array(memory).max(limits.maxPage), next_cursor: cursor.nullable() }),
  SearchExplanation: searchExplanation,
  SearchResult: z.looseObject({ items: z.array(memory).max(limits.maxPage), explanation: searchExplanation.optional() }),
  Error: z.looseObject({
    error: z.looseObject({
      code: z.string().min(1).max(80).meta({ "x-knownCodes": errorCodes }),
      message: z.string().min(1).max(256),
      request_id: uuid,
    }),
  }),
} as const;

export type AssistantResolveInput = z.infer<typeof schemas.AssistantResolveInput>;
export type AssistantResolveResult = z.infer<typeof schemas.AssistantResolveResult>;
export type AssistantApplyInput = z.infer<typeof schemas.AssistantApplyInput>;
export type AssistantApplyReceipt = z.infer<typeof schemas.AssistantApplyReceipt>;

/** Compare a validated receipt with the reviewed request, including the removed revision on deletion. */
export function matchesAssistantApplyReceipt(
  { action, expected }: AssistantApplyInput, { outcome, id, revision }: AssistantApplyReceipt,
): boolean {
  if (expected === "absent") return outcome === "created" && sameUuid(id, revision);
  if (!sameUuid(id, expected.id)) return false;
  if (action === "delete") return outcome === "deleted" && sameUuid(revision, expected.revision);
  return outcome === "corrected" && !sameUuid(revision, expected.revision);
}

export type AuditEventHeader = Pick<z.infer<typeof auditEventHeader>, "workspace_id" | "user_id" | "sequence" |
  "format_version" | "operation" | "occurred_at" | "principal_id" | "previous_hash" | "event_hash">;
export type AuditEvent = z.infer<typeof auditEvent>;
export type AuditEventRangeQuery = z.infer<typeof auditEventRangeQuery>;

export function isCompleteAuditEventRange(
  events: readonly Pick<AuditEventHeader, "workspace_id" | "user_id" | "sequence">[],
  { user_id, start_sequence, end_sequence }: AuditEventRangeQuery,
  workspace = events[0]?.workspace_id,
): boolean {
  const start = BigInt(start_sequence);
  return BigInt(end_sequence) - start === BigInt(events.length) &&
    events.every((event, index) => event.workspace_id === workspace && event.user_id === user_id &&
      event.sequence === String(start + BigInt(index + 1)));
}

export type RevisionEvidence = Pick<z.infer<typeof revisionEvidence>, "id" | "revision" | "source_ref" | "evidence_refs">;
export type ConsolidationRecord = RevisionEvidence;
export type SemanticIndexCoverage = Pick<z.infer<typeof schemas.SemanticIndexCoverage>, "scanned_count" | "indexed_count" | "truncated">;
export type FilteredSemanticIndexCoverage = SemanticIndexCoverage &
  Pick<z.infer<typeof schemas.FilteredSemanticIndexCoverage>, "matching_count">;
export type ConsolidationCandidates = Pick<z.infer<typeof schemas.ConsolidationCandidates>, "groups" | "scanned_count" | "truncated">;
export type ConsolidationPreview = {
  keep: ConsolidationRecord;
  remove: ConsolidationRecord;
  replacement: Pick<z.infer<typeof consolidationReplacement>, "text" | "metadata" | "source_ref" | "evidence_refs">;
};
export type ConsolidationDecisionInput = z.infer<typeof schemas.ConsolidationDecisionInput>;
export type ConsolidationDecisionReceipt = Pick<z.infer<typeof schemas.ConsolidationDecisionReceipt>, "keep_id" | "remove_id" | "keep_revision" | "decision">;
export type ConsolidationLineage = Pick<z.infer<typeof consolidationLineage>, "id" | "revision">;
export type MetadataEquals = z.infer<typeof metadataEquals>;
export type EvidenceMatch = Pick<z.infer<typeof evidenceMatch>, "id" | "current_revision" | "live" | "retained">;
export type EvidenceLookupPage = { items: EvidenceMatch[]; next_cursor: string | null };
export type EvidenceWithdrawalItem = Pick<z.infer<typeof evidenceWithdrawalItem>,
  "id" | "revision" | "action" | "remaining_evidence_refs" | "retained_removed" | "retained_updated">;
export type EvidenceWithdrawalPreviewInput = z.infer<typeof schemas.EvidenceWithdrawalPreviewInput>;
export type EvidenceWithdrawalApplyInput = z.infer<typeof schemas.EvidenceWithdrawalApplyInput>;
export type EvidenceWithdrawalPreview = { review_token: string; items: EvidenceWithdrawalItem[] };
export type EvidenceWithdrawalReceipt = { deleted_ids: string[]; kept_ids: string[] };
export type RetentionApplyInput = z.infer<typeof schemas.RetentionApplyInput>;
export type RetentionApplyReceipt = { deleted_ids: string[] };
export type MemoryEraseInput = z.infer<typeof schemas.MemoryEraseInput>;
export type HistoryPruneInput = z.infer<typeof schemas.HistoryPruneInput>;
export type HistoryPruneReceipt = Pick<z.infer<typeof schemas.HistoryPruneReceipt>, "pruned_count">;
export type HistoryHoldInput = z.infer<typeof schemas.HistoryHoldInput>;
export type HistoryHoldReceipt = Pick<z.infer<typeof schemas.HistoryHoldReceipt>, "held">;
export type RetentionPreviewInput = z.infer<typeof schemas.RetentionPreviewInput>;
export type RetentionCandidate = Receipt & { revision: string };
export type RetentionPreview = Pick<z.infer<typeof schemas.RetentionPreview>, "has_more" | "next_cursor"> & { items: RetentionCandidate[] };
export type ProfileAttribute = {
  key: string;
  value: z.infer<typeof profileValue>;
  evidence: RevisionEvidence;
};
export type DerivedProfile = { attributes: ProfileAttribute[] };
export type Add = z.infer<typeof schemas.Add>;
export type Patch = z.infer<typeof schemas.Patch>;
export type SearchExplanation = z.infer<typeof searchExplanation>;
export type Receipt = Pick<z.infer<typeof schemas.Receipt>, "id" | "created_at">;
export type Memory = Pick<z.infer<typeof schemas.Memory>, "id" | "created_at" | "updated_at" | "user_id" | "text" | "metadata" | "source_ref" | "revision" | "evidence_refs">;
export type PreviousVersion = Pick<z.infer<typeof previousVersion>, "revision" | "text" | "metadata" | "updated_at" | "evidence_refs">;
export type PreviousResult = { current_revision: string; previous: PreviousVersion | null };
export type HistoryVersion = PreviousVersion & { change_reason?: string; consolidated_from?: ConsolidationLineage };
export type RevisionHistoryResult = { current_revision: string; items: HistoryVersion[] };
