import { randomUUID } from "node:crypto";
import type { Add, JsonObject, Memory, MetadataEquals, Patch, PreviousResult, Receipt } from "@lucidnodes/memory-contracts";
import { addFingerprint, canonicalJson } from "@lucidnodes/memory-core";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./database.js";

export type Scope = { workspace: string; user: string };
export type Position = { id: string; created_at: string };

type MemoryRow = {
  id: string;
  user_id: string;
  text: string;
  metadata: JsonObject;
  source_ref: string | null;
  revision: string;
  created_at: Date;
  updated_at: Date;
};
type PreviousRow = { current_revision: string } & (
  | { revision: null; text: null; metadata: null; updated_at: null }
  | { revision: string; text: string; metadata: JsonObject; updated_at: Date }
);
type ReceiptRow = { memory_id: string; created_at: Date; fingerprint: string };

const projection = "id, user_id, text, metadata, source_ref, coalesce(edit_revision, id) AS revision, created_at, updated_at";
const scopedId = "workspace_id = $1 AND user_id = $2 AND id = $3";

function memory({ source_ref, created_at, updated_at, ...row }: MemoryRow): Memory {
  return { ...row, created_at: created_at.toISOString(), updated_at: updated_at.toISOString(),
    ...(source_ref === null ? {} : { source_ref }) };
}

function receipt(row: ReceiptRow): Receipt {
  return { id: row.memory_id, created_at: row.created_at.toISOString() };
}

export class MemoryStore {
  constructor(private readonly pool: Pool) {}

  async add(scope: Scope, key: string, input: Add): Promise<Receipt | undefined> {
    const fingerprint = addFingerprint(input);
    const id = randomUUID();
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<ReceiptRow>(`
        INSERT INTO lucid_memory.add_receipts (workspace_id, user_id, idempotency_key, fingerprint, memory_id, created_at)
        VALUES ($1, $2, $3, $4, $5, transaction_timestamp())
        ON CONFLICT (workspace_id, user_id, idempotency_key) DO NOTHING
        RETURNING memory_id, created_at, fingerprint
      `, [scope.workspace, scope.user, key, fingerprint, id]);
      const inserted = rows[0];
      if (inserted) {
        await client.query(`
          INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, source_ref, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
        `, [scope.workspace, scope.user, id, input.text, canonicalJson(input.metadata ?? {}), input.source_ref ?? null, inserted.created_at]);
        return receipt(inserted);
      }

      // READ COMMITTED gives this new statement a snapshot containing the winning receipt.
      const { rows: previous } = await client.query<ReceiptRow>(`
        SELECT memory_id, created_at, fingerprint FROM lucid_memory.add_receipts
        WHERE workspace_id = $1 AND user_id = $2 AND idempotency_key = $3
      `, [scope.workspace, scope.user, key]);
      const existing = previous[0];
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

  async previous(scope: Scope, id: string): Promise<PreviousResult | undefined> {
    const { rows: [row] } = await this.pool.query<PreviousRow>(`
      SELECT coalesce(edit_revision, id) AS current_revision, previous_revision AS revision,
        previous_text AS text, previous_metadata AS metadata, previous_updated_at AS updated_at
      FROM lucid_memory.memories WHERE ${scopedId} AND deleted_at IS NULL
    `, [scope.workspace, scope.user, id]);
    if (!row) return undefined;
    return {
      current_revision: row.current_revision,
      previous: row.revision === null ? null : {
        revision: row.revision, text: row.text, metadata: row.metadata, updated_at: row.updated_at.toISOString(),
      },
    };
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

  async search(
    scope: Scope, query: string, limit: number, sourceRef?: string, createdFrom?: string, metadataEquals?: MetadataEquals,
  ): Promise<Memory[]> {
    const { rows } = await this.pool.query<MemoryRow>(`
      SELECT ${projection} FROM lucid_memory.memories
      CROSS JOIN plainto_tsquery('simple'::regconfig, $3) AS terms
      WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL AND search_vector @@ terms
        AND ($5::text IS NULL OR source_ref COLLATE "C" = $5::text)
        AND ($6::timestamptz IS NULL OR created_at >= $6::timestamptz)
        AND ($7::text IS NULL OR (
          jsonb_typeof(metadata -> $7::text) = 'string' AND (metadata ->> $7::text) COLLATE "C" = $8::text
        ))
      ORDER BY ts_rank_cd(search_vector, terms) DESC, created_at DESC, id DESC LIMIT $4
    `, [scope.workspace, scope.user, query, limit, sourceRef ?? null, createdFrom ?? null, metadataEquals?.key ?? null, metadataEquals?.value ?? null]);
    return rows.map(memory);
  }

  async patch(scope: Scope, id: string, patch: Patch): Promise<Memory | "conflict" | undefined> {
    const target = [scope.workspace, scope.user, id];
    const apply = async (connection: Pool | PoolClient) => {
      const { rows } = await connection.query<MemoryRow>(`
        UPDATE lucid_memory.memories SET
          previous_revision = CASE WHEN $6::boolean THEN coalesce(edit_revision, id) END,
          previous_text = CASE WHEN $6::boolean THEN text END,
          previous_metadata = CASE WHEN $6::boolean THEN metadata END,
          previous_updated_at = CASE WHEN $6::boolean THEN updated_at END,
          text = coalesce($4::text, text),
          metadata = coalesce($5::jsonb, metadata), edit_revision = pg_catalog.gen_random_uuid(),
          updated_at = greatest(clock_timestamp()::timestamptz(3), updated_at)
        WHERE ${scopedId} AND deleted_at IS NULL RETURNING ${projection}
      `, [...target, patch.text ?? null, patch.metadata === undefined ? null : canonicalJson(patch.metadata), patch.retain_previous === true]);
      return rows[0] && memory(rows[0]);
    };
    if (patch.if_revision === undefined) return apply(this.pool);
    return transaction(this.pool, async (client) => {
      const { rows: [match] } = await client.query<{ matches: boolean }>(`
        SELECT coalesce(edit_revision, id) = $4::uuid AS matches FROM lucid_memory.memories
        WHERE ${scopedId} AND deleted_at IS NULL FOR UPDATE
      `, [...target, patch.if_revision]);
      if (!match) return undefined;
      return match.matches ? apply(client) : "conflict";
    });
  }

  async delete(scope: Scope, id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(`
      WITH locked_memory AS MATERIALIZED (
        SELECT workspace_id, user_id, id, deleted_at, updated_at
        FROM lucid_memory.memories
        WHERE ${scopedId}
        FOR NO KEY UPDATE
      ),
      deletion_time AS MATERIALIZED (
        SELECT workspace_id, user_id, id,
          coalesce(deleted_at, greatest(clock_timestamp()::timestamptz(3), updated_at)) AS stamp
        FROM locked_memory
      )
      UPDATE lucid_memory.memories AS target SET text = NULL, metadata = NULL, source_ref = NULL, edit_revision = NULL,
        previous_revision = NULL, previous_text = NULL, previous_metadata = NULL, previous_updated_at = NULL,
        deleted_at = deletion_time.stamp, updated_at = deletion_time.stamp
      FROM deletion_time
      WHERE target.workspace_id = deletion_time.workspace_id AND target.user_id = deletion_time.user_id
        AND target.id = deletion_time.id
    `, [scope.workspace, scope.user, id]);
    return rowCount === 1;
  }
}
