import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { limits, schemas, type Add, type AssistantApplyReceipt, type AssistantResolveResult, type ConsolidationCandidates, type ConsolidationDecisionInput, type ConsolidationDecisionReceipt, type ConsolidationLineage, type ConsolidationPreview, type DerivedProfile, type EvidenceMatch, type EvidenceWithdrawalApplyInput, type EvidenceWithdrawalItem, type EvidenceWithdrawalPreview, type EvidenceWithdrawalReceipt, type HistoryVersion, type JsonObject, type Memory, type MetadataEquals, type Patch, type PreviousResult,
  type PreviousVersion, type ProfileAttribute, type Receipt, type RetentionApplyInput, type RetentionApplyReceipt, type RetentionPreviewInput, type RetentionPreview, type RevisionHistoryResult, type FilteredSemanticIndexCoverage, type SemanticIndexCoverage, type HistoryHoldReceipt, type HistoryPruneReceipt } from "@lucidllm/memory-contracts";
import { addFingerprint, canonicalJson, embeddingSimilarity, planConsolidation } from "@lucidllm/memory-core";
import type { Pool, PoolClient } from "pg";
import type { AuthenticatedPrincipal } from "./credentials.js";
import { transaction } from "./database.js";
import { appendConsolidationAudit, appendCreateAudit, appendDeleteAudit, appendHistoryHoldAudit, appendIndexAudit, appendPatchAudit,
  appendEraseAudit, appendHistoryPruneAudit, appendRetentionAudit, appendWithdrawalAudit, type WithdrawalEffect } from "./withdrawal-audit.js";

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
type HistoryRow = { current_revision: string; items: HistoryVersion[] };
type WithdrawalRow = {
  id: string;
  revision: string;
  evidence_refs: string[] | null;
  retained_total: number;
  retained_removed: number;
  retained_updated: number;
  delete_live: boolean;
  retained_fingerprint: string | null;
};
type WithdrawalFailure = "evidence_withdrawal_conflict" | "evidence_withdrawal_scope_too_large";
type ExactFilters = { source_ref?: string | undefined; metadata_equals?: MetadataEquals | undefined };
type SearchFilters = ExactFilters & { created_from?: string | undefined };
type IndexedMemoryRow = MemoryRow & { embedding: number[] };
type ReceiptRow = { memory_id: string; created_at: Date; fingerprint: string };

type Approval = { revision: string; sourceRef?: string; consolidatedFrom: ConsolidationLineage };
type DecisionConflict = "revision_conflict" | "consolidation_conflict" | "history_hold";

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
const historyClock = "date_trunc('milliseconds', pg_catalog.clock_timestamp())";
const historyFloor = "greatest(created_at, coalesce(history_at, updated_at))";
const revisionScope = "workspace_id = $1 AND user_id = $2 AND memory_id = $3";
const retainedForMemory = `retained.workspace_id = memory.workspace_id AND retained.user_id = memory.user_id
  AND retained.memory_id = memory.id`;
const availableRetained = "(retained.history_expires_at IS NULL OR retained.history_expires_at > statement_timestamp())";
const liveEvidenceMatch = `coalesce($3::text COLLATE "C" = ANY(memory.evidence_refs), false)`;
const retainedEvidenceMatch = `EXISTS (
  SELECT 1 FROM lucid_memory.memory_revisions AS retained
  WHERE ${retainedForMemory} AND $3::text COLLATE "C" = ANY(retained.evidence_refs)
)`;
const matchingEvidence = `(${liveEvidenceMatch} OR ${retainedEvidenceMatch})`;
const revisionJson = `jsonb_build_object(
    'revision', revision, 'text', text, 'metadata', metadata,
    'updated_at', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )
  || CASE WHEN evidence_refs IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('evidence_refs', evidence_refs) END
  || CASE WHEN change_reason IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('change_reason', change_reason) END
  || CASE WHEN consolidated_from_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('consolidated_from',
    jsonb_build_object('id', consolidated_from_id, 'revision', consolidated_from_revision)) END`;

function filterValues({ source_ref, metadata_equals }: ExactFilters) {
  return [source_ref ?? null, metadata_equals?.key ?? null, metadata_equals?.value ?? null];
}

function memory(
  { source_ref, evidence_refs, created_at, updated_at, ...row }: MemoryRow,
): Memory & Pick<MemoryRow, "revision"> {
  return { ...row, created_at: created_at.toISOString(), updated_at: updated_at.toISOString(),
    ...(source_ref === null ? {} : { source_ref }), ...(evidence_refs === null ? {} : { evidence_refs }) };
}

function receipt(row: ReceiptRow): Receipt {
  return { id: row.memory_id, created_at: row.created_at.toISOString() };
}

function snapshot({ revision, text, metadata, updated_at, evidence_refs }: HistoryVersion): PreviousVersion {
  return { revision, text, metadata, updated_at, ...(evidence_refs === undefined ? {} : { evidence_refs }) };
}

function withdrawalItem(row: WithdrawalRow, evidenceRef: string): EvidenceWithdrawalItem {
  const liveEvidence = row.evidence_refs ?? [];
  const remainingEvidence = liveEvidence.filter((ref) => ref !== evidenceRef);
  if (row.delete_live) {
    return { id: row.id, revision: row.revision, action: "delete", remaining_evidence_refs: [],
      retained_removed: row.retained_total, retained_updated: 0 };
  }
  return { id: row.id, revision: row.revision, action: "keep", remaining_evidence_refs: remainingEvidence,
    retained_removed: row.retained_removed, retained_updated: row.retained_updated };
}

function withdrawalHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function reviewedPairs(items: ReadonlyArray<{ id: string; revision: string }>) {
  return items.map(({ id, revision }) => [id.toLowerCase(), revision.toLowerCase()] as const)
    .sort(([left], [right]) => left.localeCompare(right));
}

async function lockEvidenceScope(client: PoolClient, scope: Scope, exclusive: boolean) {
  // Hold transitions, pruning and withdrawals take the exclusive lock. Shared holders
  // may attach evidence or change retained history after examining scope state.
  // Acquire the scope lock before parent rows and the audit chain.
  const operation = exclusive ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
  await client.query(`SELECT pg_catalog.${operation}(pg_catalog.hashtextextended($1, 0))`,
    [JSON.stringify(["memory-evidence-withdrawal", scope.workspace, scope.user])]);
}

async function attachesWithdrawnEvidence(client: PoolClient, scope: Scope, refs: string[] | undefined) {
  if (!refs?.length) return false;
  const matches = await client.query(`SELECT 1 FROM lucid_memory.evidence_withdrawals
    WHERE workspace_id = $1 AND user_id = $2 AND evidence_hash = ANY($3::text[]) LIMIT 1`,
  [scope.workspace, scope.user, refs.map(withdrawalHash)]);
  return matches.rowCount === 1;
}

async function hasHistoryHold(client: PoolClient, scope: Scope): Promise<boolean> {
  const { rows: [state] } = await client.query<{ held: boolean }>(`
    SELECT held FROM lucid_memory.history_holds WHERE workspace_id = $1 AND user_id = $2
  `, [scope.workspace, scope.user]);
  return state?.held === true;
}

type AssistantFailure = "unauthenticated" | "forbidden" | "validation_error" | "idempotency_conflict" | "review_expired" | "key_taken"
  | "not_found" | "revision_conflict" | "source_review_required" | "unchanged" | "history_hold";
type AssistantReceiptRow = AssistantApplyReceipt & { principal_id: string; namespace: string; fingerprint: string };

class AssistantRejection extends Error {
  constructor(readonly code: AssistantFailure) { super(code); }
}

async function reviewTime(client: PoolClient, expiry: string): Promise<Date> {
  const { rows: [clock] } = await client.query<{ stamp: Date }>(`
    SELECT stamp FROM (SELECT pg_catalog.clock_timestamp() AS stamp) AS review
    WHERE $1::timestamptz > stamp AND $1::timestamptz <= stamp + interval '5 minutes'
  `, [expiry]);
  if (!clock) throw new AssistantRejection("review_expired");
  return clock.stamp;
}

export class MemoryStore {
  constructor(
    private readonly pool: Pool, private readonly cursorSecret: string, private readonly pointInTimeReads = false,
    private readonly historyRetentionDays?: number,
  ) {}

  async resolveAssistantKey(scope: Scope, namespace: string, key: string): Promise<AssistantResolveResult> {
    const { rows: [binding] } = await this.pool.query<{ id: string; revision: string; retired: boolean }>(`
      SELECT m.id, coalesce(m.edit_revision, m.id) AS revision, m.deleted_at IS NOT NULL AS retired
      FROM lucid_memory.assistant_keys AS k
      JOIN lucid_memory.memories AS m
        ON (m.workspace_id, m.user_id, m.id) = (k.workspace_id, k.user_id, k.memory_id)
      WHERE k.workspace_id = $1 AND k.user_id = $2 AND k.namespace = $3 AND k.key = $4
    `, [scope.workspace, scope.user, namespace, key]);
    if (!binding) return { state: "absent" };
    if (binding.retired) return { state: "retired" };
    return { state: "live", id: binding.id, revision: binding.revision };
  }

  private async insertMemory(client: PoolClient, scope: Scope, id: string, createdAt: Date, input: Add) {
    const { rowCount } = await client.query(`
      INSERT INTO lucid_memory.memories
        (workspace_id, user_id, id, text, metadata, source_ref, created_at, updated_at, evidence_refs, history_at, history_tracked)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, CASE WHEN $9 THEN greatest($7, ${historyClock}) END, $9)
    `, [scope.workspace, scope.user, id, input.text, canonicalJson(input.metadata ?? {}),
      input.source_ref ?? null, createdAt, input.evidence_refs ?? null, this.pointInTimeReads]);
    if (rowCount !== 1) throw new Error("The memory could not be stored.");
  }

  async applyAssistantWrite(
    authenticate: () => AuthenticatedPrincipal | undefined, requestKey: string, body: unknown,
  ): Promise<AssistantApplyReceipt | AssistantFailure> {
    const authority = authenticate();
    if (!authority) return "unauthenticated";
    if (authority.role !== "assistant_writer") return "forbidden";
    const parsed = schemas.AssistantApplyInput.safeParse(body);
    if (!parsed.success || !schemas.IdempotencyKey.safeParse(requestKey).success) return "validation_error";
    const input = parsed.data;
    const { workspace, user, namespace, id: principal } = authority;
    if (user !== input.user_id || namespace !== input.namespace) return "forbidden";
    if (input.expected !== "absent") {
      input.expected.id = input.expected.id.toLowerCase();
      input.expected.revision = input.expected.revision.toLowerCase();
    }
    const scope = { workspace, user };
    const reauthorize = () => {
      const current = authenticate();
      if (!current) throw new AssistantRejection("unauthenticated");
      if (current.role !== "assistant_writer" || current.workspace !== workspace || current.id !== principal ||
          current.user !== user || current.namespace !== namespace) throw new AssistantRejection("forbidden");
    };
    const keyHash = withdrawalHash(requestKey);
    const fingerprint = withdrawalHash("lucid-memory:assistant:v1\0" + canonicalJson(input));
    try {
      return await transaction(this.pool, async (client) => {
        await lockEvidenceScope(client, scope, true);
        reauthorize();
        // Read after the lock in a fresh snapshot, including receipts from other namespaces.
        const { rows: [prior] } = await client.query<AssistantReceiptRow>(`
          SELECT principal_id, namespace, fingerprint, outcome, memory_id AS id, revision, sequence::text
          FROM lucid_memory.assistant_receipts WHERE workspace_id = $1 AND user_id = $2 AND request_key_hash = $3
        `, [workspace, user, keyHash]);
        reauthorize();
        if (prior) {
          if (prior.principal_id !== principal || prior.namespace !== namespace) return "forbidden";
          if (prior.fingerprint !== fingerprint) return "idempotency_conflict";
          const { outcome, id, revision, sequence } = prior;
          return schemas.AssistantApplyReceipt.parse({ outcome, id, revision, sequence });
        }
        const stamp = await reviewTime(client, input.expires_at);
        const target = [workspace, user, namespace, input.key];
        let result: AssistantApplyReceipt;
        const text = input.action === "put" ? input.text : null;
        if (input.expected === "absent") {
          const allocated = await client.query(`
            SELECT 1 FROM lucid_memory.assistant_keys WHERE workspace_id = $1 AND user_id = $2 AND namespace = $3 AND key = $4
          `, target);
          reauthorize();
          if (allocated.rowCount) return "key_taken";

          const id = randomUUID();
          // Only a validated put can claim an absent key.
          await this.insertMemory(client, scope, id, stamp, { user_id: user, text: text! });
          const binding = await client.query(`
            INSERT INTO lucid_memory.assistant_keys (workspace_id, user_id, namespace, key, memory_id)
            VALUES ($1, $2, $3, $4, $5)
          `, [...target, id]);
          if (binding.rowCount !== 1) throw new Error("The assistant key could not be stored.");
          const sequence = await appendCreateAudit(client, scope, principal, { id, created_at: stamp.toISOString() });
          result = { outcome: "created", id, revision: id, sequence };
        } else {
          const { id, revision } = input.expected;
          const { rows: [live] } = await client.query<{ revision: string; sourced: boolean; unchanged: boolean | null }>(`
            SELECT coalesce(m.edit_revision, m.id) AS revision,
              m.source_ref IS NOT NULL OR m.evidence_refs IS NOT NULL AS sourced, m.text COLLATE "C" = $6 AS unchanged
            FROM lucid_memory.assistant_keys AS k
            JOIN lucid_memory.memories AS m
              ON (m.workspace_id, m.user_id, m.id) = (k.workspace_id, k.user_id, k.memory_id)
            WHERE k.workspace_id = $1 AND k.user_id = $2 AND k.namespace = $3 AND k.key = $4
              AND m.id = $5 AND m.deleted_at IS NULL FOR UPDATE OF m
          `, [...target, id, text]);
          reauthorize();
          await reviewTime(client, input.expires_at);
          if (!live) return "not_found";
          if (live.revision !== revision) return "revision_conflict";
          if (input.action === "delete") {
            if (await hasHistoryHold(client, scope)) return "history_hold";
            const [deleted] = await this.deleteMemories(client, scope, [id]);
            if (deleted?.live_revision !== revision) throw new Error("The assistant deletion could not be stored.");
            const sequence = await appendDeleteAudit(client, scope, principal, id, revision, deleted.deleted_at);
            result = { outcome: "deleted", id, revision, sequence };
          } else {
            if (live.sourced) return "source_review_required";
            if (live.unchanged) return "unchanged";
            const held = await hasHistoryHold(client, scope);
            const updated = await this.applyPatch(client, scope, id, {
              text: input.text, if_revision: revision, retain_history: true,
            }, held);
            if (!updated || updated.revision === revision) throw new Error("The assistant correction could not be stored.");
            const sequence = await appendPatchAudit(client, scope, principal, revision, updated);
            result = { outcome: "corrected", id, revision: updated.revision, sequence };
          }
        }
        const { outcome, id, revision, sequence } = result;
        const operation = { created: "memory.created", corrected: "memory.patched", deleted: "memory.deleted" }[outcome];
        const effect = input.action === "put" && input.expected !== "absent"
          ? [id, input.expected.revision, revision] : [id, revision];
        const stored = await client.query(`
          INSERT INTO lucid_memory.assistant_receipts
            (workspace_id, user_id, request_key_hash, fingerprint, namespace, principal_id, actor, outcome, memory_id, revision, sequence)
          SELECT workspace_id, user_id, $3, $4, $5, principal_id, $7, $8, $9, $10, sequence
          FROM lucid_memory.withdrawal_audit_events WHERE workspace_id = $1 AND user_id = $2 AND principal_id = $6
            AND sequence = $11 AND format_version = 2 AND operation = $12 AND effects = $13::jsonb
        `, [workspace, user, keyHash, fingerprint, namespace, principal, input.actor, outcome, id, revision,
          sequence, operation, JSON.stringify([effect])]);
        if (stored.rowCount !== 1) throw new Error("The assistant receipt could not be stored.");
        // A wait on the audit chain or receipt insert can outlive the review or the credential.
        await reviewTime(client, input.expires_at);
        reauthorize();
        return schemas.AssistantApplyReceipt.parse(result);
      });
    } catch (error) {
      if (error instanceof AssistantRejection) return error.code;
      throw error;
    }
  }

  async add(scope: Scope, principalId: string, key: string, input: Add): Promise<Receipt | "evidence_revoked" | undefined> {
    const fingerprint = addFingerprint(input);
    const id = randomUUID();
    return transaction(this.pool, async (client) => {
      if (input.evidence_refs?.length) await lockEvidenceScope(client, scope, false);
      const revoked = await attachesWithdrawnEvidence(client, scope, input.evidence_refs);
      const { rows: [inserted] } = revoked ? { rows: [] } : await client.query<ReceiptRow>(`
        INSERT INTO lucid_memory.add_receipts (workspace_id, user_id, idempotency_key, fingerprint, memory_id, created_at)
        VALUES ($1, $2, $3, $4, $5, transaction_timestamp())
        ON CONFLICT (workspace_id, user_id, idempotency_key) DO NOTHING
        RETURNING memory_id, created_at, fingerprint
      `, [scope.workspace, scope.user, key, fingerprint, id]);
      if (inserted) {
        await this.insertMemory(client, scope, id, inserted.created_at, input);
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

  async getAsOf(scope: Scope, id: string, at: string): Promise<Memory | undefined> {
    const { rows: [row] } = await this.pool.query<MemoryRow>(`
      SELECT memory.id, memory.user_id, memory.created_at, version.*
      FROM lucid_memory.memories AS memory
      CROSS JOIN LATERAL (
        SELECT memory.text, memory.metadata, memory.source_ref, memory.evidence_refs,
          coalesce(memory.edit_revision, memory.id) AS revision, memory.updated_at
        WHERE memory.history_tracked AND memory.history_at <= $4::timestamptz
        UNION ALL
        SELECT retained.text, retained.metadata, retained.history_source_ref, retained.evidence_refs,
          retained.revision, retained.updated_at
        FROM lucid_memory.memory_revisions AS retained
        WHERE ${retainedForMemory} AND ${availableRetained}
          AND retained.history_from <= $4::timestamptz AND $4::timestamptz < retained.history_until
      ) AS version
      WHERE memory.workspace_id = $1 AND memory.user_id = $2 AND memory.id = $3 AND memory.deleted_at IS NULL
        AND memory.created_at <= $4::timestamptz AND $4::timestamptz <= statement_timestamp()
        AND (memory.history_cutoff IS NULL OR memory.history_cutoff <= $4::timestamptz)
    `, [scope.workspace, scope.user, id, at]);
    return row && memory(row);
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

  async pruneHistory(scope: Scope, principalId: string, key: string): Promise<HistoryPruneReceipt | "history_hold"> {
    const receiptKey = [scope.workspace, scope.user, withdrawalHash(key)];
    return transaction(this.pool, async (client) => {
      await lockEvidenceScope(client, scope, true);
      const { rows: [existing] } = await client.query<HistoryPruneReceipt>(`
        SELECT pruned_count FROM lucid_memory.history_prune_receipts
        WHERE workspace_id = $1 AND user_id = $2 AND key_hash = $3
      `, receiptKey);
      if (existing) return existing;
      if (await hasHistoryHold(client, scope)) return "history_hold";

      const { rows } = await client.query<{ memory_id: string; revision: string; deleted: boolean; occurred_at: Date }>(`
        WITH candidates AS MATERIALIZED (
          SELECT memory_id, revision FROM lucid_memory.memory_revisions
          WHERE workspace_id = $1 AND user_id = $2 AND history_expires_at <= statement_timestamp()
          ORDER BY history_expires_at, memory_id, revision LIMIT $3
        ), removed AS (
          DELETE FROM lucid_memory.memory_revisions AS retained USING candidates
          WHERE retained.workspace_id = $1 AND retained.user_id = $2
            AND retained.memory_id = candidates.memory_id AND retained.revision = candidates.revision
          RETURNING retained.memory_id, retained.revision
        )
        SELECT candidates.memory_id, candidates.revision, removed.revision IS NOT NULL AS deleted,
          statement_timestamp() AS occurred_at
        FROM candidates LEFT JOIN removed USING (memory_id, revision)
        ORDER BY candidates.memory_id, candidates.revision
      `, [scope.workspace, scope.user, limits.historyPruneBatch]);

      if (rows.some(({ deleted }) => !deleted)) throw new Error("The expired history batch could not be removed.");
      if (rows[0]) {
        await appendHistoryPruneAudit(client, scope, principalId,
          rows.map(({ memory_id, revision }) => [memory_id, revision]), rows[0].occurred_at);
      }
      const receipt = await client.query(`
        INSERT INTO lucid_memory.history_prune_receipts (workspace_id, user_id, key_hash, pruned_count)
        VALUES ($1, $2, $3, $4)
      `, [...receiptKey, rows.length]);
      if (receipt.rowCount !== 1) throw new Error("The history prune receipt could not be stored.");
      return { pruned_count: rows.length };
    });
  }

  async setHistoryHold(scope: Scope, principalId: string, key: string, held: boolean):
      Promise<HistoryHoldReceipt | "idempotency_conflict"> {
    const keyHash = createHash("sha256").update(key, "utf8").digest("hex");
    const receiptKey = [scope.workspace, scope.user, keyHash];
    return transaction(this.pool, async (client) => {
      await lockEvidenceScope(client, scope, true);
      const { rows: [existing] } = await client.query<HistoryHoldReceipt>(`
        SELECT held FROM lucid_memory.history_hold_receipts WHERE workspace_id = $1 AND user_id = $2 AND key_hash = $3
      `, receiptKey);
      if (existing) return existing.held === held ? existing : "idempotency_conflict";

      if (held !== await hasHistoryHold(client, scope)) {
        const { rows: [state] } = await client.query<{ occurred_at: Date }>(`
          INSERT INTO lucid_memory.history_holds (workspace_id, user_id, held)
          VALUES ($1, $2, $3) ON CONFLICT (workspace_id, user_id) DO UPDATE SET held = EXCLUDED.held
          RETURNING pg_catalog.clock_timestamp() AS occurred_at
        `, [scope.workspace, scope.user, held]);
        if (!state) throw new Error("The history hold could not be changed.");
        await appendHistoryHoldAudit(client, scope, principalId, held, state.occurred_at);
      }
      const receipt = await client.query(`
        INSERT INTO lucid_memory.history_hold_receipts (workspace_id, user_id, key_hash, held) VALUES ($1, $2, $3, $4)
      `, [...receiptKey, held]);
      if (receipt.rowCount !== 1) throw new Error("The history hold receipt could not be stored.");
      return { held };
    });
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
        if (await hasHistoryHold(client, scope)) return "history_hold";
        const survivor = await this.applyPatch(client, scope, keepId, {
          retain_history: true, ...(replacement.evidence_refs === undefined ? {} : { evidence_refs: replacement.evidence_refs }),
        }, false, {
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

  private async readRetained(scope: Scope, id: string, limit: number) {
    const { rows: [row] } = await this.pool.query<HistoryRow>(`
      SELECT coalesce(edit_revision, id) AS current_revision, coalesce((
        SELECT jsonb_agg(${revisionJson} ORDER BY position DESC)
        FROM (
          SELECT retained.* FROM lucid_memory.memory_revisions AS retained
          WHERE ${retainedForMemory} AND ${availableRetained}
          ORDER BY position DESC LIMIT $4
        ) AS ordered
      ), '[]'::jsonb) AS items
      FROM lucid_memory.memories AS memory WHERE ${scopedId} AND deleted_at IS NULL
    `, [scope.workspace, scope.user, id, limit]);
    return row;
  }

  async previous(scope: Scope, id: string): Promise<PreviousResult | undefined> {
    const row = await this.readRetained(scope, id, 1);
    return row && { current_revision: row.current_revision, previous: row.items[0] ? snapshot(row.items[0]) : null };
  }

  async history(scope: Scope, id: string): Promise<RevisionHistoryResult | undefined> {
    const row = await this.readRetained(scope, id, limits.maxHistory);
    if (!row) return undefined;
    const [previous, ...older] = row.items;
    if (!previous) return row;
    const { change_reason, consolidated_from } = previous;
    return { current_revision: row.current_revision, items: [{
      ...snapshot(previous),
      ...(change_reason === undefined ? {} : { change_reason }),
      ...(consolidated_from === undefined ? {} : { consolidated_from }),
    }, ...older] };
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
        SELECT workspace_id, user_id, id, created_at, edit_revision, evidence_refs
        FROM lucid_memory.memories
        WHERE ${scopedLive}
          AND ($4::timestamptz IS NULL OR (created_at, id) < ($4::timestamptz, $5::uuid))
        ORDER BY created_at DESC, id DESC LIMIT $6
      )
      SELECT id, created_at, coalesce(edit_revision, id) AS current_revision,
        ${liveEvidenceMatch} AS live, ${retainedEvidenceMatch} AS retained
      FROM scan_window AS memory ORDER BY created_at DESC, id DESC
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

  private async evidenceWithdrawalReview(
    connection: Pool | PoolClient, scope: Scope, evidenceRef: string,
  ) {
    // Hash only opaque revision identities and actions, in the same snapshot as the counts.
    const { rows } = await connection.query<WithdrawalRow>(`
      WITH matches AS MATERIALIZED (
        SELECT workspace_id, user_id, id, coalesce(edit_revision, id) AS revision, evidence_refs,
          history_at IS NOT NULL AS history_adopted,
          coalesce(${liveEvidenceMatch} AND cardinality(array_remove(evidence_refs COLLATE "C", $3::text)) = 0,
            false) AS delete_live
        FROM lucid_memory.memories AS memory
        WHERE ${scopedLive} AND ${matchingEvidence}
        ORDER BY id LIMIT $4
      )
      SELECT id, revision, evidence_refs, delete_live, impacts.*
      FROM matches AS memory CROSS JOIN LATERAL (
        SELECT count(*)::int AS retained_total,
          count(*) FILTER (WHERE cardinality(remaining.refs) = 0)::int AS retained_removed,
          count(*) FILTER (WHERE cardinality(remaining.refs) > 0)::int AS retained_updated,
          CASE WHEN memory.history_adopted THEN pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
            coalesce(string_agg(retained.revision::text ||
              CASE WHEN memory.delete_live OR cardinality(remaining.refs) = 0 THEN 'd' ELSE 'u' END,
              '' ORDER BY retained.revision)
              FILTER (WHERE memory.history_adopted AND (memory.delete_live OR remaining.refs IS NOT NULL)), ''),
            'UTF8')), 'hex') END AS retained_fingerprint
        FROM lucid_memory.memory_revisions AS retained
        CROSS JOIN LATERAL (
          SELECT CASE WHEN $3::text COLLATE "C" = ANY(retained.evidence_refs)
            THEN array_remove(retained.evidence_refs COLLATE "C", $3::text) END AS refs
        ) AS remaining
        WHERE ${retainedForMemory} AND (SELECT count(*) < $4 FROM matches)
      ) AS impacts
      ORDER BY id
    `, [scope.workspace, scope.user, evidenceRef, limits.maxPage + 1]);
    if (rows.length > limits.maxPage) return undefined;
    const items = rows.map((row) => withdrawalItem(row, evidenceRef));
    const token = this.withdrawalToken(scope, evidenceRef, reviewedPairs(items), rows);
    return { items, review_token: token };
  }

  async previewEvidenceWithdrawal(scope: Scope, evidenceRef: string):
      Promise<EvidenceWithdrawalPreview | "evidence_withdrawal_scope_too_large"> {
    return await this.evidenceWithdrawalReview(this.pool, scope, evidenceRef) ?? "evidence_withdrawal_scope_too_large";
  }

  private withdrawalToken(
    scope: Scope, evidenceRef: string, pairs: ReturnType<typeof reviewedPairs>, rows: WithdrawalRow[],
  ): string {
    const context = [scope.workspace, scope.user, evidenceRef, pairs];
    // Keep the original format for empty reviews and records that have never entered temporal history.
    const retainedEffects = rows.flatMap(({ id, retained_fingerprint }) =>
      retained_fingerprint === null ? [] : [[id, retained_fingerprint]]);
    const binding = retainedEffects.length === 0
      ? ["evidence-withdrawal-review-v1", ...context]
      : ["evidence-withdrawal-review-v2", ...context, retainedEffects];
    return createHmac("sha256", this.cursorSecret).update(JSON.stringify(binding)).digest("hex");
  }

  async applyEvidenceWithdrawal(scope: Scope, principalId: string, input: EvidenceWithdrawalApplyInput):
      Promise<EvidenceWithdrawalReceipt | WithdrawalFailure | "history_hold"> {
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
      // The exclusive scope lock covers all retained-history writes, including
      // pruning. Parent row locks also serialize changes to the reviewed live rows.
      await client.query(`
        SELECT id FROM lucid_memory.memories WHERE ${scopedIds} ORDER BY id FOR NO KEY UPDATE
      `, [scope.workspace, scope.user, pairs.map(([id]) => id)]);
      const review = await this.evidenceWithdrawalReview(client, scope, input.evidence_ref);
      if (!review) return "evidence_withdrawal_scope_too_large";
      const { items, review_token: expected } = review;
      if (items.length !== reviewed.size || items.some(({ id, revision }) => reviewed.get(id) !== revision) ||
          !timingSafeEqual(Buffer.from(input.review_token, "hex"), Buffer.from(expected, "hex"))) {
        return "evidence_withdrawal_conflict";
      }

      if (await hasHistoryHold(client, scope)) return "history_hold";
      const deletedIds = items.filter(({ action }) => action === "delete").map(({ id }) => id);
      const keptIds = [];
      const effects: WithdrawalEffect[] = [];
      if ((await this.deleteMemories(client, scope, deletedIds)).length !== deletedIds.length) {
        throw new Error("The reviewed evidence records could not be deleted.");
      }
      for (const item of items) {
        const resultingRevision = item.action === "keep"
          ? await this.keepAfterWithdrawal(client, scope, item, input.evidence_ref) : null;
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

  private async keepAfterWithdrawal(client: PoolClient, scope: Scope, item: EvidenceWithdrawalItem, evidenceRef: string) {
    const revision = randomUUID();
    const target = [scope.workspace, scope.user, item.id];
    // Text and metadata are unchanged. Rebind an existing vector to the new
    // revision and preserve updated_at so profile winner ordering stays stable.
    const { rowCount } = await client.query(`
      WITH boundary AS MATERIALIZED (SELECT ${historyClock} AS at)
      UPDATE lucid_memory.memories SET edit_revision = $4::uuid, evidence_refs = nullif($5::text[], '{}'::text[]),
        embedding_revision = CASE WHEN embedding_revision IS NOT NULL THEN $4::uuid END,
        history_at = CASE WHEN $7 OR history_at IS NOT NULL THEN greatest(${historyFloor}, boundary.at) END,
        history_cutoff = CASE WHEN $7 OR history_at IS NOT NULL THEN greatest(${historyFloor}, boundary.at) END,
        history_tracked = $7
      FROM boundary
      WHERE ${scopedId} AND deleted_at IS NULL AND coalesce(edit_revision, id) = $6::uuid
    `, [...target, revision, item.remaining_evidence_refs, item.revision, this.pointInTimeReads]);
    if (rowCount !== 1) throw new Error("The reviewed evidence record could not be updated.");
    const evidenceMatches = `$4::text COLLATE "C" = ANY(evidence_refs)`;
    const remainingEvidence = `array_remove(evidence_refs COLLATE "C", $4::text)`;
    const { rowCount: removed } = await client.query(`
      DELETE FROM lucid_memory.memory_revisions
      WHERE ${revisionScope} AND ${evidenceMatches} AND cardinality(${remainingEvidence}) = 0
    `, [...target, evidenceRef]);
    const { rowCount: updated } = await client.query(`
      UPDATE lucid_memory.memory_revisions SET evidence_refs = ${remainingEvidence}
      WHERE ${revisionScope} AND ${evidenceMatches}
    `, [...target, evidenceRef]);
    if (removed !== item.retained_removed || updated !== item.retained_updated) {
      throw new Error("The reviewed retained evidence could not be updated.");
    }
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
      Promise<RetentionApplyReceipt | "revision_conflict" | "retention_conflict" | "history_hold" | undefined> {
    const revisions = new Map(input.items.map(({ id, revision }) => [id.toLowerCase(), revision.toLowerCase()]));
    const deletedIds = [...revisions.keys()].sort();
    // The reviewed set identifies a completed deletion. The eligibility selector is never stored.
    const batch = createHash("sha256").update(JSON.stringify(deletedIds.map((id) => [id, revisions.get(id)]))).digest("hex");
    return transaction(this.pool, async (client) => {
      await lockEvidenceScope(client, scope, false);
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
      if (await hasHistoryHold(client, scope)) return "history_hold";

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
    return this.lexicalSearch(this.pool, scope, query, limit, filters);
  }

  async searchWithRecallReceipt(
    scope: Scope, query: string, limit: number, filters: SearchFilters, principalId: string, requestId: string,
  ): Promise<Memory[]> {
    return transaction(this.pool, async (client) => {
      await client.query("SET LOCAL synchronous_commit = local");
      const items = await this.lexicalSearch(client, scope, query, limit, filters);
      const saved = await client.query(`
        INSERT INTO lucid_memory.lexical_recall_receipts (request_id, workspace_id, user_id, principal_id, revision_ids)
        VALUES ($1, $2, $3, $4, $5)
      `, [requestId, scope.workspace, scope.user, principalId, items.map(({ revision }) => revision)]);
      if (saved.rowCount !== 1) throw new Error("The lexical recall receipt could not be stored.");
      return items;
    });
  }

  private async lexicalSearch(connection: Pool | PoolClient, scope: Scope, query: string, limit: number, filters: SearchFilters) {
    const { rows } = await connection.query<MemoryRow>(`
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

  private async applyPatch(connection: PoolClient, scope: Scope, id: string, patch: Patch, held: boolean, approval?: Approval) {
    const target = [scope.workspace, scope.user, id];
    const keep = patch.retain_history === true ? limits.maxHistory : Number(patch.retain_previous === true);
    const legacyHistoryLimit = this.historyRetentionDays === undefined && !held ? keep : null;
    const savePredecessor = legacyHistoryLimit !== 0;
    // Callers already hold the parent lock. Read the replaced revision and
    // write its snapshot only when the live update returns a row.
    const { rows: [row] } = await connection.query<MemoryRow & { retained: number }>(`
      WITH updated AS (
        UPDATE lucid_memory.memories SET
          text = coalesce($4::text, text), metadata = coalesce($5::jsonb, metadata),
          evidence_refs = nullif($6::text[], '{}'::text[]), source_ref = coalesce($7::text, source_ref),
          edit_revision = coalesce($8::uuid, pg_catalog.gen_random_uuid()),
          embedding_revision = NULL, embedding_identity = NULL, embedding = NULL,
          updated_at = greatest(clock_timestamp()::timestamptz(3), updated_at),
          history_at = CASE WHEN $13 OR history_at IS NOT NULL THEN greatest(${historyFloor}, ${historyClock}) END,
          history_tracked = $13
        WHERE ${scopedId} AND deleted_at IS NULL RETURNING ${projection}, history_at
      ),
      saved AS (
        INSERT INTO lucid_memory.memory_revisions (
          workspace_id, user_id, memory_id, position, revision, text, metadata, updated_at,
          evidence_refs, change_reason, consolidated_from_id, consolidated_from_revision,
          history_from, history_until, history_source_ref, history_expires_at
        )
        SELECT memory.workspace_id, memory.user_id, memory.id,
          coalesce((SELECT max(position) FROM lucid_memory.memory_revisions WHERE ${revisionScope}), 0) + 1,
          coalesce(memory.edit_revision, memory.id), memory.text, memory.metadata, memory.updated_at,
          memory.evidence_refs, $10::text, $11::uuid, $12::uuid,
          CASE WHEN $13 AND memory.history_tracked THEN memory.history_at END,
          CASE WHEN $13 AND memory.history_tracked THEN updated.history_at END,
          CASE WHEN $13 AND memory.history_tracked THEN memory.source_ref END,
          updated.history_at + make_interval(secs => $14::double precision * 86400)
        FROM lucid_memory.memories AS memory JOIN updated USING (id)
        WHERE memory.workspace_id = $1 AND memory.user_id = $2 AND memory.id = $3 AND $9::boolean
        RETURNING position
      )
      SELECT id, user_id, text, metadata, source_ref, evidence_refs, revision, created_at, updated_at,
        (SELECT count(*)::int FROM saved) AS retained FROM updated
    `, [...target, patch.text ?? null, patch.metadata === undefined ? null : canonicalJson(patch.metadata),
      patch.evidence_refs ?? null, approval?.sourceRef ?? null, approval?.revision ?? null, savePredecessor,
      patch.change_reason ?? null, approval?.consolidatedFrom.id ?? null, approval?.consolidatedFrom.revision ?? null,
      this.pointInTimeReads, this.historyRetentionDays ?? null]);
    if (!row) return undefined;
    const { retained, ...live } = row;
    if (retained !== Number(savePredecessor)) throw new Error("The replaced memory revision could not be retained.");
    if (legacyHistoryLimit !== null) await this.pruneRetained(connection, scope, [id], legacyHistoryLimit);
    return memory(live);
  }

  async patch(scope: Scope, principalId: string, id: string, patch: Patch): Promise<Memory | "conflict" | "evidence_revoked" | undefined> {
    const target = [scope.workspace, scope.user, id];
    return transaction(this.pool, async (client) => {
      await lockEvidenceScope(client, scope, false);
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
      const held = await hasHistoryHold(client, scope);
      const updated = await this.applyPatch(client, scope, id, patch, held);
      if (updated) await appendPatchAudit(client, scope, principalId, match.revision, updated);
      return updated;
    });
  }

  async erase(scope: Scope, principalId: string, id: string, revision: string, key: string):
      Promise<boolean | "history_hold" | "revision_conflict" | "idempotency_conflict"> {
    const targetId = id.toLowerCase();
    const expectedRevision = revision.toLowerCase();
    const receiptKey = [scope.workspace, scope.user, withdrawalHash(key)];
    return transaction(this.pool, async (client) => {
      await lockEvidenceScope(client, scope, true);
      const { rows: [existing] } = await client.query<{ memory_id: string; revision: string }>(`
        SELECT memory_id, revision FROM lucid_memory.memory_erase_receipts
        WHERE workspace_id = $1 AND user_id = $2 AND key_hash = $3
      `, receiptKey);
      if (existing) return existing.memory_id === targetId && existing.revision === expectedRevision
        ? true : "idempotency_conflict";

      const { rows: [live] } = await client.query<{ revision: string }>(`
        SELECT coalesce(edit_revision, id) AS revision FROM lucid_memory.memories
        WHERE ${scopedId} AND deleted_at IS NULL FOR NO KEY UPDATE
      `, [scope.workspace, scope.user, targetId]);
      if (!live) return false;
      if (live.revision !== expectedRevision) return "revision_conflict";
      if (await hasHistoryHold(client, scope)) return "history_hold";

      const [erased] = await this.deleteMemories(client, scope, [targetId]);
      if (erased?.live_revision !== live.revision) throw new Error("The reviewed memory could not be erased.");
      await appendEraseAudit(client, scope, principalId, erased.id, live.revision, erased.deleted_at);
      const receipt = await client.query(`
        INSERT INTO lucid_memory.memory_erase_receipts (workspace_id, user_id, key_hash, memory_id, revision)
        VALUES ($1, $2, $3, $4, $5)
      `, [...receiptKey, targetId, expectedRevision]);
      if (receipt.rowCount !== 1) throw new Error("The memory erase receipt could not be stored.");
      return true;
    });
  }

  async delete(scope: Scope, principalId: string, id: string): Promise<boolean | "history_hold"> {
    return transaction(this.pool, async (client) => {
      await lockEvidenceScope(client, scope, false);
      if (await hasHistoryHold(client, scope)) {
        const { rows: [target] } = await client.query<{ deleted: boolean }>(`
          SELECT deleted_at IS NOT NULL AS deleted FROM lucid_memory.memories WHERE ${scopedId}
        `, [scope.workspace, scope.user, id]);
        if (!target) return false;
        return target.deleted ? true : "history_hold";
      }
      const [deleted] = await this.deleteMemories(client, scope, [id]);
      if (!deleted) return false;
      if (deleted.live_revision !== null) {
        await appendDeleteAudit(client, scope, principalId, deleted.id, deleted.live_revision, deleted.deleted_at);
      }
      return true;
    });
  }

  private async deleteMemories(client: PoolClient, scope: Scope, ids: string[]) {
    if (ids.length === 0) return [];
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
        evidence_refs = NULL,
        embedding_revision = NULL, embedding_identity = NULL, embedding = NULL,
        deleted_at = deletion_time.stamp, updated_at = deletion_time.stamp, history_tracked = false
      FROM deletion_time
      WHERE target.workspace_id = deletion_time.workspace_id AND target.user_id = deletion_time.user_id
        AND target.id = deletion_time.id
      RETURNING target.id, deletion_time.live_revision, target.deleted_at
    `, [scope.workspace, scope.user, ids]);
    // A patch may have committed new retained rows while the tombstone update
    // waited on its parent lock. A fresh statement sees those rows.
    await this.pruneRetained(client, scope, rows.map(({ id }) => id), 0);
    return rows;
  }
  private async pruneRetained(client: PoolClient, scope: Scope, ids: string[], keep: number) {
    const { rows: [result] } = await client.query<{ complete: boolean }>(`
      WITH expected AS MATERIALIZED (
        SELECT retained.memory_id, retained.position
        FROM unnest($3::uuid[]) AS selected(id) CROSS JOIN LATERAL (
          SELECT memory_id, position FROM lucid_memory.memory_revisions
          WHERE workspace_id = $1 AND user_id = $2 AND memory_id = selected.id
          ORDER BY position DESC OFFSET $4
        ) AS retained
      ),
      pruned AS (
        DELETE FROM lucid_memory.memory_revisions AS retained USING expected
        WHERE retained.workspace_id = $1 AND retained.user_id = $2
          AND retained.memory_id = expected.memory_id AND retained.position = expected.position
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM expected) = (SELECT count(*) FROM pruned) AS complete
    `, [scope.workspace, scope.user, ids, keep]);
    if (!result?.complete) throw new Error("The retained memory revisions could not be removed.");
  }
}
