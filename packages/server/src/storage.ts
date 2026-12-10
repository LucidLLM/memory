import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { limits, type Add, type ConsolidationCandidates, type ConsolidationDecisionInput, type ConsolidationDecisionReceipt, type ConsolidationLineage, type ConsolidationPreview, type DerivedProfile, type EvidenceMatch, type EvidenceWithdrawalApplyInput, type EvidenceWithdrawalItem, type EvidenceWithdrawalPreview, type EvidenceWithdrawalReceipt, type HistoryVersion, type JsonObject, type Memory, type MetadataEquals, type Patch, type PreviousResult,
  type PreviousVersion, type ProfileAttribute, type Receipt, type RetentionApplyInput, type RetentionApplyReceipt, type RetentionPreviewInput, type RetentionPreview, type RevisionHistoryResult, type FilteredSemanticIndexCoverage, type SemanticIndexCoverage } from "@lucidllm/memory-contracts";
import { addFingerprint, canonicalJson, embeddingSimilarity, planConsolidation } from "@lucidllm/memory-core";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./database.js";
import { appendConsolidationAudit, appendCreateAudit, appendDeleteAudit, appendIndexAudit, appendPatchAudit,
  appendRetentionAudit, appendWithdrawalAudit, type WithdrawalEffect } from "./withdrawal-audit.js";

export type Scope = { workspace: string; user: string };
export type Position = { id: string; created_at: string };

type MemoryRow = {
  id: string;
  user_id: string;
  text: string;
  metadata: JsonObject;
  source_ref: string | null;
  evidence_refs: string[] | null;
  revision: string;
  created_at: Date;
  updated_at: Date;
};
type PreviousRow = { current_revision: string; evidence_refs: string[] | null } & (
  | { revision: null; text: null; metadata: null; updated_at: null }
  | { revision: string; text: string; metadata: JsonObject; updated_at: Date }
);
type HistoryRow = PreviousRow & {
  older_versions: HistoryVersion[] | null;
  previous_change_reason: string | null;
  consolidated_from: ConsolidationLineage | null;
};
type WithdrawalRow = HistoryRow & { id: string; live_evidence_refs: string[] | null };
type WithdrawalPlan = { item: EvidenceWithdrawalItem; history: HistoryVersion[] };
type WithdrawalFailure = "evidence_withdrawal_conflict" | "evidence_withdrawal_scope_too_large";
type ExactFilters = { source_ref?: string | undefined; metadata_equals?: MetadataEquals | undefined };
type SearchFilters = ExactFilters & { created_from?: string | undefined };
type IndexedMemoryRow = MemoryRow & { embedding: number[] };
type ReceiptRow = { memory_id: string; created_at: Date; fingerprint: string };

type Approval = { revision: string; sourceRef?: string; consolidatedFrom: ConsolidationLineage };
type DecisionConflict = "revision_conflict" | "consolidation_conflict";

const scopedPair = "workspace_id = $1 AND user_id = $2 AND id IN ($3, $4)";
const decisionKey = "workspace_id = $1 AND user_id = $2 AND keep_id = $3 AND remove_id = $4 AND reviewed_keep_revision = $5 AND reviewed_remove_revision = $6";
const projection = "id, user_id, text, metadata, source_ref, evidence_refs, coalesce(edit_revision, id) AS revision, created_at, updated_at";
const scopedId = "workspace_id = $1 AND user_id = $2 AND id = $3";
const scopedIds = "workspace_id = $1 AND user_id = $2 AND id = ANY($3::uuid[])";
const scopedLive = "workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL";
const exactFilters = `
  AND ($5::text IS NULL OR source_ref COLLATE "C" = $5::text)
  AND ($6::text IS NULL OR (
    jsonb_typeof(metadata -> $6::text) = 'string' AND (metadata ->> $6::text) COLLATE "C" = $7::text
  ))`;
const searchFilters = `AND ($8::timestamptz IS NULL OR created_at >= $8::timestamptz) ${exactFilters}`;
const maxSemanticCandidates = 256;
const indexedForModel = "embedding_identity = $3 AND embedding_revision = coalesce(edit_revision, id)";
const liveEvidenceMatch = `coalesce($3::text COLLATE "C" = ANY(evidence_refs), false)`;
const retainedEvidenceMatch = `(coalesce($3::text COLLATE "C" = ANY(previous_evidence_refs), false) OR EXISTS (
  SELECT 1 FROM jsonb_array_elements(older_versions) AS snapshot
  WHERE (snapshot -> 'evidence_refs') ? $3::text
))`;

function filterValues({ source_ref, metadata_equals }: ExactFilters) {
  return [source_ref ?? null, metadata_equals?.key ?? null, metadata_equals?.value ?? null];
}

const previousProjection = `coalesce(edit_revision, id) AS current_revision, previous_revision AS revision,
  previous_text AS text, previous_metadata AS metadata, previous_updated_at AS updated_at, previous_evidence_refs AS evidence_refs`;
const historyProjection = `${previousProjection}, older_versions, previous_change_reason,
  CASE WHEN previous_consolidated_id IS NOT NULL THEN
    jsonb_build_object('id', previous_consolidated_id, 'revision', previous_consolidated_revision)
  END AS consolidated_from`;

function memory(
  { source_ref, evidence_refs, created_at, updated_at, ...row }: MemoryRow,
): Memory & Pick<MemoryRow, "revision"> {
  return { ...row, created_at: created_at.toISOString(), updated_at: updated_at.toISOString(),
    ...(source_ref === null ? {} : { source_ref }), ...(evidence_refs === null ? {} : { evidence_refs }) };
}

function receipt(row: ReceiptRow): Receipt {
  return { id: row.memory_id, created_at: row.created_at.toISOString() };
}

function snapshot(row: PreviousRow): PreviousVersion | null {
  return row.revision === null ? null : { revision: row.revision, text: row.text, metadata: row.metadata, updated_at: row.updated_at.toISOString(),
    ...(row.evidence_refs === null ? {} : { evidence_refs: row.evidence_refs }) };
}

function retainedVersions(row: HistoryRow): HistoryVersion[] {
  const previous = snapshot(row);
  if (!previous) return [];
  return [{
    ...previous,
    ...(row.previous_change_reason === null ? {} : { change_reason: row.previous_change_reason }),
    ...(row.consolidated_from === null ? {} : { consolidated_from: row.consolidated_from }),
  }, ...(row.older_versions ?? [])];
}

function withdrawalPlan(row: WithdrawalRow, evidenceRef: string): WithdrawalPlan {
  const liveEvidence = row.live_evidence_refs ?? [];
  const remainingEvidence = liveEvidence.filter((ref) => ref !== evidenceRef);
  const versions = retainedVersions(row);
  if (liveEvidence.includes(evidenceRef) && remainingEvidence.length === 0) {
    return {
      item: { id: row.id, revision: row.current_revision, action: "delete", remaining_evidence_refs: [],
        retained_removed: versions.length, retained_updated: 0 },
      history: [],
    };
  }

  const history: HistoryVersion[] = [];
  let updated = 0;
  for (const version of versions) {
    if (!version.evidence_refs?.includes(evidenceRef)) {
      history.push(version);
      continue;
    }
    const refs = version.evidence_refs.filter((ref) => ref !== evidenceRef);
    if (refs.length) {
      history.push({ ...version, evidence_refs: refs });
      updated++;
    }
  }
  return {
    item: { id: row.id, revision: row.current_revision, action: "keep", remaining_evidence_refs: remainingEvidence,
      retained_removed: versions.length - history.length, retained_updated: updated },
    history,
  };
}

function withdrawalHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function reviewedPairs(items: ReadonlyArray<{ id: string; revision: string }>) {
  return items.map(({ id, revision }) => [id.toLowerCase(), revision.toLowerCase()] as const)
    .sort(([left], [right]) => left.localeCompare(right));
}

async function lockEvidenceScope(client: PoolClient, scope: Scope, exclusive: boolean) {
  // Only evidence-introducing writes need a shared lock. Apply locks the scope
  // exclusively before locking records so the exact reviewed set cannot grow.
  const operation = exclusive ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
  await client.query(`SELECT pg_catalog.${operation}(pg_catalog.hashtextextended($1, 0))`,
    [JSON.stringify(["memory-evidence-withdrawal", scope.workspace, scope.user])]);
}

async function attachesWithdrawnEvidence(client: PoolClient, scope: Scope, refs: string[] | undefined) {
  if (!refs?.length) return false;
  await lockEvidenceScope(client, scope, false);
  const matches = await client.query(`SELECT 1 FROM lucid_memory.evidence_withdrawals
    WHERE workspace_id = $1 AND user_id = $2 AND evidence_hash = ANY($3::text[]) LIMIT 1`,
  [scope.workspace, scope.user, refs.map(withdrawalHash)]);
  return matches.rowCount === 1;
}

export class MemoryStore {
  constructor(private readonly pool: Pool, private readonly cursorSecret: string) {}

  async add(scope: Scope, principalId: string, key: string, input: Add): Promise<Receipt | "evidence_revoked" | undefined> {
    const fingerprint = addFingerprint(input);
    const id = randomUUID();
    return transaction(this.pool, async (client) => {
      const revoked = await attachesWithdrawnEvidence(client, scope, input.evidence_refs);
      const { rows: [inserted] } = revoked ? { rows: [] } : await client.query<ReceiptRow>(`
        INSERT INTO lucid_memory.add_receipts (workspace_id, user_id, idempotency_key, fingerprint, memory_id, created_at)
        VALUES ($1, $2, $3, $4, $5, transaction_timestamp())
        ON CONFLICT (workspace_id, user_id, idempotency_key) DO NOTHING
        RETURNING memory_id, created_at, fingerprint
      `, [scope.workspace, scope.user, key, fingerprint, id]);
      if (inserted) {
        const { rowCount } = await client.query(`
          INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, source_ref, created_at, updated_at, evidence_refs)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
        `, [scope.workspace, scope.user, id, input.text, canonicalJson(input.metadata ?? {}),
          input.source_ref ?? null, inserted.created_at, input.evidence_refs ?? null]);
        if (rowCount !== 1) throw new Error("The memory could not be stored.");
        const created = receipt(inserted);
        await appendCreateAudit(client, scope, principalId, created);
        return created;
      }

      // READ COMMITTED gives this new statement a snapshot containing the winning receipt.
      const { rows: previous } = await client.query<ReceiptRow>(`
        SELECT memory_id, created_at, fingerprint FROM lucid_memory.add_receipts
        WHERE workspace_id = $1 AND user_id = $2 AND idempotency_key = $3
      `, [scope.workspace, scope.user, key]);
      const existing = previous[0];
      if (!existing && revoked) return "evidence_revoked";
      if (!existing) throw new Error("The conflicting receipt was unavailable.");
      return existing.fingerprint === fingerprint ? receipt(existing) : undefined;
    });
  }

  async get(scope: Scope, id: string): Promise<Memory | undefined> {
    const { rows } = await this.pool.query<MemoryRow>(`
      SELECT ${projection} FROM lucid_memory.memories WHERE ${scopedId} AND deleted_at IS NULL
    `, [scope.workspace, scope.user, id]);
    return rows[0] && memory(rows[0]);
  }

  async discoverConsolidationCandidates(scope: Scope): Promise<ConsolidationCandidates> {
    const { rows: [result] } = await this.pool.query<ConsolidationCandidates>(`
      WITH live_window AS MATERIALIZED (
        SELECT id, created_at, text, metadata FROM lucid_memory.memories
        WHERE ${scopedLive}
        ORDER BY created_at DESC, id DESC LIMIT ($3::integer + 1)
      ), sample AS (
        SELECT id, text, metadata FROM live_window
        ORDER BY created_at DESC, id DESC LIMIT $3
      ), candidate_groups AS (
        SELECT array_agg(id ORDER BY id) AS ids
        FROM sample GROUP BY text COLLATE "C", metadata HAVING count(*) > 1
      )
      SELECT least(count(*)::integer, $3) AS scanned_count, count(*) > $3 AS truncated,
        coalesce((SELECT jsonb_agg(ids ORDER BY ids[1]) FROM candidate_groups), '[]'::jsonb) AS groups
      FROM live_window
    `, [scope.workspace, scope.user, limits.consolidationScan]);
    return result!;
  }

  async previewConsolidation(scope: Scope, keepId: string, removeId: string): Promise<ConsolidationPreview | "conflict" | undefined> {
    const proposal = await this.reviewConsolidation(this.pool, scope, keepId, removeId);
    return proposal && (proposal.preview ?? "conflict");
  }

  private async reviewConsolidation(connection: Pool | PoolClient, scope: Scope, keepId: string, removeId: string) {
    const { rows } = await connection.query<Pick<MemoryRow, "id" | "revision" | "text" | "metadata" | "source_ref" | "evidence_refs">>(`
      SELECT id, coalesce(edit_revision, id) AS revision, text, metadata, source_ref, evidence_refs
      FROM lucid_memory.memories
      WHERE ${scopedPair} AND deleted_at IS NULL
    `, [scope.workspace, scope.user, keepId, removeId]);
    const keep = rows.find(({ id }) => id === keepId.toLowerCase());
    const remove = rows.find(({ id }) => id === removeId.toLowerCase());
    if (!keep || !remove) return undefined;
    return { keep, remove, preview: planConsolidation(keep, remove) };
  }

  async decideConsolidation(scope: Scope, principalId: string, input: ConsolidationDecisionInput):
      Promise<ConsolidationDecisionReceipt | DecisionConflict | undefined> {
    const keepId = input.keep_id.toLowerCase();
    const removeId = input.remove_id.toLowerCase();
    const keepRevision = input.keep_revision.toLowerCase();
    const removeRevision = input.remove_revision.toLowerCase();
    const pair = [scope.workspace, scope.user, keepId, removeId];
    const key = [...pair, keepRevision, removeRevision];
    return transaction(this.pool, async (client) => {
      if (input.decision === "approve") await lockEvidenceScope(client, scope, false);
      // Tombstones keep the lock order and replay stable even after either memory is deleted.
      const locked = await client.query(`
        SELECT id FROM lucid_memory.memories WHERE ${scopedPair} ORDER BY id FOR NO KEY UPDATE
      `, pair);
      if (locked.rowCount !== 2) return undefined;

      const { rows: [existing] } = await client.query<ConsolidationDecisionReceipt>(`
        SELECT keep_id, remove_id, decision, keep_revision FROM lucid_memory.consolidation_decisions WHERE ${decisionKey}
      `, key);
      if (existing) return existing.decision === input.decision ? existing : "consolidation_conflict";

      const proposal = await this.reviewConsolidation(client, scope, keepId, removeId);
      if (proposal === undefined) return undefined;
      // Check reviewed revisions even if the changed records are no longer eligible.
      if (proposal.keep.revision !== keepRevision || proposal.remove.revision !== removeRevision) return "revision_conflict";
      const replacement = proposal.preview?.replacement;
      if (!replacement) return "consolidation_conflict";

      const revision = input.decision === "approve" ? randomUUID() : keepRevision;
      if (input.decision === "approve") {
        const survivor = await this.applyPatch(client, scope, keepId, {
          retain_history: true, ...(replacement.evidence_refs === undefined ? {} : { evidence_refs: replacement.evidence_refs }),
        }, {
          revision, ...(replacement.source_ref === undefined ? {} : { sourceRef: replacement.source_ref }),
          consolidatedFrom: { id: removeId, revision: removeRevision },
        });
        if (!survivor || (await this.deleteMemories(client, scope, [removeId])).length !== 1) {
          throw new Error("The locked consolidation records could not be updated.");
        }
      }
      const { rows: [stored] } = await client.query<ConsolidationDecisionReceipt & { occurred_at: Date }>(`
        INSERT INTO lucid_memory.consolidation_decisions
          (workspace_id, user_id, keep_id, remove_id, reviewed_keep_revision, reviewed_remove_revision, decision, keep_revision)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING keep_id, remove_id, decision, keep_revision, pg_catalog.clock_timestamp() AS occurred_at
      `, [...key, input.decision, revision]);
      if (!stored) throw new Error("The consolidation decision could not be stored.");
      const { occurred_at, ...receipt } = stored;
      await appendConsolidationAudit(client, scope, principalId, receipt, [keepRevision, removeRevision], occurred_at);
      return receipt;
    });
  }

  async previous(scope: Scope, id: string): Promise<PreviousResult | undefined> {
    const { rows: [row] } = await this.pool.query<PreviousRow>(`
      SELECT ${previousProjection}
      FROM lucid_memory.memories WHERE ${scopedId} AND deleted_at IS NULL
    `, [scope.workspace, scope.user, id]);
    return row && { current_revision: row.current_revision, previous: snapshot(row) };
  }

  async history(scope: Scope, id: string): Promise<RevisionHistoryResult | undefined> {
    const { rows: [row] } = await this.pool.query<HistoryRow>(`
      SELECT ${historyProjection}
      FROM lucid_memory.memories WHERE ${scopedId} AND deleted_at IS NULL
    `, [scope.workspace, scope.user, id]);
    return row && { current_revision: row.current_revision, items: retainedVersions(row) };
  }

  async list(scope: Scope, limit: number, after?: Position): Promise<Memory[]> {
    const { rows } = await this.pool.query<MemoryRow>(`
      SELECT ${projection} FROM lucid_memory.memories
      WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL
        AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
      ORDER BY created_at DESC, id DESC LIMIT $5
    `, [scope.workspace, scope.user, after?.created_at ?? null, after?.id ?? null, limit + 1]);
    return rows.map(memory);
  }

  async refreshProfile(scope: Scope, keys: string[]): Promise<DerivedProfile> {
    type Row = Pick<ProfileAttribute, "key" | "value"> &
      Pick<MemoryRow, "id" | "revision" | "source_ref" | "evidence_refs">;
    // Reuse the scoped scan across fields and let a single field read it directly.
    const candidatePlan = keys.length === 1 ? "NOT MATERIALIZED" : "MATERIALIZED";
    const { rows } = await this.pool.query<Row>(
      `WITH candidates AS ${candidatePlan} (
        SELECT id, edit_revision, updated_at, source_ref, evidence_refs, metadata -> 'profile' AS profile
        FROM lucid_memory.memories
        WHERE ${scopedLive} AND (metadata -> 'profile') ?| $3::text[]
      )
      SELECT requested.key, winner.value, winner.id, winner.revision, winner.source_ref, winner.evidence_refs
      FROM unnest($3::text[]) WITH ORDINALITY AS requested(key, position)
      CROSS JOIN LATERAL (
        SELECT candidate.value, id, coalesce(edit_revision, id) AS revision, source_ref, evidence_refs
        FROM candidates
        CROSS JOIN LATERAL (SELECT profile -> requested.key AS value) AS candidate
        WHERE jsonb_typeof(candidate.value) IN ('number', 'boolean') OR
          (jsonb_typeof(candidate.value) = 'string' AND octet_length(candidate.value #>> '{}') <= $4)
        ORDER BY updated_at DESC, id ASC LIMIT 1
      ) AS winner
      ORDER BY requested.position`,
      [scope.workspace, scope.user, keys, limits.profileString],
    );
    return {
      attributes: rows.map(({ key, value, id, revision, source_ref, evidence_refs }) => ({
        key, value, evidence: {
          id, revision,
          ...(source_ref === null ? {} : { source_ref }),
          ...(evidence_refs === null ? {} : { evidence_refs }),
        },
      })),
    };
  }

  async lookupEvidence(scope: Scope, evidenceRef: string, limit: number, after?: Position):
      Promise<{ items: EvidenceMatch[]; next?: Position }> {
    const { rows } = await this.pool.query<EvidenceMatch & { created_at: Date }>(`
      WITH scan_window AS MATERIALIZED (
        SELECT id, created_at, edit_revision, evidence_refs, previous_evidence_refs, older_versions
        FROM lucid_memory.memories
        WHERE ${scopedLive}
          AND ($4::timestamptz IS NULL OR (created_at, id) < ($4::timestamptz, $5::uuid))
        ORDER BY created_at DESC, id DESC LIMIT $6
      )
      SELECT id, created_at, coalesce(edit_revision, id) AS current_revision,
        ${liveEvidenceMatch} AS live, ${retainedEvidenceMatch} AS retained
      FROM scan_window ORDER BY created_at DESC, id DESC
    `, [scope.workspace, scope.user, evidenceRef, after?.created_at ?? null, after?.id ?? null, limit + 1]);
    const window = rows.slice(0, limit);
    const items = window.filter(({ live, retained }) => live || retained)
      .map(({ id, current_revision, live, retained }) => ({ id, current_revision, live, retained }));
    // Continue from the last inspected record, even when it did not match.
    const last = window.at(-1);
    return {
      items,
      ...(rows.length > limit && last ? { next: { id: last.id, created_at: last.created_at.toISOString() } } : {}),
    };
  }

  private async evidenceWithdrawalPlans(connection: Pool | PoolClient, scope: Scope, evidenceRef: string, lock: boolean) {
    const { rows } = await connection.query<WithdrawalRow>(`
      SELECT id, evidence_refs AS live_evidence_refs, ${historyProjection}
      FROM lucid_memory.memories
      WHERE ${scopedLive} AND (${liveEvidenceMatch} OR ${retainedEvidenceMatch})
      ORDER BY id LIMIT $4 ${lock ? "FOR NO KEY UPDATE" : ""}
    `, [scope.workspace, scope.user, evidenceRef, limits.maxPage + 1]);
    return rows.length > limits.maxPage ? undefined : rows.map((row) => withdrawalPlan(row, evidenceRef));
  }

  async previewEvidenceWithdrawal(scope: Scope, evidenceRef: string):
      Promise<EvidenceWithdrawalPreview | "evidence_withdrawal_scope_too_large"> {
    const plans = await this.evidenceWithdrawalPlans(this.pool, scope, evidenceRef, false);
    if (!plans) return "evidence_withdrawal_scope_too_large";
    const items = plans.map(({ item }) => item);
    return { items, review_token: this.withdrawalToken(scope, evidenceRef, reviewedPairs(items)) };
  }

  private withdrawalToken(scope: Scope, evidenceRef: string, pairs: ReturnType<typeof reviewedPairs>): string {
    return createHmac("sha256", this.cursorSecret)
      .update(JSON.stringify(["evidence-withdrawal-review-v1", scope.workspace, scope.user, evidenceRef, pairs]))
      .digest("hex");
  }

  async applyEvidenceWithdrawal(scope: Scope, principalId: string, input: EvidenceWithdrawalApplyInput):
      Promise<EvidenceWithdrawalReceipt | WithdrawalFailure> {
    const pairs = reviewedPairs(input.items);
    const reviewed = new Map(pairs);
    const reviewHash = withdrawalHash(JSON.stringify([input.review_token, pairs]));
    const key = [scope.workspace, scope.user, withdrawalHash(input.evidence_ref)];
    return transaction(this.pool, async (client) => {
      await lockEvidenceScope(client, scope, true);
      const { rows: [existing] } = await client.query<EvidenceWithdrawalReceipt & { review_hash: string }>(`
        SELECT review_hash, deleted_ids, kept_ids FROM lucid_memory.evidence_withdrawals
        WHERE workspace_id = $1 AND user_id = $2 AND evidence_hash = $3
      `, key);
      if (existing) {
        const { review_hash, ...receipt } = existing;
        return review_hash === reviewHash ? receipt : "evidence_withdrawal_conflict";
      }
      const expected = this.withdrawalToken(scope, input.evidence_ref, pairs);
      if (!timingSafeEqual(Buffer.from(input.review_token, "hex"), Buffer.from(expected, "hex"))) {
        return "evidence_withdrawal_conflict";
      }

      const plans = await this.evidenceWithdrawalPlans(client, scope, input.evidence_ref, true);
      if (!plans) return "evidence_withdrawal_scope_too_large";
      if (plans.length !== reviewed.size || plans.some(({ item }) => reviewed.get(item.id) !== item.revision)) {
        return "evidence_withdrawal_conflict";
      }

      const deletedIds = plans.filter(({ item }) => item.action === "delete").map(({ item }) => item.id);
      const keptIds = [];
      const effects: WithdrawalEffect[] = [];
      if ((await this.deleteMemories(client, scope, deletedIds)).length !== deletedIds.length) {
        throw new Error("The reviewed evidence records could not be deleted.");
      }
      for (const { item, history } of plans) {
        const resultingRevision = item.action === "keep" ? await this.keepAfterWithdrawal(client, scope, item, history) : null;
        if (resultingRevision !== null) keptIds.push(item.id);
        effects.push([item.id, item.revision, resultingRevision, item.retained_removed, item.retained_updated]);
      }
      const auditSequence = await appendWithdrawalAudit(client, scope, principalId, reviewHash, effects);
      const applied = await client.query(`
        INSERT INTO lucid_memory.evidence_withdrawals
          (workspace_id, user_id, evidence_hash, review_hash, deleted_ids, kept_ids, principal_id, actor, audit_sequence)
        VALUES ($1, $2, $3, $4, $5::uuid[], $6::uuid[], $7, $8, $9::bigint)
      `, [...key, reviewHash, deletedIds, keptIds, principalId, input.actor ?? null, auditSequence]);
      if (applied.rowCount !== 1) throw new Error("The evidence withdrawal receipt could not be stored.");
      return { deleted_ids: deletedIds, kept_ids: keptIds };
    });
  }

  private async keepAfterWithdrawal(client: PoolClient, scope: Scope, item: EvidenceWithdrawalItem, history: HistoryVersion[]) {
    const [previous, ...older] = history;
    const revision = randomUUID();
    // Text and metadata are unchanged. Rebind an existing vector to the new
    // revision and preserve updated_at so profile winner ordering stays stable.
    const { rowCount } = await client.query(`
      UPDATE lucid_memory.memories SET edit_revision = $4::uuid, evidence_refs = nullif($5::text[], '{}'::text[]),
        embedding_revision = CASE WHEN embedding_revision IS NOT NULL THEN $4::uuid END,
        previous_revision = $6::uuid, previous_text = $7, previous_metadata = $8::jsonb,
        previous_updated_at = $9::timestamptz, previous_change_reason = $10,
        previous_evidence_refs = $11::text[], older_versions = $12::jsonb,
        previous_consolidated_id = $13::uuid, previous_consolidated_revision = $14::uuid
      WHERE ${scopedId} AND deleted_at IS NULL AND coalesce(edit_revision, id) = $15::uuid
    `, [scope.workspace, scope.user, item.id, revision, item.remaining_evidence_refs, previous?.revision ?? null,
      previous?.text ?? null, previous ? canonicalJson(previous.metadata) : null, previous?.updated_at ?? null,
      previous?.change_reason ?? null, previous?.evidence_refs ?? null, older.length ? JSON.stringify(older) : null,
      previous?.consolidated_from?.id ?? null, previous?.consolidated_from?.revision ?? null, item.revision]);
    if (rowCount !== 1) throw new Error("The reviewed evidence record could not be updated.");
    return revision;
  }

  async previewRetention(scope: Scope, input: RetentionPreviewInput, after?: Position): Promise<RetentionPreview> {
    const limit = input.limit ?? limits.defaultPage;
    const { rows } = await this.pool.query<Pick<MemoryRow, "id" | "revision" | "created_at">>(`
      SELECT id, coalesce(edit_revision, id) AS revision, created_at FROM lucid_memory.memories
      WHERE ${scopedLive} AND created_at <= $4::timestamptz ${exactFilters}
        AND ($8::timestamptz IS NULL OR (created_at, id) > ($8::timestamptz, $9::uuid))
      ORDER BY created_at ASC, id ASC LIMIT $3
    `, [scope.workspace, scope.user, limit + 1, input.created_through, ...filterValues(input),
      after?.created_at ?? null, after?.id ?? null]);
    return {
      items: rows.slice(0, limit).map(({ id, revision, created_at }) => ({ id, revision, created_at: created_at.toISOString() })),
      has_more: rows.length > limit,
    };
  }

  async applyRetention(scope: Scope, principalId: string, input: RetentionApplyInput):
      Promise<RetentionApplyReceipt | "revision_conflict" | "retention_conflict" | undefined> {
    const revisions = new Map(input.items.map(({ id, revision }) => [id.toLowerCase(), revision.toLowerCase()]));
    const deletedIds = [...revisions.keys()].sort();
    // The reviewed set identifies a completed deletion. The eligibility selector is never stored.
    const batch = createHash("sha256").update(JSON.stringify(deletedIds.map((id) => [id, revisions.get(id)]))).digest("hex");
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<{ id: string; revision: string; live: boolean; eligible: boolean | null }>(`
        SELECT id, coalesce(edit_revision, id) AS revision, deleted_at IS NULL AS live,
          (created_at <= $4::timestamptz ${exactFilters}) AS eligible
        FROM lucid_memory.memories WHERE ${scopedIds} ORDER BY id FOR NO KEY UPDATE
      `, [scope.workspace, scope.user, deletedIds, input.created_through, ...filterValues(input)]);
      if (rows.length !== deletedIds.length) return undefined;

      const receiptKey = [scope.workspace, scope.user, batch];
      const existing = await client.query(`
        SELECT 1 FROM lucid_memory.retention_batches WHERE workspace_id = $1 AND user_id = $2 AND batch = $3
      `, receiptKey);
      if (existing.rowCount === 1) return { deleted_ids: deletedIds };
      if (rows.some(({ live }) => !live)) return undefined;
      if (rows.some(({ id, revision }) => revisions.get(id) !== revision)) return "revision_conflict";
      if (rows.some(({ eligible }) => eligible !== true)) return "retention_conflict";

      const deleted = await this.deleteMemories(client, scope, deletedIds);
      if (deleted.length !== deletedIds.length) {
        throw new Error("The locked retention records could not be deleted.");
      }
      const applied = await client.query(`
        INSERT INTO lucid_memory.retention_batches (workspace_id, user_id, batch) VALUES ($1, $2, $3)
      `, receiptKey);
      if (applied.rowCount !== 1) throw new Error("The retention receipt could not be stored.");
      const occurredAt = new Date(Math.max(...deleted.map(({ deleted_at }) => deleted_at.getTime())));
      await appendRetentionAudit(client, scope, principalId, rows.map(({ id, revision }) => [id, revision]), occurredAt);
      return { deleted_ids: deletedIds };
    });
  }

  async search(scope: Scope, query: string, limit: number, filters: SearchFilters): Promise<Memory[]> {
    const { rows } = await this.pool.query<MemoryRow>(`
      SELECT ${projection} FROM lucid_memory.memories
      CROSS JOIN plainto_tsquery('simple'::regconfig, $3) AS terms
      WHERE ${scopedLive} AND search_vector @@ terms ${searchFilters}
      ORDER BY ts_rank_cd(search_vector, terms) DESC, created_at DESC, id DESC LIMIT $4
    `, [scope.workspace, scope.user, query, limit, ...filterValues(filters), filters.created_from ?? null]);
    return rows.map(memory);
  }

  async semanticSearch(scope: Scope, identity: string, query: number[], limit: number, filters: SearchFilters) {
    const { rows } = await this.pool.query<IndexedMemoryRow>(`
      SELECT ${projection}, embedding FROM lucid_memory.memories
      WHERE ${scopedLive} AND ${indexedForModel}
        ${searchFilters}
      ORDER BY created_at DESC, id DESC LIMIT $4
    `, [scope.workspace, scope.user, identity, maxSemanticCandidates + 1, ...filterValues(filters), filters.created_from ?? null]);
    if (rows.length > maxSemanticCandidates) return "capacity";
    if (rows.some(({ embedding }) => embedding.length !== query.length)) return "dimensions";
    // Vectors are normalized at ingestion. Stable sorting preserves the SQL order for score ties.
    const ranked = rows.map(({ embedding, ...row }) => ({
      row, score: embeddingSimilarity(query, embedding),
    }));
    ranked.sort((left, right) => right.score - left.score);
    return ranked.slice(0, limit).map(({ row }) => memory(row));
  }

  async semanticIndexCoverage(scope: Scope, identity: string): Promise<SemanticIndexCoverage> {
    const { scanned_count, indexed_count, truncated } = await this.filteredSemanticIndexCoverage(scope, identity, {});
    return { scanned_count, indexed_count, truncated };
  }

  async filteredSemanticIndexCoverage(scope: Scope, identity: string, filters: SearchFilters): Promise<FilteredSemanticIndexCoverage> {
    const { rows: [coverage] } = await this.pool.query<FilteredSemanticIndexCoverage>(`
      SELECT count(*) FILTER (WHERE position <= $4)::integer AS scanned_count,
        count(*) FILTER (WHERE position <= $4 AND matches)::integer AS matching_count,
        count(*) FILTER (WHERE position <= $4 AND matches AND indexed)::integer AS indexed_count,
        count(*) > $4 AS truncated
      FROM (
        SELECT row_number() OVER (ORDER BY created_at DESC, id DESC) AS position, ${indexedForModel} AS indexed,
          (TRUE ${searchFilters}) AS matches
        FROM lucid_memory.memories
        WHERE ${scopedLive}
        ORDER BY created_at DESC, id DESC LIMIT ($4::integer + 1)
      ) AS live_window
    `, [scope.workspace, scope.user, identity, limits.semanticCoverageScan, ...filterValues(filters), filters.created_from ?? null]);
    return coverage!;
  }

  async indexMemory(
    scope: Scope, principalId: string, id: string, revision: string, identity: string, embedding: number[],
  ): Promise<{ id: string; revision: string } | "conflict" | undefined> {
    const target = [scope.workspace, scope.user, id, revision, identity, embedding];
    return transaction(this.pool, async (client) => {
      const { rows: [locked] } = await client.query<{ id: string; revision: string; matches: boolean; unchanged: boolean }>(`
        SELECT id, coalesce(edit_revision, id) AS revision, coalesce(edit_revision, id) = $4::uuid AS matches,
          (embedding_revision IS NOT DISTINCT FROM $4::uuid
            AND embedding_identity COLLATE "C" IS NOT DISTINCT FROM $5::text
            AND embedding IS NOT DISTINCT FROM $6::double precision[]) AS unchanged
        FROM lucid_memory.memories WHERE ${scopedId} AND deleted_at IS NULL FOR UPDATE
      `, target);
      if (!locked) return undefined;
      if (!locked.matches) return "conflict";
      const result = { id: locked.id, revision: locked.revision };
      if (locked.unchanged) return result;

      const { rows: [updated] } = await client.query<{ occurred_at: Date }>(`
        UPDATE lucid_memory.memories
        SET embedding_revision = $4::uuid, embedding_identity = $5, embedding = $6::double precision[]
        WHERE ${scopedId}
        RETURNING clock_timestamp()::timestamptz(3) AS occurred_at
      `, target);
      if (!updated) throw new Error("The semantic index projection could not be stored.");
      await appendIndexAudit(client, scope, principalId, result, updated.occurred_at);
      return result;
    });
  }

  private async applyPatch(connection: Pool | PoolClient, scope: Scope, id: string, patch: Patch, approval?: Approval) {
    const { rows } = await connection.query<MemoryRow>(`
      UPDATE lucid_memory.memories SET
        older_versions = CASE WHEN $7::boolean AND previous_revision IS NOT NULL THEN
          (jsonb_build_array(jsonb_build_object(
            'revision', previous_revision, 'text', previous_text, 'metadata', previous_metadata,
            'updated_at', to_char(previous_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ) || CASE WHEN previous_change_reason IS NULL THEN '{}'::jsonb
                    ELSE jsonb_build_object('change_reason', previous_change_reason) END
            || CASE WHEN previous_evidence_refs IS NULL THEN '{}'::jsonb
                   ELSE jsonb_build_object('evidence_refs', previous_evidence_refs) END
            || CASE WHEN previous_consolidated_id IS NULL THEN '{}'::jsonb
                   ELSE jsonb_build_object('consolidated_from', jsonb_build_object(
                     'id', previous_consolidated_id, 'revision', previous_consolidated_revision)) END)
            || coalesce(older_versions, '[]'::jsonb)) - ${limits.maxHistory - 1}
        END,
        previous_revision = CASE WHEN $6::boolean THEN coalesce(edit_revision, id) END,
        previous_text = CASE WHEN $6::boolean THEN text END,
        previous_metadata = CASE WHEN $6::boolean THEN metadata END,
        previous_updated_at = CASE WHEN $6::boolean THEN updated_at END,
        previous_evidence_refs = CASE WHEN $6::boolean THEN evidence_refs END,
        evidence_refs = nullif($9::text[], '{}'::text[]),
        previous_change_reason = $8::text,
        previous_consolidated_id = $12::uuid,
        previous_consolidated_revision = $13::uuid,
        source_ref = coalesce($11::text, source_ref),
        text = coalesce($4::text, text),
        metadata = coalesce($5::jsonb, metadata), edit_revision = coalesce($10::uuid, pg_catalog.gen_random_uuid()),
        embedding_revision = NULL, embedding_identity = NULL, embedding = NULL,
        updated_at = greatest(clock_timestamp()::timestamptz(3), updated_at)
      WHERE ${scopedId} AND deleted_at IS NULL RETURNING ${projection}
    `, [scope.workspace, scope.user, id, patch.text ?? null, patch.metadata === undefined ? null : canonicalJson(patch.metadata),
      patch.retain_previous === true || patch.retain_history === true, patch.retain_history === true,
      patch.change_reason ?? null, patch.evidence_refs ?? null, approval?.revision ?? null, approval?.sourceRef ?? null,
      approval?.consolidatedFrom.id ?? null, approval?.consolidatedFrom.revision ?? null]);
    return rows[0] && memory(rows[0]);
  }

  async patch(scope: Scope, principalId: string, id: string, patch: Patch): Promise<Memory | "conflict" | "evidence_revoked" | undefined> {
    const target = [scope.workspace, scope.user, id];
    return transaction(this.pool, async (client) => {
      const revoked = patch.if_revision !== undefined && await attachesWithdrawnEvidence(client, scope, patch.evidence_refs);
      const { rows: [match] } = await client.query<{ matches: boolean; revision: string }>(`
        SELECT coalesce(edit_revision, id) AS revision,
          ($4::uuid IS NULL OR coalesce(edit_revision, id) = $4::uuid) AS matches
        FROM lucid_memory.memories
        WHERE ${scopedId} AND deleted_at IS NULL FOR UPDATE
      `, [...target, patch.if_revision ?? null]);
      if (!match) return undefined;
      if (!match.matches) return "conflict";
      if (revoked) return "evidence_revoked";
      const updated = await this.applyPatch(client, scope, id, patch);
      if (updated) await appendPatchAudit(client, scope, principalId, match.revision, updated);
      return updated;
    });
  }

  async delete(scope: Scope, principalId: string, id: string): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const [deleted] = await this.deleteMemories(client, scope, [id]);
      if (!deleted) return false;
      if (deleted.live_revision !== null) {
        await appendDeleteAudit(client, scope, principalId, deleted.id, deleted.live_revision, deleted.deleted_at);
      }
      return true;
    });
  }

  private async deleteMemories(client: PoolClient, scope: Scope, ids: string[]) {
    const { rows } = await client.query<{ id: string; live_revision: string | null; deleted_at: Date }>(`
      WITH locked_memory AS MATERIALIZED (
        SELECT workspace_id, user_id, id, deleted_at, updated_at,
          CASE WHEN deleted_at IS NULL THEN coalesce(edit_revision, id) END AS live_revision
        FROM lucid_memory.memories
        WHERE ${scopedIds}
        ORDER BY id FOR NO KEY UPDATE
      ),
      deletion_time AS MATERIALIZED (
        SELECT workspace_id, user_id, id, live_revision,
          coalesce(deleted_at, greatest(clock_timestamp()::timestamptz(3), updated_at)) AS stamp
        FROM locked_memory
      )
      UPDATE lucid_memory.memories AS target SET text = NULL, metadata = NULL, source_ref = NULL, edit_revision = NULL,
        previous_revision = NULL, previous_text = NULL, previous_metadata = NULL, previous_updated_at = NULL, older_versions = NULL,
        previous_change_reason = NULL, evidence_refs = NULL, previous_evidence_refs = NULL,
        previous_consolidated_id = NULL, previous_consolidated_revision = NULL,
        embedding_revision = NULL, embedding_identity = NULL, embedding = NULL,
        deleted_at = deletion_time.stamp, updated_at = deletion_time.stamp
      FROM deletion_time
      WHERE target.workspace_id = deletion_time.workspace_id AND target.user_id = deletion_time.user_id
        AND target.id = deletion_time.id
      RETURNING target.id, deletion_time.live_revision, target.deleted_at
    `, [scope.workspace, scope.user, ids]);
    return rows;
  }
}
