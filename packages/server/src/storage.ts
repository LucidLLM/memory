import { randomUUID } from "node:crypto";
import type { Add, JsonObject, Memory, Patch, Receipt } from "@lucidnodes/memory-contracts";
import { addFingerprint, canonicalJson } from "@lucidnodes/memory-core";
import type { Pool } from "pg";
import { transaction } from "./database.js";

export type Scope = { workspace: string; user: string };
export type Position = { id: string; created_at: string };

type MemoryRow = {
  id: string;
  user_id: string;
  text: string;
  metadata: JsonObject;
  created_at: Date;
  updated_at: Date;
};
type ReceiptRow = { memory_id: string; created_at: Date; fingerprint: string };

const projection = "id, user_id, text, metadata, created_at, updated_at";
const scopedId = "workspace_id = $1 AND user_id = $2 AND id = $3";

function memory(row: MemoryRow): Memory {
  return { ...row, created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString() };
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
          INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $6)
        `, [scope.workspace, scope.user, id, input.text, canonicalJson(input.metadata ?? {}), inserted.created_at]);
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

  async list(scope: Scope, limit: number, after?: Position): Promise<Memory[]> {
    const { rows } = await this.pool.query<MemoryRow>(`
      SELECT ${projection} FROM lucid_memory.memories
      WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL
        AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
      ORDER BY created_at DESC, id DESC LIMIT $5
    `, [scope.workspace, scope.user, after?.created_at ?? null, after?.id ?? null, limit + 1]);
    return rows.map(memory);
  }

  async search(scope: Scope, query: string, limit: number): Promise<Memory[]> {
    const { rows } = await this.pool.query<MemoryRow>(`
      SELECT ${projection} FROM lucid_memory.memories
      CROSS JOIN plainto_tsquery('simple'::regconfig, $3) AS terms
      WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL AND search_vector @@ terms
      ORDER BY ts_rank_cd(search_vector, terms) DESC, created_at DESC, id DESC LIMIT $4
    `, [scope.workspace, scope.user, query, limit]);
    return rows.map(memory);
  }

  async patch(scope: Scope, id: string, patch: Patch): Promise<Memory | undefined> {
    const { rows } = await this.pool.query<MemoryRow>(`
      UPDATE lucid_memory.memories SET text = coalesce($4::text, text),
        metadata = coalesce($5::jsonb, metadata), updated_at = greatest(clock_timestamp()::timestamptz(3), updated_at)
      WHERE ${scopedId} AND deleted_at IS NULL RETURNING ${projection}
    `, [scope.workspace, scope.user, id, patch.text ?? null, patch.metadata === undefined ? null : canonicalJson(patch.metadata)]);
    return rows[0] && memory(rows[0]);
  }

  async delete(scope: Scope, id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(`
      UPDATE lucid_memory.memories SET text = NULL, metadata = NULL,
        deleted_at = coalesce(deleted_at, greatest(clock_timestamp()::timestamptz(3), updated_at)),
        updated_at = coalesce(deleted_at, greatest(clock_timestamp()::timestamptz(3), updated_at))
      WHERE ${scopedId}
    `, [scope.workspace, scope.user, id]);
    return rowCount === 1;
  }
}
