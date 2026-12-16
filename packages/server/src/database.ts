import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";

const migrationFiles = [
  "001_memory.sql", "002_source_reference.sql", "003_edit_revision.sql", "004_previous_version.sql",
  "005_revision_history.sql", "006_history_change_reason.sql", "007_revision_evidence.sql", "008_consolidation_decisions.sql",
  "009_semantic_index.sql", "010_retention_batches.sql", "011_evidence_withdrawals.sql",
  "012_withdrawal_attribution.sql", "013_withdrawal_audit.sql", "014_create_audit.sql", "015_guarded_patch_audit.sql",
  "016_delete_audit.sql", "017_index_audit.sql", "018_consolidation_audit.sql", "019_retention_audit.sql",
  "020_normalized_revisions.sql", "021_point_in_time.sql", "022_history_retention.sql", "023_history_holds.sql",
  "024_history_pruning.sql", "025_memory_erasure.sql", "026_lexical_recall_receipts.sql", "027_assistant_storage.sql",
];
type Migration = Ledger & { sql: string };
let migrations: Promise<Migration[]> | undefined;

function readMigrations() {
  migrations ??= Promise.all(migrationFiles.map(async (file, index) => {
    const sql = await readFile(new URL(`./migrations/${file}`, import.meta.url), "utf8");
    return { version: index + 1, sql, checksum: createHash("sha256").update(sql, "utf8").digest("hex") };
  }));
  return migrations;
}

function validPrefix(ledger: Ledger[], expected: Migration[]): boolean {
  return ledger.length <= expected.length && ledger.every((entry, index) =>
    entry.version === expected[index]?.version && entry.checksum === expected[index]?.checksum);
}

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  const markConnectionLost = () => { discard = true; };
  client.on("error", markConnectionLost);
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const outcome = await work(client);
    await client.query("COMMIT");
    return outcome;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.off("error", markConnectionLost);
    client.release(discard);
  }
}

type Ledger = { version: number; checksum: string };

type Engine = { version: number; encoding: string };
const engineFields = "current_setting('server_version_num')::integer AS version, current_setting('server_encoding') AS encoding";

function supportedEngine(engine: Engine | undefined): boolean {
  return engine !== undefined && engine.version >= 160_000 && engine.version < 170_000 && engine.encoding === "UTF8";
}

export async function migrate(pool: Pool): Promise<void> {
  const expected = await readMigrations();
  await transaction(pool, async (client) => {
    const { rows: engines } = await client.query<Engine>(`SELECT ${engineFields}`);
    if (!supportedEngine(engines[0])) throw new Error("PostgreSQL 16 with UTF-8 encoding is required.");
    await client.query("SELECT pg_advisory_xact_lock(806501, 1)");
    await client.query("CREATE SCHEMA IF NOT EXISTS lucid_memory");
    await client.query(`CREATE TABLE IF NOT EXISTS lucid_memory.schema_migrations (
      version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<Ledger>("SELECT version, checksum FROM lucid_memory.schema_migrations ORDER BY version");
    if (!validPrefix(rows, expected)) throw new Error("Unsupported migration ledger.");
    for (const { sql, version, checksum } of expected.slice(rows.length)) {
      await client.query(sql);
      await client.query("INSERT INTO lucid_memory.schema_migrations (version, checksum) VALUES ($1, $2)", [version, checksum]);
    }
  });
}

export type DatabaseStatus = "ready" | "unmigrated" | "incompatible" | "unavailable";

export async function databaseStatus(pool: Pool): Promise<DatabaseStatus> {
  try {
    const expected = await readMigrations();
    const ledger = await pool.query<Engine & { present: boolean }>(
      `SELECT to_regclass('lucid_memory.schema_migrations') IS NOT NULL AS present, ${engineFields}`,
    );
    if (!supportedEngine(ledger.rows[0])) return "incompatible";
    if (!ledger.rows[0]?.present) return "unmigrated";
    const { rows } = await pool.query<Ledger>("SELECT version, checksum FROM lucid_memory.schema_migrations ORDER BY version");
    if (!validPrefix(rows, expected)) return "incompatible";
    if (rows.length !== expected.length) return "unmigrated";
    const { rows: capability } = await pool.query<{ usable: boolean }>(
      `SELECT current_setting('transaction_read_only') = 'off' AND has_schema_privilege('lucid_memory', 'USAGE') AND
             has_table_privilege('lucid_memory.memories', 'SELECT') AND
             has_table_privilege('lucid_memory.memories', 'INSERT') AND
             has_table_privilege('lucid_memory.memories', 'UPDATE') AND
             has_table_privilege('lucid_memory.memory_revisions', 'SELECT') AND
             has_table_privilege('lucid_memory.memory_revisions', 'INSERT') AND
             has_table_privilege('lucid_memory.memory_revisions', 'UPDATE') AND
             has_table_privilege('lucid_memory.memory_revisions', 'DELETE') AND
             has_table_privilege('lucid_memory.add_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.add_receipts', 'INSERT') AND
             has_table_privilege('lucid_memory.consolidation_decisions', 'SELECT') AND
             has_table_privilege('lucid_memory.consolidation_decisions', 'INSERT') AND
             has_table_privilege('lucid_memory.retention_batches', 'SELECT') AND
             has_table_privilege('lucid_memory.retention_batches', 'INSERT') AND
             has_table_privilege('lucid_memory.evidence_withdrawals', 'SELECT') AND
             has_table_privilege('lucid_memory.evidence_withdrawals', 'INSERT') AND
             has_table_privilege('lucid_memory.history_holds', 'SELECT') AND
             has_table_privilege('lucid_memory.history_holds', 'INSERT') AND
             has_table_privilege('lucid_memory.history_holds', 'UPDATE') AND
             has_table_privilege('lucid_memory.history_hold_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.history_hold_receipts', 'INSERT') AND
             has_table_privilege('lucid_memory.memory_erase_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.memory_erase_receipts', 'INSERT') AND
             has_table_privilege('lucid_memory.history_prune_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.history_prune_receipts', 'INSERT') AND
             has_table_privilege('lucid_memory.assistant_keys', 'SELECT') AND
             has_table_privilege('lucid_memory.assistant_keys', 'INSERT') AND
             has_table_privilege('lucid_memory.assistant_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.assistant_receipts', 'INSERT') AND
             has_table_privilege('lucid_memory.lexical_recall_receipts', 'INSERT') AND
             has_column_privilege('lucid_memory.lexical_recall_receipts', 'request_id', 'INSERT') AND
             has_column_privilege('lucid_memory.lexical_recall_receipts', 'workspace_id', 'INSERT') AND
             has_column_privilege('lucid_memory.lexical_recall_receipts', 'user_id', 'INSERT') AND
             has_column_privilege('lucid_memory.lexical_recall_receipts', 'principal_id', 'INSERT') AND
             has_column_privilege('lucid_memory.lexical_recall_receipts', 'occurred_at', 'INSERT') AND
             has_column_privilege('lucid_memory.lexical_recall_receipts', 'revision_ids', 'INSERT') AND
             has_function_privilege('lucid_memory.valid_history_prune_audit_effects(jsonb)', 'EXECUTE') AND
             has_table_privilege('lucid_memory.withdrawal_audit_events', 'SELECT') AND
             has_table_privilege('lucid_memory.withdrawal_audit_events', 'INSERT') AND
             has_function_privilege('lucid_memory.valid_retention_audit_effects(jsonb)', 'EXECUTE') AS usable
    `);
    if (!capability[0]?.usable) return "unavailable";
    await pool.query(`SELECT id, workspace_id, user_id, text, metadata, source_ref, edit_revision, created_at, updated_at, deleted_at, search_vector,
                             evidence_refs, embedding_revision, embedding_identity, embedding, history_at, history_tracked, history_cutoff
                      FROM lucid_memory.memories LIMIT 0`);
    await pool.query(`SELECT workspace_id, user_id, memory_id, position, revision, text, metadata, updated_at,
                             evidence_refs, change_reason, consolidated_from_id, consolidated_from_revision,
                             history_from, history_until, history_source_ref, history_expires_at
                      FROM lucid_memory.memory_revisions LIMIT 0`);
    await pool.query(`SELECT workspace_id, user_id, idempotency_key, fingerprint, memory_id, created_at
                      FROM lucid_memory.add_receipts LIMIT 0`);
    await pool.query(`SELECT workspace_id, user_id, keep_id, remove_id, reviewed_keep_revision,
                      reviewed_remove_revision, decision, keep_revision FROM lucid_memory.consolidation_decisions LIMIT 0`);
    await pool.query("SELECT workspace_id, user_id, batch FROM lucid_memory.retention_batches LIMIT 0");
    await pool.query(`SELECT workspace_id, user_id, evidence_hash, review_hash, deleted_ids, kept_ids, principal_id, actor, audit_sequence
                      FROM lucid_memory.evidence_withdrawals LIMIT 0`);
    await pool.query("SELECT workspace_id, user_id, held FROM lucid_memory.history_holds LIMIT 0");
    await pool.query("SELECT workspace_id, user_id, key_hash, held FROM lucid_memory.history_hold_receipts LIMIT 0");
    await pool.query("SELECT workspace_id, user_id, key_hash, memory_id, revision FROM lucid_memory.memory_erase_receipts LIMIT 0");
    await pool.query("SELECT workspace_id, user_id, key_hash, pruned_count FROM lucid_memory.history_prune_receipts LIMIT 0");
    await pool.query(`SELECT workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
                             approval_digest, effects, previous_hash, event_hash FROM lucid_memory.withdrawal_audit_events LIMIT 0`);
    await pool.query("SELECT workspace_id, user_id, namespace, key, memory_id FROM lucid_memory.assistant_keys LIMIT 0");
    await pool.query(`SELECT workspace_id, user_id, request_key_hash, fingerprint, namespace, principal_id, actor,
                             outcome, memory_id, revision, sequence FROM lucid_memory.assistant_receipts LIMIT 0`);
    return "ready";
  } catch {
    return "unavailable";
  }
}
