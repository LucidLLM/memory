import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";

const schemaVersion = 1;
let migration: Promise<{ sql: string; checksum: string }> | undefined;

function readMigration() {
  migration ??= readFile(new URL("./migrations/001_memory.sql", import.meta.url), "utf8").then((sql) => ({
    sql, checksum: createHash("sha256").update(sql, "utf8").digest("hex"),
  }));
  return migration;
}

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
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
  const { sql, checksum } = await readMigration();
  await transaction(pool, async (client) => {
    const { rows: engines } = await client.query<Engine>(`SELECT ${engineFields}`);
    if (!supportedEngine(engines[0])) throw new Error("PostgreSQL 16 with UTF-8 encoding is required.");
    await client.query("SELECT pg_advisory_xact_lock(806501, 1)");
    await client.query("CREATE SCHEMA IF NOT EXISTS lucid_memory");
    await client.query(`CREATE TABLE IF NOT EXISTS lucid_memory.schema_migrations (
      version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<Ledger>("SELECT version, checksum FROM lucid_memory.schema_migrations ORDER BY version");
    if (rows.length === 0) {
      await client.query(sql);
      await client.query("INSERT INTO lucid_memory.schema_migrations (version, checksum) VALUES ($1, $2)", [schemaVersion, checksum]);
    } else if (rows.length !== 1 || rows[0]?.version !== schemaVersion || rows[0].checksum !== checksum) {
      throw new Error("Unsupported migration ledger.");
    }
  });
}

export type DatabaseStatus = "ready" | "unmigrated" | "incompatible" | "unavailable";

export async function databaseStatus(pool: Pool): Promise<DatabaseStatus> {
  try {
    const { checksum } = await readMigration();
    const ledger = await pool.query<Engine & { present: boolean }>(
      `SELECT to_regclass('lucid_memory.schema_migrations') IS NOT NULL AS present, ${engineFields}`,
    );
    if (!supportedEngine(ledger.rows[0])) return "incompatible";
    if (!ledger.rows[0]?.present) return "unmigrated";
    const { rows } = await pool.query<Ledger>("SELECT version, checksum FROM lucid_memory.schema_migrations ORDER BY version");
    if (rows.length !== 1 || rows[0]?.version !== schemaVersion || rows[0].checksum !== checksum) return "incompatible";
    const { rows: capability } = await pool.query<{ usable: boolean }>(`
      SELECT has_schema_privilege('lucid_memory', 'USAGE') AND
             has_table_privilege('lucid_memory.memories', 'SELECT') AND
             has_table_privilege('lucid_memory.memories', 'INSERT') AND
             has_table_privilege('lucid_memory.memories', 'UPDATE') AND
             has_table_privilege('lucid_memory.add_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.add_receipts', 'INSERT') AS usable
    `);
    if (!capability[0]?.usable) return "unavailable";
    await pool.query(`SELECT id, workspace_id, user_id, text, metadata, created_at, updated_at, deleted_at, search_vector
                      FROM lucid_memory.memories LIMIT 0`);
    await pool.query(`SELECT workspace_id, user_id, idempotency_key, fingerprint, memory_id, created_at
                      FROM lucid_memory.add_receipts LIMIT 0`);
    return "ready";
  } catch {
    return "unavailable";
  }
}
