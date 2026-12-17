import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { addFingerprint } from "@lucidllm/memory-core";
import { databaseStatus, migrate } from "@lucidllm/memory-server";
import { transaction } from "../packages/server/dist/database.js";
import { MemoryStore } from "../packages/server/dist/storage.js";

const begin = "BEGIN ISOLATION LEVEL READ COMMITTED";
const engineFields = "current_setting('server_version_num')::integer AS version, current_setting('server_encoding') AS encoding";
const statusProbe = "SELECT to_regclass('lucid_memory.schema_migrations') IS NOT NULL AS present, " + engineFields;
const migrationProbe = "SELECT " + engineFields;
const ledgerProbe = "SELECT version, checksum FROM lucid_memory.schema_migrations ORDER BY version";
const incompatibleEngine = "PostgreSQL 16 with UTF-8 encoding is required.";
const rejectedEngines = [
  { name: "PostgreSQL 15", rows: [{ version: 159_999, encoding: "UTF8" }] },
  { name: "PostgreSQL 17", rows: [{ version: 170_000, encoding: "UTF8" }] },
  { name: "PostgreSQL 16 with LATIN1", rows: [{ version: 160_000, encoding: "LATIN1" }] },
  { name: "a missing engine row", rows: [] },
];

function checkout({ rollbackFailure, respond = () => undefined } = {}) {
  const client = new EventEmitter();
  const commands = [];
  const releases = [];
  client.query = async (command, values) => {
    commands.push(command);
    if (command === "ROLLBACK" && rollbackFailure) throw rollbackFailure;
    return respond(command, values);
  };
  client.release = (discard) => releases.push(discard);
  return { client, pool: { connect: async () => client }, commands, releases };
}

test("transaction commits and detaches only its listener", async () => {
  const { client, pool, commands, releases } = checkout();
  const externalListener = () => {};
  client.on("error", externalListener);
  assert.equal(await transaction(pool, async (checkedOut) => {
    assert.equal(checkedOut, client);
    return "committed";
  }), "committed");
  assert.deepEqual(commands, [begin, "COMMIT"]);
  assert.deepEqual(releases, [false]);
  assert.deepEqual(client.listeners("error"), [externalListener], "Checkout restores the original listeners");
});

for (const { name, rejectsCommit, finalCommands } of [
  {
    name: "transaction returns the acknowledged COMMIT outcome and discards a connection that emits an error",
    rejectsCommit: false,
    finalCommands: [begin, "COMMIT"],
  },
  {
    name: "transaction preserves a rejected COMMIT error and discards a connection that emits an error",
    rejectsCommit: true,
    finalCommands: [begin, "COMMIT", "ROLLBACK"],
  },
]) {
  test(name, { timeout: 2_000 }, async () => {
    const submitted = Promise.withResolvers();
    const acknowledgement = Promise.withResolvers();
    const { client, pool, commands, releases } = checkout({
      respond(command) {
        if (command === "COMMIT") {
          submitted.resolve(true);
          return acknowledgement.promise;
        }
      },
    });
    const received = [];
    const externalListener = (failure) => received.push(failure);
    client.on("error", externalListener);
    const outcome = { receipt: "synthetic-receipt" };
    const commitFailure = new Error("synthetic COMMIT rejection");
    const connectionFailure = new Error("synthetic connection error during COMMIT");
    const completed = transaction(pool, async () => outcome).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    try {
      assert.equal(await Promise.race([submitted.promise, completed.then(() => false)]), true,
        "COMMIT must be submitted before the transaction settles");
      assert.deepEqual(commands, [begin, "COMMIT"]);
      assert.deepEqual(releases, [], "The checkout stays active while COMMIT is pending");
      // Keep the event in the same turn so it reaches the checkout before the await resumes.
      if (rejectsCommit) acknowledgement.reject(commitFailure);
      else acknowledgement.resolve();
      client.emit("error", connectionFailure);
    } finally {
      acknowledgement.resolve();
    }
    const result = await completed;
    if (rejectsCommit) assert.equal(result.error, commitFailure);
    else assert.equal(result.value, outcome);
    assert.deepEqual(commands, finalCommands);
    assert.equal(received.length, 1);
    assert.equal(received[0], connectionFailure);
    assert.deepEqual(client.listeners("error"), [externalListener], "Checkout restores the original listeners");
    assert.deepEqual(releases, [true], "A connection error at COMMIT discards the checkout");
  });
}

test("transaction handles repeated connection errors while checked out", { timeout: 2_000 }, async () => {
  const { client, pool, commands, releases } = checkout();
  const started = Promise.withResolvers();
  const work = Promise.withResolvers();
  const original = new Error("synthetic interrupted work");
  const active = transaction(pool, () => {
    started.resolve();
    return work.promise;
  });
  const failed = assert.rejects(active, (failure) => failure === original);
  await started.promise;
  let handled = true;
  try {
    client.emit("error", new Error("synthetic connection loss"));
    client.emit("error", new Error("synthetic connection end"));
  } catch {
    handled = false;
  } finally {
    work.reject(original);
  }
  await failed;
  assert.deepEqual(commands, [begin, "ROLLBACK"]);
  assert.equal(handled, true, "Active checkout handles repeated connection errors");
  assert.deepEqual(releases, [true], "A connection error discards the checkout after rollback");
});

for (const { name, rollbackFailure, discard } of [
  { name: "transaction reuses a client after rolling back an ordinary failure", discard: false },
  { name: "transaction discards a client when rollback fails", rollbackFailure: new Error("synthetic rollback failure"), discard: true },
]) {
  test(name, async () => {
    const { pool, commands, releases } = checkout({ rollbackFailure });
    const original = new Error("synthetic work failure");
    await assert.rejects(transaction(pool, async () => { throw original; }), (failure) => failure === original);
    assert.deepEqual(commands, [begin, "ROLLBACK"]);
    assert.deepEqual(releases, [discard]);
  });
}

test("database status checks the PostgreSQL engine before reading migration rows", async () => {
  const cases = [
    ...rejectedEngines.map((engine) => ({ ...engine, expected: "incompatible" })),
    { name: "the lower PostgreSQL 16 boundary", rows: [{ version: 160_000, encoding: "UTF8" }], expected: "unmigrated" },
    { name: "the upper PostgreSQL 16 boundary", rows: [{ version: 169_999, encoding: "UTF8" }], expected: "unmigrated" },
  ];
  for (const { name, rows, expected } of cases) {
    const commands = [];
    const pool = {
      query: async (command) => {
        commands.push(command);
        assert.equal(command, statusProbe);
        return { rows: rows.map((engine) => ({ ...engine, present: false })) };
      },
    };
    assert.equal(await databaseStatus(pool), expected, `Status must report ${expected} for ${name}`);
    assert.deepEqual(commands, [statusProbe], `Status must stop after its first probe for ${name}`);
  }
});

test("migration rolls back unsupported PostgreSQL engines before changing the database", async () => {
  for (const { name, rows } of rejectedEngines) {
    const fixture = checkout({
      respond: (command) => {
        if (command === migrationProbe) return { rows };
        if (command === begin || command === "ROLLBACK") return;
        throw new Error(`Unexpected migration query: ${command}`);
      },
    });
    const listener = () => {};
    fixture.client.on("error", listener);
    const rejection = await migrate(fixture.pool).then(() => undefined, (error) => error);
    assert.equal(rejection?.message, incompatibleEngine, `Migration must reject ${name} before changing the database`);
    assert.deepEqual(fixture.commands, [begin, migrationProbe, "ROLLBACK"]);
    assert.deepEqual(fixture.releases, [false]);
    assert.deepEqual(fixture.client.listeners("error"), [listener]);
  }
});

async function installedMigrations() {
  const migrations = new URL("../packages/server/migrations/", import.meta.url);
  const files = (await readdir(migrations)).filter((file) => file.endsWith(".sql")).sort();
  return Promise.all(files.map(async (file) => {
    const sql = await readFile(new URL(file, migrations), "utf8");
    return { sql, version: Number(file.split("_")[0]), checksum: createHash("sha256").update(sql).digest("hex") };
  }));
}

test("database status checks the migration ledger and read capability on supported PostgreSQL", async () => {
  const ledger = (await installedMigrations()).map(({ version, checksum }) => ({ version, checksum }));
  assert.ok(ledger.length > 1);
  const [first] = ledger;
  const cases = [
    { name: "wrong version", rows: [{ ...first, version: first.version + 1 }], expected: "incompatible", probes: 2 },
    { name: "wrong checksum", rows: [{ ...first, checksum: "f".repeat(64) }], expected: "incompatible", probes: 2 },
    { name: "valid prefix", rows: [first], expected: "unmigrated", probes: 2 },
    { name: "read-only session", rows: ledger, usable: false, expected: "unavailable", probes: 3 },
    { name: "writable session", rows: ledger, usable: true, expected: "ready", probes: 16 },
  ];
  for (const { name, rows, usable, expected, probes } of cases) {
    const planned = [
      [statusProbe, [{ present: true, version: 160_000, encoding: "UTF8" }]],
      [ledgerProbe, rows],
      [/^SELECT current_setting\('transaction_read_only'\) = 'off'/, [{ usable }]],
      [/FROM lucid_memory\.memories LIMIT 0$/, []],
      [/FROM lucid_memory\.memory_revisions LIMIT 0$/, []],
      [/FROM lucid_memory\.add_receipts LIMIT 0$/, []],
      [/FROM lucid_memory\.consolidation_decisions LIMIT 0$/, []],
      [/FROM lucid_memory\.retention_batches LIMIT 0$/, []],
      [/FROM lucid_memory\.evidence_withdrawals LIMIT 0$/, []],
      [/FROM lucid_memory\.history_holds LIMIT 0$/, []],
      [/FROM lucid_memory\.history_hold_receipts LIMIT 0$/, []],
      [/FROM lucid_memory\.memory_erase_receipts LIMIT 0$/, []],
      [/FROM lucid_memory\.history_prune_receipts LIMIT 0$/, []],
      [/FROM lucid_memory\.withdrawal_audit_events LIMIT 0$/, []],
      [/FROM lucid_memory\.assistant_keys LIMIT 0$/, []],
      [/FROM lucid_memory\.assistant_receipts LIMIT 0$/, []],
    ].slice(0, probes);
    const commands = [];
    const pool = {
      query: async (command) => {
        const [query, result] = planned[commands.length] ?? [];
        commands.push(command);
        if (query === undefined) throw new Error(`Unexpected status query: ${command}`);
        return { rows: result };
      },
    };
    assert.equal(await databaseStatus(pool), expected, `Status must report ${expected} for ${name}`);
    assert.equal(commands.length, planned.length, `Probe count for ${name}`);
    for (const [index, [query]] of planned.entries()) {
      if (typeof query === "string") assert.equal(commands[index], query);
      else assert.match(commands[index], query);
    }
  }
});

test("migration applies only the next revision on supported PostgreSQL", async () => {
  const migrations = await installedMigrations();
  const pending = migrations.pop();
  assert.ok(pending && migrations.length > 0);
  const ledger = migrations.map(({ version, checksum }) => ({ version, checksum }));
  const insert = "INSERT INTO lucid_memory.schema_migrations (version, checksum) VALUES ($1, $2)";
  const fixture = checkout({
    respond: (command, values) => {
      if (command === migrationProbe) return { rows: [{ version: 160_000, encoding: "UTF8" }] };
      if (command === ledgerProbe) return { rows: ledger };
      if (command === insert) assert.deepEqual(values, [pending.version, pending.checksum]);
    },
  });
  await migrate(fixture.pool);
  assert.equal(fixture.commands.length, 9);
  assert.deepEqual(fixture.commands.slice(0, 4), [
    begin, migrationProbe, "SELECT pg_advisory_xact_lock(806501, 1)", "CREATE SCHEMA IF NOT EXISTS lucid_memory",
  ]);
  assert.match(fixture.commands[4], /^CREATE TABLE IF NOT EXISTS lucid_memory\.schema_migrations \(/);
  assert.deepEqual(fixture.commands.slice(5), [ledgerProbe, pending.sql, insert, "COMMIT"]);
  assert.deepEqual(fixture.releases, [false]);
});

test("migration rolls back a checksum mismatch before applying a pending revision", async () => {
  const [first, pending] = await installedMigrations();
  assert.ok(first && pending);
  const checksum = "f".repeat(64);
  assert.notEqual(checksum, first.checksum);
  const fixture = checkout({
    respond: (command) => {
      if (command === migrationProbe) return { rows: [{ version: 160_000, encoding: "UTF8" }] };
      if (command === ledgerProbe) return { rows: [{ version: first.version, checksum }] };
      if (command === pending.sql) throw new Error("Unexpected attempt to apply the first pending migration.");
    },
  });
  const listener = () => {};
  fixture.client.on("error", listener);
  const rejection = await migrate(fixture.pool).then(() => undefined, (error) => error);
  assert.equal(rejection?.message, "Unsupported migration ledger.",
    "Migration must reject a stored checksum mismatch before applying a pending revision");
  assert.equal(fixture.commands.length, 7);
  assert.deepEqual(fixture.commands.slice(0, 4), [
    begin, migrationProbe, "SELECT pg_advisory_xact_lock(806501, 1)", "CREATE SCHEMA IF NOT EXISTS lucid_memory",
  ]);
  assert.match(fixture.commands[4], /^CREATE TABLE IF NOT EXISTS lucid_memory\.schema_migrations \(/);
  assert.deepEqual(fixture.commands.slice(5), [ledgerProbe, "ROLLBACK"]);
  assert.deepEqual(fixture.releases, [false]);
  assert.deepEqual(fixture.client.listeners("error"), [listener]);
});

test("create rolls back when the conflicting scoped receipt is missing", async () => {
  const scope = { workspace: "fixture-missing-receipt-workspace", user: "fixture-missing-receipt-user" };
  const key = "fixture-missing-receipt-key";
  const input = { user_id: scope.user, text: "Synthetic missing receipt" };
  const normalize = (sql) => sql.trim().replace(/\s+/g, " ");
  const insertReceipt = "INSERT INTO lucid_memory.add_receipts " +
    "(workspace_id, user_id, idempotency_key, fingerprint, memory_id, created_at) " +
    "VALUES ($1, $2, $3, $4, $5, transaction_timestamp()) " +
    "ON CONFLICT (workspace_id, user_id, idempotency_key) DO NOTHING RETURNING memory_id, created_at, fingerprint";
  const readReceipt = "SELECT memory_id, created_at, fingerprint FROM lucid_memory.add_receipts " +
    "WHERE workspace_id = $1 AND user_id = $2 AND idempotency_key = $3";
  const parameters = [];
  const { client, pool, commands, releases } = checkout({
    respond(command, values) {
      const statement = normalize(command);
      if (statement === insertReceipt || statement === readReceipt) {
        parameters.push(values);
        return { rows: [] };
      }
    },
  });
  const listener = () => {};
  client.on("error", listener);

  await assert.rejects(new MemoryStore(pool).add(scope, "fixture-create-principal", key, input),
    { name: "Error", message: "The conflicting receipt was unavailable." },
    "Missing receipt must reject instead of reporting an ordinary conflict");
  assert.deepEqual(commands.map(normalize), [begin, insertReceipt, readReceipt, "ROLLBACK"]);
  assert.equal(parameters[0].length, 5);
  assert.deepEqual(parameters[0].slice(0, 4), [scope.workspace, scope.user, key, addFingerprint(input)]);
  assert.match(parameters[0][4], /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  assert.deepEqual(parameters[1], [scope.workspace, scope.user, key]);
  assert.deepEqual(releases, [false]);
  assert.deepEqual(client.listeners("error"), [listener]);
});

test("create rejects withdrawn evidence and still honors the scoped create receipt", async () => {
  const scope = { workspace: "fixture-evidence-workspace", user: "fixture-evidence-user" };
  const key = "fixture-evidence-create";
  const input = { user_id: scope.user, text: "Synthetic evidence", evidence_refs: ["Fixture.Exact", "Fixture.Independent"] };
  const created = new Date("2026-01-02T03:04:05.000Z");
  const prior = {
    memory_id: "4c57392a-6398-4799-abe3-613ff6fb606d", created_at: created, fingerprint: addFingerprint(input),
  };
  const scopeValues = [scope.workspace, scope.user];
  const lock = "SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended($1, 0))";
  const lookup = "SELECT 1 FROM lucid_memory.evidence_withdrawals " +
    "WHERE workspace_id = $1 AND user_id = $2 AND evidence_hash = ANY($3::text[]) LIMIT 1";
  const read = "SELECT memory_id, created_at, fingerprint FROM lucid_memory.add_receipts " +
    "WHERE workspace_id = $1 AND user_id = $2 AND idempotency_key = $3";

  for (const { name, revoked, rows, expected } of [
    { name: "an active evidence ID", revoked: false },
    { name: "a revoked ID on a fresh create", revoked: true, rows: [], expected: "evidence_revoked" },
    { name: "a retry of the original create", revoked: true, rows: [prior],
      expected: { id: prior.memory_id, created_at: created.toISOString() } },
    { name: "a key reused with different evidence", revoked: true,
      rows: [{ ...prior, fingerprint: addFingerprint({ ...input, evidence_refs: ["Fixture.Other"] }) }] },
  ]) {
    let insertedId;
    const { pool, commands, releases } = checkout({
      respond(command, values) {
        const statement = command.trim().replace(/\s+/g, " ");
        if (statement === lock) {
          assert.deepEqual(values, [JSON.stringify(["memory-evidence-withdrawal", ...scopeValues])]);
        } else if (statement === lookup) {
          assert.deepEqual(values, [...scopeValues, input.evidence_refs.map((ref) =>
            createHash("sha256").update(ref).digest("hex"))]);
          return { rowCount: Number(revoked) };
        } else if (statement === read) {
          assert.deepEqual(values, [...scopeValues, key]);
          return { rows };
        } else if (statement.startsWith("INSERT INTO lucid_memory.add_receipts ")) {
          assert.ok(!revoked, name);
          assert.deepEqual(values.slice(0, 4), [...scopeValues, key, prior.fingerprint]);
          insertedId = values[4];
          assert.match(insertedId, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
          return { rows: [{ ...prior, memory_id: insertedId }] };
        } else if (statement.startsWith("INSERT INTO lucid_memory.memories ")) {
          assert.ok(!revoked, name);
          assert.deepEqual(values, [...scopeValues, insertedId, input.text, "{}", null, created, input.evidence_refs, false]);
          return { rowCount: 1 };
        } else if (statement.startsWith("SELECT pg_catalog.pg_advisory_xact_lock(")) {
          assert.deepEqual(values, scopeValues);
        } else if (statement.startsWith("SELECT event.sequence::text")) {
          assert.deepEqual(values, scopeValues);
          return { rows: [] };
        } else if (statement.startsWith("INSERT INTO lucid_memory.withdrawal_audit_events ")) {
          const previousHash = "0".repeat(64);
          const effects = [[insertedId, insertedId]];
          const occurredAt = created.toISOString();
          const eventHash = createHash("sha256").update(JSON.stringify([
            "lucid-memory-audit", 2, "memory.created", ...scopeValues, "1", previousHash, occurredAt,
            "fixture-create-principal", null, effects,
          ])).digest("hex");
          assert.deepEqual(values, [
            ...scopeValues, "1", 2, "memory.created", occurredAt, "fixture-create-principal",
            null, JSON.stringify(effects), previousHash, eventHash,
          ]);
          return { rowCount: 1 };
        }
      },
    });

    const result = await new MemoryStore(pool).add(scope, "fixture-create-principal", key, input);
    assert.deepEqual(result, revoked ? expected : { id: insertedId, created_at: created.toISOString() }, name);
    const statements = commands.map((command) => command.trim().replace(/\s+/g, " "));
    assert.deepEqual(statements.slice(0, 3), [begin, lock, lookup], name);
    if (revoked) assert.deepEqual(statements.slice(3), [read, "COMMIT"], name);
    else {
      assert.equal(statements.length, 9, name);
      assert.match(statements[3], /^INSERT INTO lucid_memory\.add_receipts /, name);
      assert.match(statements[4], /^INSERT INTO lucid_memory\.memories /, name);
      assert.match(statements[5], /^SELECT pg_catalog\.pg_advisory_xact_lock\(/, name);
      assert.match(statements[6], /^SELECT event\.sequence::text/, name);
      assert.match(statements[7], /^INSERT INTO lucid_memory\.withdrawal_audit_events /, name);
      assert.equal(statements[8], "COMMIT", name);
    }
    assert.deepEqual(releases, [false], name);
  }
});

test("assistant create validates a snapshot, rechecks authority and rolls back incomplete writes", async () => {
  const authority = { role: "assistant_writer", workspace: "fixture", id: "review-host", user: "owner", namespace: "preferences" };
  const request = {
    user_id: authority.user, namespace: authority.namespace, key: "a82c7541-91c2-423d-9355-c985f6523d62",
    actor: "reviewer", expires_at: "2026-12-16T12:01:00.000Z", action: "put", expected: "absent", text: "Synthetic review",
  };
  const target = { id: request.key, revision: request.key };
  const { text, ...withoutText } = request;
  const deletion = { ...withoutText, action: "delete", expected: target };
  const key = "request-1";
  const noDatabase = new MemoryStore({ connect: assert.fail });
  const validate = (principal, body, token = key) => noDatabase.applyAssistantWrite(() => principal, token, body);
  assert.equal(await validate(undefined, null), "unauthenticated");
  assert.equal(await validate({ ...authority, role: "admin" }, null), "forbidden");
  assert.equal(await validate(authority, { ...request, workspace: authority.workspace }), "validation_error");
  assert.equal(await validate(authority, request, " "), "validation_error");
  for (const change of [{ user_id: "sibling" }, { namespace: "other" }]) {
    assert.equal(await validate(authority, { ...request, ...change }), "forbidden");
  }

  const stamp = new Date("2026-12-16T12:00:00.000Z");
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const fingerprint = digest("lucid-memory:assistant:v1\0" + JSON.stringify(request, Object.keys(request).sort()));
  const replay = { outcome: "created", ...target, sequence: "12" };
  const prior = { principal_id: authority.id, namespace: authority.namespace, fingerprint, ...replay };
  async function run({ body = { ...request }, previous, afterLock = authority, suppress, expire, revoked = false, taken = false } = {}) {
    let current = authority;
    let wrote = false;
    const { pool, commands } = checkout({ respond(sql, values) {
      if (sql.includes("hashtextextended")) current = afterLock;
      if (sql.includes("FROM lucid_memory.assistant_receipts")) {
        assert.deepEqual(values, [authority.workspace, authority.user, digest(key)]);
        return { rows: previous ? [previous] : [] };
      }
      if (sql.includes("SELECT stamp")) return { rows: expire && wrote ? [] : [{ stamp }] };
      if (sql.includes("FROM lucid_memory.assistant_keys")) return { rowCount: Number(taken) };
      if (sql.includes("SELECT event.sequence")) return { rows: [] };
      if (sql.includes("INSERT INTO lucid_memory.memories")) assert.equal(values[3], text);
      if (sql.includes("INSERT INTO lucid_memory.assistant_receipts")) {
        assert.equal(values[3], fingerprint);
        wrote = true;
        if (revoked) current = undefined;
      }
      if (sql.includes("INSERT INTO")) return { rowCount: sql.includes(`INSERT INTO lucid_memory.${suppress}`) ? 0 : 1 };
    } });
    const pending = new MemoryStore(pool).applyAssistantWrite(() => current, key, body);
    body.text = "Changed after validation";
    try {
      return await pending;
    } finally {
      assert.equal(commands.at(-1), suppress || expire || revoked || afterLock !== authority ? "ROLLBACK" : "COMMIT");
    }
  }

  for (const change of [{ role: "write" }, { workspace: "other" }, { id: "other" }, { user: "other" }, { namespace: "other" }]) {
    assert.equal(await run({ afterLock: { ...authority, ...change } }), "forbidden");
  }
  assert.equal(await run({ revoked: true }), "unauthenticated");
  assert.equal(await run({ expire: true }), "review_expired");
  assert.equal(await run({ taken: true }), "key_taken");
  assert.equal(await validate(authority, { ...deletion, expected: "absent" }), "validation_error");
  assert.equal(await validate(authority, { ...deletion, text }), "validation_error");
  assert.equal(await validate(authority, { ...request, expected: { id: "invalid", revision: target.revision } }), "validation_error");
  assert.deepEqual(await run({ previous: prior }), replay);
  assert.equal(await run({ previous: { ...prior, fingerprint: "0".repeat(64) } }), "idempotency_conflict");
  for (const change of [{ principal_id: "other" }, { namespace: "other" }]) {
    assert.equal(await run({ previous: { ...prior, ...change } }), "forbidden");
  }
  for (const suppress of ["memories", "assistant_keys", "assistant_receipts"]) {
    await assert.rejects(run({ suppress }), /could not be stored/);
  }
  const result = await run();
  assert.deepEqual(result, { outcome: "created", id: result.id, revision: result.id, sequence: "1" });
});

test("assistant correction snapshots the guard and rolls back a lost or unrotated update", async () => {
  const authority = { role: "assistant_writer", workspace: "fixture", id: "review-host", user: "owner", namespace: "preferences" };
  const id = "b7ad5ca7-3881-49a0-be1d-b1f7dd8257ae";
  const revision = "a82c7541-91c2-423d-9355-c985f6523d62";
  const stamp = new Date("2026-12-16T12:00:00.000Z");
  for (const fault of ["revoked", "expired", "lost", "unrotated"]) {
    let current = authority;
    let locked = false;
    const { pool, commands } = checkout({ respond(sql, values) {
      if (sql.includes("FROM lucid_memory.assistant_receipts")) return { rows: [] };
      if (sql.includes("SELECT stamp")) return { rows: locked && fault === "expired" ? [] : [{ stamp }] };
      if (sql.includes("FOR UPDATE OF m")) {
        assert.equal(values[4], id);
        locked = true;
        if (fault === "revoked") current = undefined;
        return { rows: [{ revision, sourced: false, unchanged: false }] };
      }
      if (sql.includes("FROM lucid_memory.history_holds")) return { rows: [{ held: true }] };
      if (sql.includes("UPDATE lucid_memory.memories")) {
        assert.equal(values[2], id);
        return { rows: fault === "lost" ? [] : [{ id, revision, retained: 1, created_at: stamp, updated_at: stamp }] };
      }
    } });
    const expected = { id: id.toUpperCase(), revision: revision.toUpperCase() };
    const pending = new MemoryStore(pool).applyAssistantWrite(() => current, "request-2", {
      user_id: authority.user, namespace: authority.namespace, key: id, actor: "reviewer",
      expires_at: "2026-12-16T12:01:00.000Z", action: "put", expected, text: "Synthetic update",
    });
    expected.id = revision;
    expected.revision = id;
    if (fault === "revoked") assert.equal(await pending, "unauthenticated");
    else if (fault === "expired") assert.equal(await pending, "review_expired");
    else await assert.rejects(pending, /correction could not be stored/);
    assert.equal(commands.at(-1), "ROLLBACK");
    assert.equal(commands.some((sql) => sql.includes("INSERT INTO lucid_memory.assistant_receipts")), false);
  }
});

test("assistant deletion rolls back a missing or mismatched tombstone", async () => {
  const authority = { role: "assistant_writer", workspace: "fixture", id: "review-host", user: "owner", namespace: "preferences" };
  const id = "b7ad5ca7-3881-49a0-be1d-b1f7dd8257ae";
  const revision = "a82c7541-91c2-423d-9355-c985f6523d62";
  const stamp = new Date("2026-12-16T12:00:00.000Z");
  for (const rows of [[], [{ id, live_revision: id, deleted_at: stamp }]]) {
    const { pool, commands } = checkout({ respond(sql, values) {
      if (sql.includes("FROM lucid_memory.assistant_receipts")) return { rows: [] };
      if (sql.includes("SELECT stamp")) return { rows: [{ stamp }] };
      if (sql.includes("FOR UPDATE OF m")) return { rows: [{ revision, sourced: true, unchanged: null }] };
      if (sql.includes("FROM lucid_memory.history_holds")) return { rows: [] };
      if (sql.includes("UPDATE lucid_memory.memories")) {
        assert.deepEqual(values, [authority.workspace, authority.user, [id]]);
        return { rows };
      }
      if (sql.includes("DELETE FROM lucid_memory.memory_revisions")) return { rows: [{ complete: true }] };
    } });
    await assert.rejects(new MemoryStore(pool).applyAssistantWrite(() => authority, "request-3", {
      user_id: authority.user, namespace: authority.namespace, key: id, actor: "reviewer",
      expires_at: "2026-12-16T12:01:00.000Z", action: "delete", expected: { id, revision },
    }), /deletion could not be stored/);
    assert.equal(commands.at(-1), "ROLLBACK");
    assert.equal(commands.some((sql) => sql.includes("INSERT INTO")), false);
  }
});
