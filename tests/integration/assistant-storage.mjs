import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import pg from "pg";
import { createMemoryClient } from "@lucidllm/memory";
import { addFingerprint } from "@lucidllm/memory-core";
import { createCredentialRegistry, createMemoryApp, databaseStatus, migrate } from "@lucidllm/memory-server";
import { add, byId, closeServer, createServiceFixture, listen, status } from "./service-fixture.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");

async function installSchema26(pool) {
  const directory = new URL("../../packages/server/migrations/", import.meta.url);
  const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort().slice(0, 26);
  assert.equal(files.at(-1), "026_lexical_recall_receipts.sql");
  await pool.query(`
    CREATE SCHEMA lucid_memory;
    CREATE TABLE lucid_memory.schema_migrations (
      version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  for (const [index, file] of files.entries()) {
    const sql = await readFile(new URL(file, directory), "utf8");
    await pool.query(sql);
    await pool.query("INSERT INTO lucid_memory.schema_migrations (version, checksum) VALUES ($1, $2)", [index + 1, digest(sql)]);
  }
}

export async function proveAssistantStorage(t) {
  const fixture = createServiceFixture();
  const { database, workspace, apiKey, workspaceBKey, cursorSecret, connectionString } = await fixture.initialize().catch(async (error) => {
    await fixture.close();
    throw error;
  });
  const asRole = (role) => new pg.Pool({ connectionString, options: `-c role=${role}`, max: 2 });
  const migrator = asRole("memory_migrator");
  const runtime = asRole("memory_runtime");
  t.after(async () => {
    await Promise.all([migrator.end(), runtime.end()]);
    await fixture.close();
  });
  await database.query(`
    CREATE ROLE memory_migrator;
    CREATE ROLE memory_runtime;
    DO $$ BEGIN
      EXECUTE format('GRANT CREATE ON DATABASE %I TO memory_migrator', current_database());
    END $$;
  `);
  await installSchema26(migrator);
  const grants = await readFile("ops/postgres/grant-runtime.sql", "utf8");
  await database.query(grants);
  const user = "fixture-owner";
  const text = "Synthetic legacy preference";
  const metadata = { namespace: "preferences", key: randomUUID() };
  const created = "2026-01-02T03:04:05.000Z";
  const legacy = [randomUUID(), randomUUID()];
  for (const id of legacy) {
    await runtime.query(`
      INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $6)
    `, [workspace, user, id, text, metadata, created]);
    await runtime.query(`
      INSERT INTO lucid_memory.add_receipts (workspace_id, user_id, idempotency_key, fingerprint, memory_id, created_at)
      VALUES ($1, $2, $3, $4, $3::text::uuid, $5)
    `, [workspace, user, id, addFingerprint({ user_id: user, text, metadata }), created]);
  }
  assert.equal(await databaseStatus(runtime), "unmigrated");
  // Fail the second CREATE after the first one ran, then retry the entire migration.
  await migrator.query("CREATE TABLE lucid_memory.assistant_receipts (fixture integer)");
  await assert.rejects(migrate(migrator), { code: "42P07" });
  assert.deepEqual((await migrator.query(`
    SELECT to_regclass('lucid_memory.assistant_keys') AS binding, max(version) AS version
    FROM lucid_memory.schema_migrations
  `)).rows, [{ binding: null, version: 26 }]);
  await migrator.query("DROP TABLE lucid_memory.assistant_receipts");
  await migrate(migrator);
  await migrate(migrator);
  assert.equal(await databaseStatus(runtime), "unavailable");
  await database.query(grants);
  assert.equal(await databaseStatus(runtime), "ready");
  for (const table of ["assistant_keys", "assistant_receipts"]) {
    assert.equal((await runtime.query(`SELECT * FROM lucid_memory.${table}`)).rowCount, 0);
    for (const permission of ["SELECT", "INSERT"]) {
      await migrator.query(`REVOKE ${permission} ON lucid_memory.${table} FROM memory_runtime`);
      assert.equal(await databaseStatus(runtime), "unavailable");
      await database.query(grants);
      assert.equal(await databaseStatus(runtime), "ready");
    }
    assert.equal((await runtime.query(`
      SELECT has_table_privilege($1, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS extra
    `, [`lucid_memory.${table}`])).rows[0].extra, false);
  }
  await migrator.query("ALTER TABLE lucid_memory.assistant_receipts RENAME actor TO missing_actor");
  assert.equal(await databaseStatus(runtime), "unavailable");
  await migrator.query("ALTER TABLE lucid_memory.assistant_receipts RENAME missing_actor TO actor");
  assert.equal(await databaseStatus(runtime), "ready");

  const base = await fixture.startScoped();
  for (const id of legacy) {
    assert.deepEqual(status(await add(base, apiKey, user, id, text, metadata), 201, "Receipt"), { id, created_at: created });
    assert.deepEqual(status(await byId(base, apiKey, user, id), 200, "Memory").metadata, metadata);
  }

  const scopes = [
    [workspace, user, "preferences"], [workspace, user, "settings"],
    [workspace, "sibling", "preferences"], ["fixture-workspace-b", user, "preferences"],
  ];
  const tokens = scopes.map(() => randomUUID());
  const credentialRegistry = createCredentialRegistry(scopes.map(([workspace_id, user_id, namespace], i) => ({
    key_sha256: digest(tokens[i]), principal_id: "review-host", workspace_id, user_id, namespace, role: "assistant_writer",
  })), cursorSecret);
  const resolver = createServer(createMemoryApp({ pool: runtime, credentialRegistry, cursorSecret }));
  const baseUrl = `http://127.0.0.1:${await listen(resolver)}`;
  t.after(() => closeServer(resolver));
  const resolve = (i, key = metadata.key) => createMemoryClient({ baseUrl, apiKey: tokens[i] }).resolveAssistantKey({
    userId: scopes[i][1], namespace: scopes[i][2], key,
  });
  // Duplicate metadata from before migration does not allocate a key.
  assert.deepEqual(await resolve(0), { state: "absent" });

  // Seed explicit bindings. Ordinary HTTP creates supply real scoped audit events.
  const create = async (key, subject) => status(await add(base, key, subject, randomUUID(), "Synthetic binding"), 201, "Receipt").id;
  const first = await create(apiKey, user);
  const second = await create(apiKey, user);
  const sibling = await create(apiKey, "sibling");
  const other = await create(workspaceBKey, user);
  const bind = (id, namespace = "preferences", key = metadata.key, owner = user, tenant = workspace) => runtime.query(`
    INSERT INTO lucid_memory.assistant_keys (workspace_id, user_id, namespace, key, memory_id)
    VALUES ($1, $2, $3, $4, $5)
  `, [tenant, owner, namespace, key, id]);
  await assert.rejects(bind(sibling), { code: "23503" });
  await assert.rejects(bind(other), { code: "23503" });
  await assert.rejects(bind(first, "Invalid"), { code: "23514" });
  await assert.rejects(bind(first, "preferences", "00000000-0000-0000-0000-000000000000"), { code: "23514" });
  await bind(first);
  await assert.rejects(bind(second), { code: "23505" });
  await assert.rejects(bind(first, "settings"), { code: "23505" });
  await bind(second, "settings");
  await bind(sibling, "preferences", metadata.key, "sibling");
  await bind(other, "preferences", metadata.key, user, "fixture-workspace-b");
  const ids = [first, second, sibling, other];
  for (const [i, id] of ids.entries()) {
    assert.deepEqual(await resolve(i), { state: "live", id, revision: id });
    assert.deepEqual(await resolve(i, randomUUID()), { state: "absent" });
  }
  const receipt = (id, sequence, requestKey, namespace = "preferences", owner = user, tenant = workspace) => runtime.query(`
    INSERT INTO lucid_memory.assistant_receipts
      (workspace_id, user_id, request_key_hash, fingerprint, namespace, principal_id, actor, outcome, memory_id, revision, sequence)
    VALUES ($1, $2, $3, $4, $5, 'legacy', 'reviewer-17', 'created', $6, $6, $7)
  `, [tenant, owner, digest(requestKey), digest("synthetic"), namespace, id, sequence]);
  await assert.rejects(receipt(first, 1, "one", "settings"), { code: "23503" });
  await assert.rejects(receipt(sibling, 2, "one", "preferences", "sibling"), { code: "23503" });
  await assert.rejects(receipt(other, 2, "one", "preferences", user, "fixture-workspace-b"), { code: "23503" });
  await receipt(first, 1, "one");
  await receipt(sibling, 1, "one", "preferences", "sibling");
  await receipt(other, 1, "one", "preferences", user, "fixture-workspace-b");
  await assert.rejects(receipt(second, 2, "one", "settings"), { code: "23505" });
  await assert.rejects(receipt(first, 1, "two"), { code: "23505" });
  await receipt(second, 2, "two", "settings");
  const updated = status(await byId(base, apiKey, user, first, "PATCH", {
    text: "Synthetic correction", if_revision: first,
  }), 200, "Memory");
  assert.notEqual(updated.revision, first);
  assert.deepEqual(await resolve(0), { state: "live", id: first, revision: updated.revision });
  status(await byId(base, apiKey, user, first, "DELETE"), 204);
  assert.deepEqual(await resolve(0), { state: "retired" });
  assert.deepEqual(await resolve(1), { state: "live", id: second, revision: second });
  assert.equal((await runtime.query("SELECT count(*)::int AS n FROM lucid_memory.withdrawal_audit_events")).rows[0].n, 6);
  await assert.rejects(bind(legacy[0]), { code: "23505" });
  const { rows } = await runtime.query(`
    SELECT memory_id, deleted_at IS NOT NULL AS retired
    FROM lucid_memory.assistant_keys
    JOIN lucid_memory.assistant_receipts USING (workspace_id, user_id, namespace, memory_id)
    JOIN lucid_memory.memories ON (memories.workspace_id, memories.user_id, memories.id) =
      (assistant_keys.workspace_id, assistant_keys.user_id, assistant_keys.memory_id)
    ORDER BY memory_id
  `);
  assert.deepEqual(rows, [first, second, sibling, other].sort().map((memory_id) => ({ memory_id, retired: memory_id === first })));
}
