import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createServer, request as openRequest } from "node:http";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { createMemoryApp, createReadinessMonitor } from "@lucidllm/memory-server";
import { closeServer, endpoint, listen, request, status, error } from "./integration/service-fixture.mjs";

async function migrationLedger() {
  const migrations = new URL("../packages/server/migrations/", import.meta.url);
  const files = (await readdir(migrations)).sort();
  return Promise.all(files.map(async (file, index) => ({
    version: index + 1,
    checksum: createHash("sha256").update(await readFile(new URL(file, migrations))).digest("hex"),
  })));
}

async function probeFixture(t) {
  const ledger = await migrationLedger();
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const started = [];
  const firstProbe = Promise.withResolvers();
  let closing = false;
  const pool = {
    query(sql) {
      if (sql.startsWith("SELECT to_regclass(")) {
        if (closing) return { rows: [] };
        const engine = Promise.withResolvers();
        started.push(engine);
        firstProbe.resolve();
        return engine.promise;
      }
      if (sql.startsWith("SELECT version, checksum")) return { rows: ledger };
      if (sql.startsWith("SELECT current_setting('transaction_read_only')")) return { rows: [{ usable: true }] };
      return { rows: [] };
    },
  };
  const monitor = createReadinessMonitor(pool);
  t.after(() => {
    closing = true;
    for (const probe of started) probe.resolve({ rows: [] });
    return monitor.stop();
  });
  return {
    monitor, started, firstProbe: firstProbe.promise,
    advance(delta) {
      elapsed += delta;
      t.mock.timers.tick(delta);
    },
    async finish(engine = { present: true, version: 160_016, encoding: "UTF8" }) {
      started.at(-1).resolve({ rows: [engine] });
      await nextTurn();
    },
  };
}

test("readiness waits for validation, expires from probe start and skips overlapping probes", async (t) => {
  const fixture = await probeFixture(t);
  const { monitor, started, firstProbe, advance, finish } = fixture;
  assert.equal(monitor.isReady(), false);
  const first = monitor.start();
  assert.equal(monitor.start(), first);
  await firstProbe;
  assert.equal(started.length, 1);
  assert.equal(monitor.isReady(), false);
  advance(4_000);
  await finish();
  await first;
  await monitor.start();
  assert.equal(started.length, 1, "Starting an active monitor leaves its refresh cadence unchanged.");
  assert.equal(monitor.isReady(), true);

  advance(1_000);
  await nextTurn();
  assert.equal(started.length, 2);
  advance(4_999);
  assert.equal(monitor.isReady(), true);
  advance(1);
  await nextTurn();
  assert.equal(monitor.isReady(), false, "The first success expires even while the second probe is stuck.");
  assert.equal(started.length, 2, "A scheduled tick does not overlap the held probe.");
  advance(5_000);
  await finish();
  assert.equal(monitor.isReady(), false, "A probe that took ten seconds cannot publish a fresh success.");

  advance(5_000);
  await nextTurn();
  assert.equal(started.length, 3);
  await finish({ present: false, version: 160_016, encoding: "UTF8" });
  assert.equal(monitor.isReady(), false);
  advance(5_000);
  await nextTurn();
  await finish();
  assert.equal(monitor.isReady(), true);
});

test("readiness invalidation discards an older probe and shutdown drains without publishing it", async (t) => {
  const { monitor, started, firstProbe, advance, finish } = await probeFixture(t);
  const first = monitor.start();
  await firstProbe;
  await finish();
  await first;

  advance(5_000);
  await nextTurn();
  assert.equal(started.length, 2);
  monitor.invalidate();
  assert.equal(monitor.isReady(), false);
  await finish();
  assert.equal(monitor.isReady(), false, "Success started before the fault cannot undo invalidation.");

  advance(5_000);
  await nextTurn();
  await finish();
  assert.equal(monitor.isReady(), true);
  advance(5_000);
  await nextTurn();
  assert.equal(started.length, 4);
  const stopped = monitor.stop();
  assert.equal(monitor.stop(), stopped);
  assert.equal(monitor.isReady(), false);
  let drained = false;
  void stopped.then(() => { drained = true; });
  advance(10_000);
  await nextTurn();
  assert.equal(drained, false);
  assert.equal(started.length, 4);
  await finish();
  await stopped;
  await monitor.start();
  advance(10_000);
  await nextTurn();
  assert.equal(started.length, 4);
  assert.equal(drained, true);
  assert.equal(monitor.isReady(), false);
});

test("monitored HTTP readiness and memory requests are SQL-free gates and invalidate on storage failure", { timeout: 7_000 }, async (t) => {
  const key = "synthetic-monitored-key";
  const queries = [];
  let ready = false;
  let accepting = true;
  let fault;
  let invalidations = 0;
  const pool = {
    async query(sql) {
      queries.push(sql);
      if (fault) throw fault.value;
      return { rows: [] };
    },
  };
  const readiness = {
    isReady: () => ready,
    invalidate() {
      invalidations += 1;
      ready = false;
    },
  };
  const app = createMemoryApp({ pool, readiness, accepting: () => accepting, cursorSecret: "synthetic-cursor-secret",
    principals: [{ key, workspace: "synthetic-workspace" }] });
  const receivedPartialBody = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const server = createServer((incoming, outgoing) => {
    app(incoming, outgoing);
    if (incoming.method === "POST") {
      incoming.once("data", receivedPartialBody.resolve);
      incoming.once("aborted", aborted.resolve);
    }
  });
  t.after(async () => { if (server.listening) await closeServer(server); });
  const base = `http://127.0.0.1:${await listen(server)}`;
  const list = (options = { key }) => request(base, endpoint + "?user_id=synthetic-user", options);
  const getReady = () => request(base, "/ready");
  status(await request(base, "/health"), 200, "Status");
  const headReady = await fetch(base + "/ready", { method: "HEAD" });
  assert.equal(headReady.status, 404);
  assert.equal(await headReady.text(), "");
  error(await list({}), 401, "unauthenticated");
  error(await getReady(), 503, "unavailable");
  error(await list(), 503, "unavailable");
  assert.deepEqual(queries, []);
  assert.equal(invalidations, 0);

  ready = true;
  status(await getReady(), 200, "Status");
  const partial = openRequest(base + endpoint, {
    method: "POST", signal: AbortSignal.timeout(3_000),
    headers: {
      authorization: "Bearer " + key,
      "idempotency-key": "synthetic-aborted-request",
      "content-type": "application/json",
      "content-length": "40",
    },
  });
  t.after(() => partial.destroy());
  partial.on("error", () => {});
  partial.write('{"user_id":');
  await receivedPartialBody.promise;
  partial.destroy();
  await aborted.promise;
  await nextTurn();
  status(await getReady(), 200, "Status");
  assert.equal(invalidations, 0, "An aborted HTTP body must preserve readiness before storage admission.");
  assert.deepEqual(queries, []);
  status(await list(), 200, "ListResult");
  assert.equal(queries.length, 1);
  assert.match(queries[0], /FROM lucid_memory.memories/);
  const productQuery = queries[0];
  const coded = (code) => Object.assign(new Error("Private synthetic failure"), { code });
  for (const failure of [coded("55P03"), new Error("timeout exceeded when trying to connect"), new Error("Query read timeout")]) {
    fault = { value: failure };
    error(await list(), 503, "unavailable");
    status(await getReady(), 200, "Status");
  }
  assert.equal(invalidations, 0);
  fault = { value: null };
  error(await list(), 404, "not_found");
  for (const failure of [{ code: 1 }, coded("23505"), new Error("Private synthetic failure")]) {
    fault = { value: failure };
    error(await list(), 500, "internal_error");
    status(await getReady(), 200, "Status");
  }
  assert.equal(invalidations, 0);

  const invalidatingFailures = [
    ...["08006", "28P01", "57P01", "ECONNRESET", "ETIMEDOUT", "25006", "3D000", "3F000", "42501",
      "42703", "42P01", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN", "ENOTFOUND"].map(coded),
    ...["Connection terminated", "Connection terminated unexpectedly", "Connection terminated due to connection timeout",
      "Client has encountered a connection error and is not queryable"].map((message) => new Error(message)),
  ];
  for (const [index, failure] of invalidatingFailures.entries()) {
    ready = true;
    fault = { value: failure };
    error(await list(), 503, "unavailable");
    assert.equal(invalidations, index + 1);
    error(await getReady(), 503, "unavailable");
    error(await list(), 503, "unavailable");
  }
  ready = true;
  accepting = false;
  error(await getReady(), 503, "unavailable");
  error(await list(), 503, "unavailable");
  status(await request(base, "/health"), 200, "Status");
  assert.deepEqual(queries, Array(8 + invalidatingFailures.length).fill(productQuery));
});

test("legacy HTTP hosts probe PostgreSQL before every ready check and scoped operation", async (t) => {
  const ledger = await migrationLedger();
  const calls = [];
  let usable = true;
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT to_regclass(")) {
        return { rows: [{ present: true, version: 160_016, encoding: "UTF8" }] };
      }
      if (sql.startsWith("SELECT version, checksum")) return { rows: ledger };
      if (sql.startsWith("SELECT current_setting('transaction_read_only')")) return { rows: [{ usable }] };
      return { rows: [] };
    },
  };
  const key = "synthetic-legacy-key";
  const workspace = "synthetic-legacy-workspace";
  const user = "synthetic-legacy-user";
  const server = createServer(createMemoryApp({
    pool, cursorSecret: "synthetic-legacy-secret", principals: [{ key, workspace }],
  }));
  t.after(() => closeServer(server));
  const base = `http://127.0.0.1:${await listen(server)}`;
  const list = () => request(base, `${endpoint}?user_id=${user}&limit=2`, { key });

  status(await request(base, "/ready"), 200, "Status");
  assert.equal(calls.length, 16);
  assert.equal(calls.filter(({ sql }) => sql.endsWith("FROM lucid_memory.assistant_keys LIMIT 0")).length, 1);
  assert.equal(calls.filter(({ sql }) => sql.endsWith("FROM lucid_memory.assistant_receipts LIMIT 0")).length, 1);
  assert.equal(calls.filter(({ sql }) => sql.endsWith("FROM lucid_memory.memory_revisions LIMIT 0")).length, 1);
  assert.equal(calls.filter(({ sql }) => sql.endsWith("FROM lucid_memory.history_holds LIMIT 0")).length, 1);
  assert.equal(calls.filter(({ sql }) => sql.endsWith("FROM lucid_memory.history_hold_receipts LIMIT 0")).length, 1);
  assert.equal(calls.filter(({ sql }) => sql.endsWith("FROM lucid_memory.history_prune_receipts LIMIT 0")).length, 1);
  assert.equal(calls.filter(({ sql }) => sql.endsWith("FROM lucid_memory.memory_erase_receipts LIMIT 0")).length, 1);
  assert.match(calls[2].sql, /has_table_privilege\('lucid_memory.lexical_recall_receipts', 'INSERT'\)/);
  assert.match(calls[2].sql, /has_column_privilege\('lucid_memory.lexical_recall_receipts', 'revision_ids', 'INSERT'\)/);
  assert.ok(calls.every(({ params }) => params === undefined));
  const probe = calls.splice(0);

  const result = status(await list(), 200, "ListResult");
  assert.deepEqual(result, { items: [], next_cursor: null });
  assert.deepEqual(calls.slice(0, -1), probe);
  assert.match(calls.at(-1).sql, /WHERE workspace_id = \$1 AND user_id = \$2/);
  assert.deepEqual(calls.at(-1).params, [workspace, user, null, null, 3]);
  calls.length = 0;

  usable = false;
  error(await list(), 503, "unavailable");
  assert.deepEqual(calls, probe.slice(0, 3), "A lost database privilege stops legacy admission before scoped SQL.");
});

test("malformed HTTP requests fail before consulting readiness or accessing storage", async (t) => {
  const key = "synthetic-validation-key";
  let readinessChecks = 0;
  let storageQueries = 0;
  const pool = { query() { storageQueries += 1; throw new Error("Unexpected storage query."); } };
  const readiness = {
    isReady() { readinessChecks += 1; return false; },
    invalidate() { assert.fail("Validation does not invalidate readiness."); },
  };
  const server = createServer(createMemoryApp({
    pool, readiness, cursorSecret: "synthetic-validation-secret", principals: [{ key, workspace: "synthetic-workspace" }],
  }));
  t.after(() => closeServer(server));
  const base = `http://127.0.0.1:${await listen(server)}`;

  error(await request(base, endpoint + "?user_id=synthetic-user", { key: "synthetic-unknown-key" }), 401, "unauthenticated");
  for (const query of ["?", "?user_id", "?user_id=synthetic&user_id=duplicate", "?user_id=%FF", "?user_id=synthetic&limit=0"]) {
    error(await request(base, endpoint + query, { key }), 400, "validation_error");
  }
  error(await request(base, endpoint + "?user_id=synthetic&cursor=synthetic-invalid-cursor", { key }), 400, "invalid_cursor");
  error(await request(base, "/ready?unexpected=yes"), 400, "validation_error");

  const create = { key, method: "POST", body: { user_id: "synthetic-user", text: "synthetic text" } };
  error(await request(base, endpoint, create), 400, "validation_error");
  const replay = "synthetic-validation-replay";
  error(await request(base, endpoint, { ...create, replay, headers: { "content-type": "text/plain" } }), 415,
    "unsupported_media_type");
  error(await request(base, endpoint, { ...create, replay, headers: { "content-encoding": "gzip" } }), 415,
    "unsupported_media_type");
  error(await request(base, endpoint, {
    ...create, replay, raw: true, body: "{", headers: { "content-encoding": "identity" },
  }), 400, "validation_error");
  assert.equal(readinessChecks, 0);
  assert.equal(storageQueries, 0);
});
