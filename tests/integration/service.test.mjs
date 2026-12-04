import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, request as socketRequest } from "node:http";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { createMemoryClient } from "@lucidnodes/memory";
import { schemas } from "@lucidnodes/memory-contracts";
import { createMemoryApp } from "@lucidnodes/memory-server";
import { createDemoApp } from "../../demo/server/dist/index.js";
import { exerciseInstalledSdks } from "./installed-sdks.mjs";
import { exerciseExamples } from "./example-clis.mjs";
import { exerciseExportUnavailable, exerciseScopedExport } from "./export-example.mjs";
import { exerciseLexicalEvaluation } from "./lexical-evaluation.mjs";
import { assertDeleteUsesOneTimestamp, prepareGuardedDelete } from "./guarded-delete.mjs";
import { proveStandaloneCliMatrix } from "./standalone-cli-matrix.mjs";
import { unicodeCases } from "../fixtures/contracts/unicode-cases.mjs";

import {
  add as postMemory, byId, closeServer, createServiceFixture, endpoint, error, historyOf,
  listen, listing, request, sandboxDocker, search, status, until,
} from "./service-fixture.mjs";

const report = (step) => console.log(`Phase 1A verified: ${step}.`);
const reportSource = (step) => console.log(`E01 verified: ${step}.`);
const reportRevision = (step) => console.log(`E02 verified: ${step}.`);
const reportHistory = (step) => console.log(`E03 verified: ${step}.`);

async function proveBffReceiptRecovery({ service, database, apiKey, workspace }) {
  const owner = "demo-riley";
  const key = "fixture-bff-receipt-recovery";
  const sourceRef = "Fixture.BffReceiptRecovery";
  const text = "Synthetic BFF receipt recovery";
  const invalidTimestamp = "synthetic-invalid-upstream-receipt";
  const payload = { user_id: owner, text, source_ref: sourceRef };
  const requests = [];
  const events = [];
  let committed;
  const client = createMemoryClient({ baseUrl: service, apiKey, fetch: async (url, init) => {
    const call = { url: String(url), method: init.method, key: init.headers.get("idempotency-key"), body: init.body };
    requests.push(call);
    if (call.url !== service + endpoint || call.method !== "POST") throw new Error("Unexpected fixture SDK request.");
    const first = requests.length === 1;
    const response = await fetch(url, init);
    if (!first) return response;
    const receipt = await response.json().catch(() => assert.fail("The real service must send JSON."));
    committed = { status: response.status, receipt, requestId: response.headers.get("x-request-id") };
    return Response.json({ ...receipt, created_at: invalidTimestamp }, {
      status: response.status, headers: { "X-Request-Id": committed.requestId },
    });
  } });

  async function assertPair(message) {
    const { rows: [persisted] } = await database.query(`
      WITH scoped AS (
        SELECT id, created_at, text, deleted_at FROM lucid_memory.memories
        WHERE workspace_id=$1 AND user_id=$2 AND source_ref=$3
      )
      SELECT (SELECT count(*)::integer FROM scoped) AS memories, count(*)::integer AS receipts,
        count(*) FILTER (WHERE receipt.idempotency_key=$4 AND receipt.memory_id=$5 AND receipt.created_at=$6 AND EXISTS (
          SELECT 1 FROM scoped WHERE id=receipt.memory_id AND created_at=$6 AND text=$7 AND deleted_at IS NULL
        ))::integer AS linked
      FROM lucid_memory.add_receipts AS receipt WHERE workspace_id=$1 AND user_id=$2
        AND (receipt.idempotency_key=$4 OR receipt.memory_id IN (SELECT id FROM scoped))
    `, [workspace, owner, sourceRef, key, committed.receipt.id, committed.receipt.created_at, text]);
    assert.deepEqual(persisted, { memories: 1, receipts: 1, linked: 1 }, message);
  }

  const bff = createServer();
  try {
    const origin = `http://127.0.0.1:${await listen(bff)}`;
    bff.on("request", createDemoApp({ origin, client, log: (event) => events.push(event) }));
    const sessionResponse = await fetch(origin + "/api/demo/session", {
      method: "POST", signal: AbortSignal.timeout(5_000), headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ alias: "Riley" }),
    });
    assert.equal(sessionResponse.status, 200);
    const cookie = sessionResponse.headers.get("set-cookie")?.split(";")[0];
    assert.ok(/^memory_demo_session=[a-f0-9]{64}$/.test(cookie ?? ""), "The BFF must issue a session cookie.");
    const { session } = await sessionResponse.json().catch(() => assert.fail("The BFF session must send JSON."));
    assert.ok(session?.userId === owner && /^[a-f0-9]{64}$/.test(session.csrf), "The BFF must issue a scoped session.");

    const route = "/api/memory" + endpoint;
    const submit = () => fetch(origin + route, {
      method: "POST", signal: AbortSignal.timeout(5_000),
      headers: { origin, cookie, "x-memory-csrf": session.csrf, "idempotency-key": key,
        "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const expectedRequest = { url: service + endpoint, method: "POST", key, body: JSON.stringify(payload) };

    const refused = await submit();
    const refusedText = await refused.text();
    assert.ok(isDeepStrictEqual(requests, [expectedRequest]), "The first BFF create dispatches once to the real scoped service");
    assert.equal(committed?.status, 201, "The upstream service commits before the response fixture changes the receipt");
    assert.ok(schemas.Receipt.safeParse(committed.receipt).success);
    assert.ok(isDeepStrictEqual(Object.keys(committed.receipt).sort(), ["created_at", "id"]), "The upstream receipt must be content-free.");
    assert.ok(schemas.RequestId.safeParse(committed.requestId).success);
    await assertPair("The malformed response leaves one original linked pair before retry");
    assert.equal(refused.status, 503, "The BFF must reject a malformed committed create receipt with HTTP 503");
    const redacted = refusedText + JSON.stringify(events);
    for (const marker of [invalidTimestamp, key, text, sourceRef, owner, committed.receipt.id, apiKey, cookie.split("=")[1], session.csrf]) {
      assert.ok(!redacted.includes(marker), "The refusal and host logs must omit receipt data and private values");
    }
    assert.ok(refused.headers.get("x-request-id") === committed.requestId && refused.headers.get("cache-control") === "no-store",
      "The refusal must preserve correlation and forbid caching.");
    let refusedBody;
    try {
      refusedBody = JSON.parse(refusedText);
    } catch {
      assert.fail("The BFF refusal must send JSON.");
    }
    assert.ok(isDeepStrictEqual(refusedBody, { error: {
      code: "unavailable", message: "The Memory service is unavailable.", request_id: committed.requestId,
    } }), "The BFF refusal must use the fixed unavailable envelope.");
    const correlated = events.filter((event) => event.request_id === committed.requestId);
    assert.equal(correlated.length, 1);
    const [{ duration_ms, ...diagnostic }] = correlated;
    assert.ok(Number.isInteger(duration_ms) && duration_ms >= 0);
    assert.ok(isDeepStrictEqual(diagnostic, { route, method: "POST", status: 503, request_id: committed.requestId }),
      "The BFF refusal must log only bounded metadata.");
    assert.ok(isDeepStrictEqual(requests, [expectedRequest]), "The BFF must not retry an ambiguous create automatically");

    const replay = await submit();
    assert.equal(replay.status, 201);
    assert.ok(replay.headers.get("cache-control") === "no-store", "The replay must forbid caching.");
    assert.ok(schemas.RequestId.safeParse(replay.headers.get("x-request-id")).success);
    const replayedReceipt = await replay.json().catch(() => assert.fail("The BFF replay must send JSON."));
    assert.ok(isDeepStrictEqual(replayedReceipt, committed.receipt), "Explicit same-key retry must return the original receipt");
    assert.ok(isDeepStrictEqual(requests, [expectedRequest, expectedRequest]), "Explicit retry dispatches the same scoped create and key once");
    await assertPair("Explicit replay preserves one original linked pair");
    console.log("BFF receipt recovery verified: malformed upstream 201 became correlated 503; explicit retry returned the original linked receipt.");
  } finally {
    if (bff.listening) {
      const closed = closeServer(bff);
      bff.closeAllConnections();
      await closed;
    }
  }
}

async function proveDefaultPageSize({ service, database, apiKey, workspace }) {
  const owner = "fixture-default-page-size";
  const text = "Synthetic default page record";
  const created = Date.UTC(2026, 0, 2, 3, 4, 5, 40);
  const positions = Array.from({ length: 21 }, (_, index) => ({
    workspace, owner, id: randomUUID(), time: new Date(created - index).toISOString(),
  }));
  const neighbors = [
    { ...positions[0], owner: "fixture-default-page-neighbor", id: randomUUID() },
    { ...positions[0], workspace: "fixture-workspace-b", id: randomUUID() },
  ];
  const rows = [...positions, ...neighbors];
  const fixture = [rows.map((row) => row.workspace), rows.map((row) => row.owner), rows.map((row) => row.id)];
  const keys = "unnest($1::text[], $2::text[], $3::uuid[])";
  let inserted = 0;
  try {
    const added = await database.query(`INSERT INTO lucid_memory.memories
      (workspace_id, user_id, id, text, metadata, created_at, updated_at)
      SELECT workspace_id, user_id, id, $5, '{}'::jsonb, stamp, stamp
      FROM unnest($1::text[], $2::text[], $3::uuid[], $4::timestamptz[]) AS fixture(workspace_id, user_id, id, stamp)
    `, [...fixture, rows.map((row) => row.time), text]);
    inserted = added.rowCount;
    assert.equal(inserted, 23);
    const page = async (cursor) => status(await request(service, endpoint + "?" +
      new URLSearchParams({ user_id: owner, ...(cursor === undefined ? {} : { cursor }) }), { key: apiKey }), 200, "ListResult");
    const observed = (items) => items.map(({ id, user_id, created_at }) => [id, user_id, created_at]);
    const expected = (items) => items.map(({ id, owner, time }) => [id, owner, time]);
    const first = await page();
    assert.ok(isDeepStrictEqual(observed(first.items), expected(positions.slice(0, 20))),
      "An omitted limit must return exactly the first 20 scoped records in order.");
    assert.ok(typeof first.next_cursor === "string" && first.next_cursor.length > 0);
    const last = await page(first.next_cursor);
    assert.ok(isDeepStrictEqual(observed(last.items), expected(positions.slice(20))),
      "The omitted-limit continuation must return exactly the remaining scoped record.");
    assert.equal(last.next_cursor, null);
  } finally {
    const deleted = await database.query(`DELETE FROM lucid_memory.memories
      WHERE (workspace_id, user_id, id) IN (SELECT * FROM ${keys})`, fixture);
    assert.equal(deleted.rowCount, inserted, "Remove exactly the owned pagination fixtures.");
    const { rows: [remaining] } = await database.query(`SELECT
      (SELECT count(*)::integer FROM lucid_memory.memories WHERE
        (workspace_id, user_id, id) IN (SELECT * FROM ${keys})) AS memories,
      (SELECT count(*)::integer FROM lucid_memory.add_receipts WHERE
        (workspace_id, user_id, memory_id) IN (SELECT * FROM ${keys})) AS receipts`, fixture);
    assert.deepEqual(remaining, { memories: 0, receipts: 0 });
  }
  console.log("Default page verified: omitted limit returned 20 scoped records and one terminal record, then cleanup left no rows or receipts.");
}

test("compiled service and migration commands use a real isolated PostgreSQL 16 database", { timeout: 270_000 }, async (t) => {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, container, dbPassword, apiKey, workspaceBKey, cursorSecret, logs, connectionString,
    mapping, version, service, workspace, adminEnv } = await fixture.initialize();
  const { start, runCommand } = fixture;
  report(`loopback PostgreSQL ${version.version.split(" ")[0]}`);

  const user = "fixture-user-a";
  const otherUser = "fixture-user-b";
  const content = "synthetic-marker-unique  Café 日本語";
  const add = (base, key, owner, replay, text = content, metadata, sourceRef) =>
    postMemory(base, key, owner, replay, text, metadata, sourceRef);

  await database.query("CREATE DATABASE phase1a_non_utf8 TEMPLATE template0 ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C'");
  const incompatibleUrl = new URL(connectionString);
  incompatibleUrl.pathname = "/phase1a_non_utf8";
  const incompatibleEnv = { ...adminEnv, MEMORY_DATABASE_URL: incompatibleUrl.toString() };
  await runCommand("status", 1, '"status":"incompatible"', incompatibleEnv);
  await runCommand("migrate", 1, "Migration failed", incompatibleEnv);
  const incompatibleDatabase = new pg.Pool({
    connectionString: incompatibleUrl.toString(), connectionTimeoutMillis: 800, statement_timeout: 4_000,
  });
  try {
    const { rows } = await incompatibleDatabase.query(
      "SELECT current_setting('server_encoding') AS encoding, to_regnamespace('lucid_memory') IS NULL AS no_schema",
    );
    assert.deepEqual(rows, [{ encoding: "LATIN1", no_schema: true }], "Refused LATIN1 migration leaves no application schema");
    await proveStandaloneCliMatrix({ database, connectionString, adminEnv, incompatibleUrl, service });
    const { rows: afterMatrix } = await incompatibleDatabase.query(
      "SELECT current_setting('server_encoding') AS encoding, to_regnamespace('lucid_memory') IS NULL AS no_schema",
    );
    assert.deepEqual(afterMatrix, rows, "Imported status and refused migration leave the incompatible database untouched.");
  } finally {
    await incompatibleDatabase.end();
  }
  console.log("PostgreSQL engine verified: rejected LATIN1 migration left no application schema.");
  await runCommand("start", 1, "Set MEMORY_API_KEY", { ...adminEnv, MEMORY_API_KEY: "invalid" });
  const occupied = createServer();
  try {
    const occupiedPort = await listen(occupied);
    await runCommand("start", 1, "Service could not bind the configured address.",
      { ...adminEnv, MEMORY_PORT: String(occupiedPort) });
  } finally {
    if (occupied.listening) await closeServer(occupied);
  }
  console.log("Standalone startup verified: occupied loopback port failed cleanly with the bounded bind diagnostic.");
  await runCommand("status", 1, '"status":"unmigrated"');
  let child = await start();
  status(await request(service, "/health"), 200, "Status");
  error(await request(service, "/health?extra=yes"), 400, "validation_error");
  error(await request(service, "/ready?extra=yes"), 400, "validation_error");
  error(await request(service, "/ready"), 503, "unavailable");
  error(await listing(service, apiKey, user), 503, "unavailable");
  await runCommand("migrate", 0, '"status":"ready"');
  await runCommand("migrate", 0, '"status":"ready"');
  await runCommand("status", 0, '"status":"ready"');
  status(await request(service, "/ready"), 200, "Status");
  const { rows: schema } = await database.query("SELECT version FROM lucid_memory.schema_migrations ORDER BY version");
  assert.deepEqual(schema.map((row) => row.version), [1, 2, 3, 4]);
  report("fresh and repeat migrations, readiness and invalid startup");
  await assertDeleteUsesOneTimestamp({ database, workspace });

  {
    let startedProbes = 0;
    let completedProbes = 0;
    const pool = {
      async query(...args) {
        startedProbes += 1;
        const result = await database.query(...args);
        completedProbes += 1;
        return result;
      },
    };
    const app = createMemoryApp({ pool, principals: [{ key: apiKey, workspace }], cursorSecret });
    let framed;
    const monitoring = createServer((incoming, outgoing) => {
      if (incoming.method === "POST") {
        framed = Object.hasOwn(incoming.headersDistinct, "content-length") ||
          Object.hasOwn(incoming.headersDistinct, "transfer-encoding");
      }
      app(incoming, outgoing);
    });
    try {
      const base = `http://127.0.0.1:${await listen(monitoring)}`;
      const readyUrl = base + "/ready";
      const head = await fetch(readyUrl, { method: "HEAD", signal: AbortSignal.timeout(3_000) });
      assert.equal(head.status, 404, "HEAD readiness must return HTTP 404");
      assert.equal(await head.text(), "");
      assert.equal(head.headers.get("cache-control"), "no-store");
      assert.ok(schemas.RequestId.safeParse(head.headers.get("x-request-id")).success);
      assert.equal(startedProbes, 0, "HEAD readiness must not start PostgreSQL probes");

      const incomplete = await request(base, endpoint + "?user_id", { key: apiKey });
      assert.equal(error(incomplete, 400, "validation_error"), "Check the request fields.");
      const url = new URL(base + endpoint);
      const empty = socketRequest(url, {
        method: "POST", setDefaultHeaders: false, signal: AbortSignal.timeout(3_000),
        headers: { host: url.host, authorization: `Bearer ${apiKey}`,
          "idempotency-key": "fixture-missing-json", "content-type": "application/json" },
      });
      const received = once(empty, "response");
      const closed = new Promise((resolve) => empty.once("close", resolve));
      let requestFailed = false;
      empty.on("error", () => { requestFailed = true; });
      empty.end();
      const chunks = [];
      let emptyReply;
      try {
        [emptyReply] = await received;
        for await (const chunk of emptyReply) chunks.push(chunk);
      } finally {
        empty.destroy();
        await closed;
      }
      assert.equal(requestFailed, false, "The empty JSON response must complete without a socket error.");
      assert.equal(framed, false, "The empty JSON request must not carry body framing.");
      const emptyRaw = Buffer.concat(chunks).toString("utf8");
      assert.ok(!emptyRaw.includes(apiKey), "The error must omit the fixture credential.");
      const correlation = emptyReply.headers["x-request-id"];
      assert.ok(schemas.RequestId.safeParse(correlation).success);
      assert.equal(emptyReply.headers["cache-control"], "no-store");
      assert.equal(emptyReply.statusCode, 400, "JSON type without a body must be rejected.");
      let emptyError;
      try {
        emptyError = JSON.parse(emptyRaw);
      } catch {
        assert.fail("The empty JSON refusal must send a valid error envelope.");
      }
      assert.ok(isDeepStrictEqual(emptyError, {
        error: { code: "validation_error", message: "Check the request fields.", request_id: correlation },
      }), "The empty JSON refusal must expose only its safe error and correlation.");
      assert.equal(startedProbes, 0, "Invalid read and empty JSON must not touch PostgreSQL.");
      console.log("Ingress guards verified: missing query value and empty JSON returned safe 400 responses before PostgreSQL.");

      const get = await fetch(readyUrl, { signal: AbortSignal.timeout(3_000) });
      assert.equal(get.status, 200);
      assert.deepEqual(await get.json(), { status: "ok" });
      assert.equal(get.headers.get("cache-control"), "no-store");
      assert.ok(schemas.RequestId.safeParse(get.headers.get("x-request-id")).success);
      assert.ok(startedProbes > 0, "GET readiness must start real PostgreSQL probes");
      assert.equal(completedProbes, startedProbes, "GET readiness must complete every started PostgreSQL probe");
      console.log(`Readiness method verified: HEAD returned 404 without PostgreSQL probes, and GET returned 200 after ${completedProbes} real probes.`);
    } finally {
      if (monitoring.listening) {
        const closed = closeServer(monitoring);
        monitoring.closeAllConnections();
        await closed;
      }
    }
  }

  const receiptScope = "fixture-migration-receipt";
  const linkedId = randomUUID();
  const receiptObserver = await database.connect();
  try {
    await receiptObserver.query("BEGIN");
    await receiptObserver.query(`
      INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
      VALUES ($1, $2, $3, 'synthetic migration fixture', '{}', now(), now())
    `, [workspace, receiptScope, linkedId]);
    await receiptObserver.query(`
      INSERT INTO lucid_memory.add_receipts (workspace_id, user_id, idempotency_key, fingerprint, memory_id, created_at)
      VALUES ($1, $2, 'synthetic-boundary-key', 'synthetic-fingerprint', $3, now())
    `, [workspace, "fixture-migration-other-owner", linkedId]);
    await assert.rejects(receiptObserver.query("SET CONSTRAINTS ALL IMMEDIATE"),
      (failure) => failure.code === "23503" && failure.constraint === "add_receipts_workspace_id_user_id_memory_id_fkey",
      "Migration 001 rejects a deferred receipt linked outside its owner scope");
  } finally {
    const rollbackFailure = await receiptObserver.query("ROLLBACK").then(() => undefined, (failure) => failure);
    receiptObserver.release(rollbackFailure);
    if (rollbackFailure) throw rollbackFailure;
  }
  await assert.rejects(database.query(`
    INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at, previous_revision)
    VALUES ($1, $2, $3, 'synthetic migration fixture', '{}', now(), now(), $4)
  `, [workspace, "fixture-migration-predecessor", randomUUID(), randomUUID()]),
    (failure) => failure.code === "23514" && failure.constraint === "memory_previous_version_complete",
    "Migration 004 rejects a partial predecessor snapshot");
  console.log("Migration boundaries verified: the deferred receipt stayed in its owner scope and partial predecessors were rejected.");

  await database.query("CREATE DATABASE fixture_e01_legacy");
  const legacyUrl = new URL(connectionString);
  legacyUrl.pathname = "/fixture_e01_legacy";
  const legacyEnv = { ...adminEnv, MEMORY_DATABASE_URL: legacyUrl.toString() };
  const legacy = new pg.Pool({
    connectionString: legacyUrl.toString(), connectionTimeoutMillis: 800, statement_timeout: 4_000,
  });
  const legacyHost = createServer(createMemoryApp({
    pool: legacy, principals: [{ key: apiKey, workspace }], cursorSecret,
    log: (event) => logs.push(JSON.stringify(event)),
  }));
  try {
    const revisionOne = await readFile("packages/server/migrations/001_memory.sql", "utf8");
    const expectedChecksum = "219ba2688eb439b48750b264be3555b40c606e2d02760423c4b64e4593ec9bf2";
    assert.equal(createHash("sha256").update(revisionOne).digest("hex"), expectedChecksum);
    const legacyBase = `http://127.0.0.1:${await listen(legacyHost)}`;
    const owner = "fixture-e01-legacy";
    const time = "2026-01-02T03:04:05.000Z";
    const fixtures = [
      { text: "legacy active source base", deleted: false, fingerprint: "f986c7048aa7135861af3f2956e5aea8ba21d9cdfc4d834087b2e018d8f571c1" },
      { text: "legacy deleted source base", deleted: true, fingerprint: "7a14d2713958e44fa0d25cde526a5c8df8855117204cfd39390aa2d360f4159d" },
    ].map((item) => ({ ...item, id: randomUUID(), key: randomUUID() }));
    await legacy.query("CREATE SCHEMA lucid_memory");
    await legacy.query(`CREATE TABLE lucid_memory.schema_migrations (
      version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    await legacy.query(revisionOne);
    await legacy.query("INSERT INTO lucid_memory.schema_migrations VALUES (1, $1, $2)", [expectedChecksum, time]);
    for (const fixture of fixtures) {
      await legacy.query(`
        INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at, deleted_at)
        VALUES ($1, $2, $3, $4, $5, $6, $6, $7)
      `, [workspace, owner, fixture.id, fixture.deleted ? null : fixture.text, fixture.deleted ? null : {}, time,
        fixture.deleted ? time : null]);
      await legacy.query("INSERT INTO lucid_memory.add_receipts VALUES ($1, $2, $3, $4, $5, $6)",
        [workspace, owner, fixture.key, fixture.fingerprint, fixture.id, time]);
    }
    const receiptSnapshot = (await legacy.query("SELECT * FROM lucid_memory.add_receipts ORDER BY memory_id")).rows;
    await runCommand("status", 1, '"status":"unmigrated"', legacyEnv);
    error(await request(legacyBase, "/ready"), 503, "unavailable");
    const memorySnapshot = (await legacy.query("SELECT * FROM lucid_memory.memories ORDER BY id")).rows;
    const wrongChecksum = "f".repeat(64);
    assert.notEqual(wrongChecksum, expectedChecksum);
    try {
      await legacy.query("UPDATE lucid_memory.schema_migrations SET checksum = $1 WHERE version = 1", [wrongChecksum]);
      await runCommand("status", 1, '"status":"incompatible"', legacyEnv);
      await runCommand("migrate", 1, "Migration failed. Check the database connection, role and migration ledger.", legacyEnv);
      const { rows: refusedLedger } = await legacy.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version");
      const expectedLedger = [{ version: 1, checksum: wrongChecksum, applied_at: new Date(time) }];
      assert.ok(isDeepStrictEqual(refusedLedger, expectedLedger),
        "Rejected migration preserves the exact revision-1 ledger");
      const { rows: [schema] } = await legacy.query(
        "SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'lucid_memory' " +
        "AND table_name = 'memories' AND column_name = 'source_ref') AS has_source_ref",
      );
      assert.equal(schema.has_source_ref, false, "Rejected migration leaves the revision-2 column absent");
      assert.ok(isDeepStrictEqual((await legacy.query("SELECT * FROM lucid_memory.memories ORDER BY id")).rows, memorySnapshot),
        "Rejected migration preserves revision-1 memory rows");
      assert.ok(isDeepStrictEqual((await legacy.query("SELECT * FROM lucid_memory.add_receipts ORDER BY memory_id")).rows, receiptSnapshot),
        "Rejected migration preserves revision-1 receipts");
      console.log("Migration ledger verified: checksum mismatch preserved revision 1 and left pending revisions unapplied.");
    } finally {
      await legacy.query("UPDATE lucid_memory.schema_migrations SET checksum = $1 WHERE version = 1", [expectedChecksum]);
    }
    await runCommand("migrate", 0, '"status":"ready"', legacyEnv);
    await runCommand("migrate", 0, '"status":"ready"', legacyEnv);
    status(await request(legacyBase, "/ready"), 200, "Status");
    const ledger = (await legacy.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version")).rows;
    assert.deepEqual(ledger.map((row) => row.version), [1, 2, 3, 4]);
    assert.deepEqual(ledger[0], { version: 1, checksum: expectedChecksum, applied_at: new Date(time) });
    const { rows: [checks] } = await legacy.query(`
      SELECT count(*) = 2 AND bool_and(NOT convalidated) AS no_legacy_scan
      FROM pg_constraint WHERE conrelid = 'lucid_memory.memories'::regclass
        AND conname IN ('memory_source_reference_format', 'deleted_memory_has_no_source_reference')
    `);
    assert.equal(checks.no_legacy_scan, true);
    for (const fixture of fixtures) {
      const replay = status(await add(legacyBase, apiKey, owner, fixture.key, fixture.text), 201, "Receipt");
      assert.deepEqual(replay, { id: fixture.id, created_at: time });
      error(await add(legacyBase, apiKey, owner, fixture.key, fixture.text, {}, "new.ref"), 409, "idempotency_conflict");
      const lookup = await byId(legacyBase, apiKey, owner, fixture.id);
      if (fixture.deleted) error(lookup, 404, "not_found");
      else assert.equal(Object.hasOwn(status(lookup, 200, "Memory"), "source_ref"), false);
    }
    assert.deepEqual((await legacy.query("SELECT * FROM lucid_memory.add_receipts ORDER BY memory_id")).rows, receiptSnapshot);
    await legacy.query("DELETE FROM lucid_memory.schema_migrations WHERE version = 1");
    await runCommand("status", 1, '"status":"incompatible"', legacyEnv);
    await runCommand("migrate", 1, "Migration failed", legacyEnv);
    assert.deepEqual((await legacy.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version")).rows, ledger.slice(1));
    reportSource("real revision-1 upgrade preserved live and deleted receipts and refused a gapped ledger");
  } finally {
    if (legacyHost.listening) await closeServer(legacyHost);
    await legacy.end();
  }


  for (const baselineVersion of [2, 3]) {
    const dbName = `fixture_previous_${baselineVersion}`;
    await database.query(`CREATE DATABASE ${dbName}`);
    const previousUrl = new URL(connectionString);
    previousUrl.pathname = "/" + dbName;
    const previousEnv = { ...adminEnv, MEMORY_DATABASE_URL: previousUrl.toString() };
    const previous = new pg.Pool({ connectionString: previousUrl.toString() });
    const previousHost = createServer(createMemoryApp({
      pool: previous, principals: [{ key: apiKey, workspace }], cursorSecret,
      log: (event) => logs.push(JSON.stringify(event)),
    }));
    try {
      const path = "packages/server/migrations/";
      const revisions = [
        ["001_memory.sql", "219ba2688eb439b48750b264be3555b40c606e2d02760423c4b64e4593ec9bf2"],
        ["002_source_reference.sql", "791c452b4fe1fcf7cb1063283cb7622dcbf769656cab041e1708a5fdd046559d"],
        ["003_edit_revision.sql", "41e4a754ebc0f523dc066a5c8a7eb2e21878a1c398f677117923067fcea6de04"],
      ].slice(0, baselineVersion);
      const previousBase = `http://127.0.0.1:${await listen(previousHost)}`;
      const owner = "fixture-e02-legacy";
      const time = "2026-02-03T04:05:06.000Z";
      const fixtures = [
        { text: "legacy live reference", source: "Old.Live-Source", deleted: false, fingerprint: "f1f8c8048d112eb4757159670a00651355f297295e4ba7d10edc4f4148b1a515" },
        { text: "legacy deleted reference", source: "Old.Deleted-Source", deleted: true, fingerprint: "8fdcd8ec3bd02985fc8b702de140e4f785be40a30a857f7a23b8418b310d789f" },
      ].map((item) => ({ ...item, id: randomUUID(), key: randomUUID() }));
      await previous.query("CREATE SCHEMA lucid_memory");
      await previous.query(`CREATE TABLE lucid_memory.schema_migrations (
        version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      for (const [index, [file, checksum]] of revisions.entries()) {
        const sql = await readFile(path + file, "utf8");
        assert.equal(createHash("sha256").update(sql).digest("hex"), checksum);
        await previous.query(sql);
        await previous.query("INSERT INTO lucid_memory.schema_migrations VALUES ($1, $2, $3)", [index + 1, checksum, time]);
      }
      for (const item of fixtures) {
        await previous.query(`
          INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, source_ref, created_at, updated_at, deleted_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
        `, [workspace, owner, item.id, item.deleted ? null : item.text, item.deleted ? null : {},
          item.deleted ? null : item.source, time, item.deleted ? time : null]);
        await previous.query("INSERT INTO lucid_memory.add_receipts VALUES ($1, $2, $3, $4, $5, $6)",
          [workspace, owner, item.key, item.fingerprint, item.id, time]);
      }
      const existingToken = randomUUID();
      if (baselineVersion === 3) {
        await previous.query("UPDATE lucid_memory.memories SET edit_revision = $2 WHERE id = $1", [fixtures[0].id, existingToken]);
      }
      const before = (await previous.query("SELECT * FROM lucid_memory.add_receipts ORDER BY memory_id")).rows;
      const ledgerBefore = (await previous.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version")).rows;
      await runCommand("status", 1, '"status":"unmigrated"', previousEnv);
      error(await request(previousBase, "/ready"), 503, "unavailable");
      await runCommand("migrate", 0, '"status":"ready"', previousEnv);
      await runCommand("migrate", 0, '"status":"ready"', previousEnv);
      status(await request(previousBase, "/ready"), 200, "Status");
      const ledgerAfter = (await previous.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version")).rows;
      assert.deepEqual(ledgerAfter.map((row) => row.version), [1, 2, 3, 4]);
      assert.deepEqual(ledgerAfter.slice(0, baselineVersion), ledgerBefore);
      const { rows: [unwritten] } = await previous.query(`
        SELECT count(*) = 2 AND bool_and(edit_revision IS NULL) AS no_backfill FROM lucid_memory.memories
      `);
      if (baselineVersion === 2) assert.equal(unwritten.no_backfill, true);
      const { rows: [constraint] } = await previous.query(`
        SELECT convalidated FROM pg_constraint WHERE conrelid = 'lucid_memory.memories'::regclass
          AND conname = 'deleted_memory_has_no_edit_revision'
      `);
      assert.equal(constraint.convalidated, false);
      for (const item of fixtures) {
        const replay = status(await add(previousBase, apiKey, owner, item.key, item.text, undefined, item.source), 201, "Receipt");
        assert.deepEqual(replay, { id: item.id, created_at: time });
        const lookup = await byId(previousBase, apiKey, owner, item.id);
        if (item.deleted) error(lookup, 404, "not_found");
        else {
          const record = status(lookup, 200, "Memory");
          assert.equal(record.source_ref, item.source);
          assert.equal(record.revision, baselineVersion === 3 ? existingToken : item.id);
          assert.deepEqual(status(await historyOf(previousBase, apiKey, owner, item.id), 200, "PreviousResult"),
            { current_revision: record.revision, previous: null });
        }
      }
      assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.add_receipts ORDER BY memory_id")).rows, before);
      if (baselineVersion === 2) {
        reportRevision("revision-2 upgrade preserved preexisting records and receipts without a rewrite");
      } else {
        const { rows: [snapshot] } = await previous.query(`
          SELECT count(*) = 2 AND bool_and(previous_revision IS NULL AND previous_text IS NULL
            AND previous_metadata IS NULL AND previous_updated_at IS NULL) AS empty FROM lucid_memory.memories
        `);
        assert.equal(snapshot.empty, true);
        const { rows: [constraint] } = await previous.query(`
          SELECT convalidated FROM pg_constraint WHERE conrelid = 'lucid_memory.memories'::regclass
            AND conname = 'memory_previous_version_complete'
        `);
        assert.equal(constraint.convalidated, false);
        error(await historyOf(previousBase, apiKey, owner, fixtures[1].id), 404, "not_found");
        reportHistory("revision-3 upgrade preserved edit tokens and receipts without inventing history");
      }
    } finally {
      if (previousHost.listening) await closeServer(previousHost);
      await previous.end();
    }
  }

  error(await request(service, endpoint), 401, "unauthenticated");
  error(await request(service, endpoint + "/%FF?user_id=a"), 401, "unauthenticated");
  error(await request(service, endpoint + "/%FF?user_id=a", { key: apiKey }), 400, "validation_error");
  error(await request(service, endpoint, { method: "POST", key: workspaceBKey, body: "invalid", raw: true }), 401, "unauthenticated");
  error(await request(service, endpoint, { method: "POST", key: apiKey, body: { user_id: user, text: content } }), 400, "validation_error");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "invalid-body", body: '{"oops"', raw: true }), 400, "validation_error");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "invalid-utf8", body: Buffer.from([255]), raw: true }), 400, "validation_error");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "wrong-media",
    headers: { "content-type": "application/json; charset=latin1" }, body: {} }), 415, "unsupported_media_type");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "compressed",
    headers: { "content-encoding": "gzip" }, body: {} }), 415, "unsupported_media_type");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "oversized", body: "x".repeat(65537), raw: true }), 413, "payload_too_large");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "caller-workspace",
    body: { user_id: user, text: content, workspace_id: workspace } }), 400, "validation_error");
  error(await request(service, endpoint + "?user_id=a&user_id=b", { key: apiKey }), 400, "validation_error");
  error(await request(service, endpoint + "?user_id=%FF", { key: apiKey }), 400, "validation_error");
  error(await request(service, endpoint + "?user_id=a&limit=01", { key: apiKey }), 400, "validation_error");
  error(await request(service, endpoint + "/wrong?user_id=a", { key: apiKey }), 400, "validation_error");
  error(await request(service, "/missing"), 404, "not_found");
  assert.equal((await database.query("SELECT count(*)::integer AS count FROM lucid_memory.memories")).rows[0].count, 0);
  report("bounded inputs, safe errors and request correlation");

  const first = status(await add(service, apiKey, user, "fixture-key", content, { z: [1, 2], a: true }), 201, "Receipt");
  assert.deepEqual(Object.keys(first).sort(), ["created_at", "id"]);
  const replay = status(await add(service, apiKey, user, "fixture-key", content, { a: true, z: [1, 2] }), 201, "Receipt");
  assert.deepEqual(replay, first);
  error(await add(service, apiKey, user, "fixture-key", content, { a: true, z: [2, 1] }), 409, "idempotency_conflict");
  assert.equal(status(await byId(service, apiKey, user, first.id), 200, "Memory").text, content);
  assert.deepEqual(status(await search(service, apiKey, user, "Café"), 200, "SearchResult").items.map((item) => item.id), [first.id]);
  assert.deepEqual(status(await search(service, apiKey, user, "!!!"), 200, "SearchResult").items, []);
  error(await byId(service, apiKey, user, first.id, "PATCH", {}), 400, "validation_error");
  const replacement = "syntheticupdated";
  const patched = status(await byId(service, apiKey, user, first.id, "PATCH", { text: replacement }), 200, "Memory");
  assert.equal(patched.id, first.id);
  assert.equal(patched.created_at, first.created_at);
  assert.deepEqual(patched.metadata, { a: true, z: [1, 2] });
  assert.deepEqual(status(await byId(service, apiKey, user, first.id, "PATCH", { metadata: { replace: true } }), 200, "Memory").metadata, { replace: true });
  assert.deepEqual(status(await search(service, apiKey, user, "Café"), 200, "SearchResult").items, []);
  assert.equal(status(await search(service, apiKey, user, replacement), 200, "SearchResult").items[0].id, first.id);
  report("CRUD, canonical replay, Unicode search and patch consistency");

  const unicodeUsers = ["scope-nfc", "scope-nfd"].map((id) => unicodeCases.find((entry) => entry.id === id).value);
  const unicodeTexts = [" Synthetic exact Caf\u00e9 🌱", " Synthetic exact Cafe\u0301 🌱"];
  const unicodeMetadata = { "Caf\u00e9": { spelling: "composed" }, "Cafe\u0301": { spelling: "decomposed" } };
  const unicodeKey = "quality-unicode-replay";
  assert.ok(unicodeUsers[0] !== unicodeUsers[1] && unicodeUsers[0].normalize() === unicodeUsers[1].normalize(),
    "Unicode fixture owners are canonically equivalent and exact-value distinct");
  assert.ok(unicodeTexts[0] !== unicodeTexts[1] && unicodeTexts[0].normalize() === unicodeTexts[1].normalize(),
    "Unicode fixture texts are canonically equivalent and exact-value distinct");
  const unicodeReceipts = [];
  for (const [index, owner] of unicodeUsers.entries()) {
    const created = status(await add(service, apiKey, owner, unicodeKey, unicodeTexts[index], unicodeMetadata), 201, "Receipt");
    unicodeReceipts.push(created);
    error(await add(service, apiKey, owner, unicodeKey, unicodeTexts[1 - index], unicodeMetadata), 409, "idempotency_conflict");
  }
  assert.notEqual(unicodeReceipts[0].id, unicodeReceipts[1].id, "canonically equivalent owner spellings remain separate");
  async function assertUnicodeRoundTrip() {
    for (const [index, owner] of unicodeUsers.entries()) {
      const { items } = status(await listing(service, apiKey, owner), 200, "ListResult");
      const expected = unicodeReceipts[index];
      assert.ok(items.length === 1 && items[0].id === expected.id, "exact Unicode owner lists only its own synthetic record");
      const record = status(await byId(service, apiKey, owner, expected.id), 200, "Memory");
      assert.ok(record.user_id === owner && record.text === unicodeTexts[index] && record.created_at === expected.created_at &&
        isDeepStrictEqual(record.metadata, unicodeMetadata), "exact Unicode owner, record text and metadata round trip");
      const replay = status(await add(service, apiKey, owner, unicodeKey, unicodeTexts[index], unicodeMetadata), 201, "Receipt");
      assert.ok(isDeepStrictEqual(replay, expected), "the exact Unicode request preserves its original receipt");
      error(await byId(service, apiKey, owner, unicodeReceipts[1 - index].id), 404, "not_found");
    }
  }
  await assertUnicodeRoundTrip();
  error(await listing(service, apiKey, unicodeUsers[0], 1, "opaque\0value"), 400, "validation_error");

  const scoped = await fixture.startScoped();
  const sameWorkspace = status(await add(scoped, apiKey, otherUser, "fixture-key", replacement), 201, "Receipt");
  const other = status(await add(scoped, workspaceBKey, user, "fixture-key", replacement), 201, "Receipt");
  assert.equal(new Set([first.id, sameWorkspace.id, other.id]).size, 3);
  for (const [key, owner, expected] of [[apiKey, user, first.id], [apiKey, otherUser, sameWorkspace.id], [workspaceBKey, user, other.id]]) {
    assert.deepEqual(status(await listing(scoped, key, owner), 200, "ListResult").items.map((item) => item.id), [expected]);
    assert.deepEqual(status(await search(scoped, key, owner, replacement), 200, "SearchResult").items.map((item) => item.id), [expected]);
  }
  for (const [key, owner] of [[apiKey, otherUser], [workspaceBKey, user]]) {
    const nonexisting = error(await byId(scoped, key, owner, randomUUID()), 404, "not_found");
    assert.equal(error(await byId(scoped, key, owner, first.id), 404, "not_found"), nonexisting);
    error(await byId(scoped, key, owner, first.id, "PATCH", { text: "synthetic forbidden edit" }), 404, "not_found");
    error(await byId(scoped, key, owner, first.id, "DELETE"), 404, "not_found");
  }
  assert.equal(status(await byId(scoped, apiKey, user, first.id), 200, "Memory").text, replacement);
  report("workspace and user scoping in each operation");

  const reference = "synthetic.Ref-Original_01~A";
  const sourceUser = "fixture-e01-reference";
  for (const invalid of [null, "", "a".repeat(129), "unsafe/reference", "trailing\n", "é"]) {
    error(await add(scoped, apiKey, sourceUser, "source-key", "sourcefixture", {}, invalid), 400, "validation_error");
  }
  const sourced = status(await add(scoped, apiKey, sourceUser, "source-key", "sourcefixture", {}, reference), 201, "Receipt");
  assert.deepEqual(Object.keys(sourced).sort(), ["created_at", "id"]);
  assert.deepEqual(status(await add(scoped, apiKey, sourceUser, "source-key", "sourcefixture", undefined, reference), 201, "Receipt"), sourced);
  for (const changed of [undefined, "synthetic.Ref-Changed"]) {
    error(await add(scoped, apiKey, sourceUser, "source-key", "sourcefixture", {}, changed), 409, "idempotency_conflict");
  }
  await assert.rejects(database.query("UPDATE lucid_memory.memories SET source_ref=$2 WHERE id=$1", [sourced.id, "bad\n"]),
    (failure) => failure.code === "23514" && failure.constraint === "memory_source_reference_format",
    "Migration 002 rejects a malformed source reference");
  const getScoped = (key, owner) => byId(scoped, key, owner, sourced.id);
  assert.equal(status(await getScoped(apiKey, sourceUser), 200, "Memory").source_ref, reference);
  assert.equal(status(await listing(scoped, apiKey, sourceUser), 200, "ListResult").items[0].source_ref, reference);
  assert.equal(status(await search(scoped, apiKey, sourceUser, "sourcefixture"), 200, "SearchResult").items[0].source_ref, reference);
  assert.deepEqual(status(await search(scoped, apiKey, sourceUser, reference), 200, "SearchResult").items, []);
  error(await getScoped(apiKey, otherUser), 404, "not_found");
  error(await getScoped(workspaceBKey, sourceUser), 404, "not_found");
  assert.deepEqual(status(await listing(scoped, workspaceBKey, sourceUser), 200, "ListResult").items, []);
  assert.deepEqual(status(await search(scoped, apiKey, otherUser, "sourcefixture"), 200, "SearchResult").items, []);
  error(await byId(scoped, apiKey, sourceUser, sourced.id, "PATCH", { source_ref: "replacement" }), 400, "validation_error");
  assert.equal(status(await byId(scoped, apiKey, sourceUser, sourced.id, "PATCH", { text: "editedsourcefixture" }), 200, "Memory").source_ref, reference);
  status(await byId(scoped, apiKey, sourceUser, sourced.id, "DELETE"), 204);
  const cleared = await database.query("SELECT source_ref, deleted_at FROM lucid_memory.memories WHERE id = $1", [sourced.id]);
  assert.equal(cleared.rows[0].source_ref, null);
  assert.ok(cleared.rows[0].deleted_at);
  await assert.rejects(database.query("UPDATE lucid_memory.memories SET source_ref=$2 WHERE id=$1", [sourced.id, reference]),
    (failure) => failure.code === "23514" && failure.constraint === "deleted_memory_has_no_source_reference");
  assert.deepEqual(status(await add(scoped, apiKey, sourceUser, "source-key", "sourcefixture", undefined, reference), 201, "Receipt"), sourced);
  error(await getScoped(apiKey, sourceUser), 404, "not_found");
  assert.deepEqual(status(await search(scoped, apiKey, sourceUser, "editedsourcefixture"), 200, "SearchResult").items, []);
  reportSource("scoped immutable source reference, unchanged receipts and scrubbed tombstone");

  const filterUser = "fixture-e04-source-filter";
  const exactRef = "Collection.Source-1";
  const variantRef = "collection.Source-1";
  const filterText = "syntheticsourcefilter";
  const addFilter = async (replay, source, { key = apiKey, owner = filterUser, text = filterText } = {}) =>
    status(await add(scoped, key, owner, replay, text, undefined, source), 201, "Receipt");
  const earliest = await addFilter("first-exact", exactRef);
  const newestExact = await addFilter("last-exact", exactRef);
  const variant = await addFilter("variant", variantRef);
  const unreferenced = await addFilter("unreferenced");
  const different = await addFilter("different-source", "Collection.Source-2");
  await addFilter("other-user", exactRef, { owner: otherUser });
  await addFilter("other-space", exactRef, { key: workspaceBKey });
  await addFilter("unmatched-text", exactRef, { text: "syntheticunrelated" });
  const deleted = await addFilter("deleted-source", exactRef);
  status(await byId(scoped, apiKey, filterUser, deleted.id, "DELETE"), 204);
  assert.deepEqual(await addFilter("deleted-source", exactRef), deleted);

  // Equal lexical rank makes pre-filter ordering and limit observable without relying on clock resolution.
  for (const [position, { id }] of [earliest, newestExact, variant, unreferenced, different].entries()) {
    await database.query("UPDATE lucid_memory.memories SET created_at = $2 WHERE id = $1",
      [id, new Date(Date.UTC(2026, 0, 2, 0, 0, position))]);
  }
  const resultIds = async (query, limit, source) =>
    status(await search(scoped, apiKey, filterUser, query, limit, source), 200, "SearchResult").items.map((item) => item.id);
  assert.deepEqual(await resultIds(filterText), [different.id, unreferenced.id, variant.id, newestExact.id, earliest.id]);
  assert.deepEqual(await resultIds(filterText, 1), [different.id]);
  assert.deepEqual(await resultIds(filterText, 1, exactRef), [newestExact.id]);
  assert.deepEqual(await resultIds(filterText, undefined, exactRef), [newestExact.id, earliest.id]);
  assert.deepEqual(await resultIds(filterText, undefined, variantRef), [variant.id]);
  assert.deepEqual(await resultIds(filterText, undefined, "COLLECTION.Source-1"), []);
  assert.deepEqual(await resultIds("!!!", undefined, exactRef), []);
  assert.deepEqual(await resultIds(exactRef, undefined, exactRef), []);
  const rankTerm = "sourceranktoken";
  const higherRank = await addFilter("source-higher-rank", exactRef, { text: `${rankTerm} ${rankTerm} ${rankTerm}` });
  const newerLowerRank = await addFilter("source-lower-rank", exactRef, { text: rankTerm });
  await database.query("UPDATE lucid_memory.memories SET created_at = $2 WHERE id = $1",
    [higherRank.id, "2026-01-02T00:00:00.000Z"]);
  await database.query("UPDATE lucid_memory.memories SET created_at = $2 WHERE id = $1",
    [newerLowerRank.id, "2026-01-02T00:00:01.000Z"]);
  assert.deepEqual(await resultIds(rankTerm, undefined, exactRef), [higherRank.id, newerLowerRank.id]);
  assert.deepEqual(await resultIds(rankTerm, 1, exactRef), [higherRank.id]);
  for (const invalid of [null, "", " ", "a".repeat(129), "invalid/source", "trailing\n", 12]) {
    error(await search(scoped, apiKey, filterUser, filterText, undefined, invalid), 400, "validation_error");
  }
  error(await search(scoped, apiKey, filterUser, undefined, undefined, exactRef), 400, "validation_error");
  const wrongRoute = endpoint + "?" + new URLSearchParams({ user_id: filterUser, source_ref: exactRef });
  error(await request(scoped, wrongRoute, { key: apiKey }), 400, "validation_error");
  console.log("E04 verified: source filtering applied exact scope and live text before ranking and limiting.");

  const describe = (source_filter_applied) => ({ mode: "lexical", matched_on: "live_text", source_filter_applied });
  for (const source of [undefined, exactRef, variantRef]) {
    const plain = status(await search(scoped, apiKey, filterUser, filterText, 2, source), 200, "SearchResult");
    assert.deepEqual(Object.keys(plain), ["items"]);
    assert.deepEqual(status(await search(scoped, apiKey, filterUser, filterText, 2, source, false), 200, "SearchResult"), plain);
    const explained = status(await search(scoped, apiKey, filterUser, filterText, 2, source, true), 200, "SearchResult");
    assert.deepEqual(explained, { items: plain.items, explanation: describe(source !== undefined) });
  }
  for (const [key, owner, text, source] of [
    [apiKey, filterUser, "!!!", exactRef],
    [apiKey, filterUser, filterText, "COLLECTION.Source-1"],
    [apiKey, otherUser, filterText, variantRef],
    [workspaceBKey, filterUser, filterText, variantRef],
  ]) {
    const empty = status(await search(scoped, key, owner, text, 2, source, true), 200, "SearchResult");
    assert.deepEqual(empty, { items: [], explanation: describe(true) });
  }
  for (const invalid of [null, 0, "true", {}]) {
    error(await search(scoped, apiKey, filterUser, filterText, 1, exactRef, invalid), 400, "validation_error");
  }
  const deniedExplanation = await search(scoped, undefined, filterUser, filterText, 1, exactRef, true);
  error(deniedExplanation, 401, "unauthenticated");
  assert.deepEqual(Object.keys(deniedExplanation.body), ["error"]);
  console.log("E06 verified: lexical explanation preserved scoped outcomes and disclosed only the executed match criteria.");

  const dateOwner = "fixture-e09-creation-cutoff";
  const dateTerm = "syntheticcreationcutoff";
  const cutoff = "2026-04-01T12:00:00.001Z";
  const beforeCutoff = "2026-04-01T12:00:00.000Z";
  const afterCutoff = "2026-04-01T12:00:00.002Z";
  const dateSource = "Synthetic.Dated-1";
  async function seedDated(label, createdAt, { text = dateTerm, key = apiKey, owner = dateOwner, source = dateSource } = {}) {
    const receipt = status(await add(scoped, key, owner, label, text, undefined, source), 201, "Receipt");
    // Set only the fixture's stored creation position, independently of host clock resolution.
    await database.query("UPDATE lucid_memory.memories SET created_at = $2 WHERE id = $1", [receipt.id, createdAt]);
    return receipt;
  }
  const older = await seedDated("dated-before", beforeCutoff, { text: `${dateTerm} ${dateTerm} ${dateTerm}` });
  const exact = await seedDated("dated-exact", cutoff);
  const newer = await seedDated("dated-after", afterCutoff);
  const wrongSource = await seedDated("dated-source", afterCutoff, { source: dateSource.toLowerCase() });
  const foreignUser = await seedDated("dated-foreign-user", afterCutoff, { owner: otherUser });
  const foreignSpace = await seedDated("dated-foreign-space", afterCutoff, { key: workspaceBKey });
  const liveRevision = await seedDated("dated-live-revision", afterCutoff, { text: `${dateTerm} datedpredecessor` });
  const retired = await seedDated("dated-deleted", afterCutoff);
  await seedDated("dated-text-mismatch", afterCutoff, { text: "datefixtureunrelated" });
  const runDated = async (from, { limit, source = dateSource, term = dateTerm, explain, key = apiKey, owner = dateOwner } = {}) =>
    status(await search(scoped, key, owner, term, limit, source, explain, from), 200, "SearchResult");
  const idsOf = (result) => result.items.map(({ id }) => id);
  const patchDated = async (receipt, text) => {
    const current = status(await byId(scoped, apiKey, dateOwner, receipt.id), 200, "Memory");
    return status(await byId(scoped, apiKey, dateOwner, receipt.id, "PATCH", {
      text, if_revision: current.revision, retain_previous: true,
    }), 200, "Memory");
  };
  const editedOlder = await patchDated(older, `${dateTerm} ${dateTerm} ${dateTerm} datedrevision`);
  assert.equal(editedOlder.created_at, beforeCutoff);
  assert.ok(editedOlder.updated_at > cutoff);
  await patchDated(liveRevision, "datedcurrentonly");
  const predecessor = status(await historyOf(scoped, apiKey, dateOwner, liveRevision.id), 200, "PreviousResult");
  assert.ok(predecessor.previous.text.includes("datedpredecessor"));
  status(await byId(scoped, apiKey, dateOwner, retired.id, "DELETE"), 204);
  assert.deepEqual(status(await add(scoped, apiKey, dateOwner, "dated-deleted", dateTerm, undefined, dateSource), 201, "Receipt"), retired);
  assert.deepEqual(idsOf(await runDated(undefined, { limit: 1 })), [older.id]);
  assert.deepEqual(idsOf(await runDated(undefined)), [older.id, newer.id, exact.id]);
  assert.deepEqual(idsOf(await runDated(cutoff, { limit: 1 })), [newer.id]);
  assert.deepEqual(idsOf(await runDated(cutoff)), [newer.id, exact.id]);
  assert.deepEqual(idsOf(await runDated(afterCutoff)), [newer.id]);
  assert.deepEqual(idsOf(await runDated(afterCutoff, { source: dateSource.toLowerCase() })), [wrongSource.id]);
  assert.deepEqual(idsOf(await runDated(cutoff, { owner: otherUser })), [foreignUser.id]);
  assert.deepEqual(idsOf(await runDated(cutoff, { key: workspaceBKey })), [foreignSpace.id]);
  assert.deepEqual(idsOf(await runDated(cutoff, { term: "datedpredecessor" })), []);
  assert.deepEqual(idsOf(await runDated(cutoff, { term: "!!!" })), []);
  assert.deepEqual(idsOf(await runDated("0001-01-01T00:00:00.000Z")), [older.id, newer.id, exact.id]);
  assert.deepEqual(await runDated("9999-12-31T23:59:59.999Z", { explain: true }), { items: [], explanation: describe(true) });
  assert.deepEqual(await runDated(cutoff, { explain: true }), { ...await runDated(cutoff), explanation: describe(true) });
  for (const invalid of [null, "0000-01-01T00:00:00.000Z", "2026-02-29T00:00:00.000Z", "2026-04-01T12:00:00.001+00:00", cutoff + "\n"]) {
    error(await search(scoped, apiKey, dateOwner, dateTerm, 1, dateSource, true, invalid), 400, "validation_error");
  }
  const datedList = endpoint + "?" + new URLSearchParams({ user_id: dateOwner, created_from: cutoff });
  error(await request(scoped, datedList, { key: apiKey }), 400, "validation_error");
  console.log("E09 verified: PostgreSQL applied inclusive creation time with scope, live text and source before ranking and limiting.");

  const metaOwner = "fixture-e11-metadata";
  const metaTerm = "syntheticmetadatarecall";
  const metaSource = "Synthetic.Meta-11";
  const metaKey = "Synthetic.Meta.Label-11";
  const metaValue = "Café.Label-11";
  const metaFrom = "2026-04-01T00:00:00.001Z";
  const filters = (key, value) => ({ key, value });
  const metaFilter = filters(metaKey, metaValue);
  const metaData = { [metaKey]: metaValue, count: "1", flag: "false", unset: "null", blank: "", line: "left\nright" };
  async function seedMetadata(label, metadata, { key = apiKey, owner = metaOwner, source = metaSource, text = metaTerm } = {}) {
    return status(await add(scoped, key, owner, `meta-${label}`, text, metadata, source), 201, "Receipt");
  }
  const wanted = await seedMetadata("literal", metaData);
  const higher = await seedMetadata("typed", { [metaKey]: metaValue.toLowerCase(), count: 1, flag: false, unset: null, blank: null },
    { text: `${metaTerm} ${metaTerm} ${metaTerm}` });
  const decomposed = await seedMetadata("normalized", { [metaKey]: metaValue.normalize("NFD"), blank: " " });
  await seedMetadata("nested", { Synthetic: { Meta: { "Label-11": metaValue } }, count: ["1"] });
  await seedMetadata("case", { [metaKey.toLowerCase()]: metaValue });
  const differentSource = await seedMetadata("source", { [metaKey]: metaValue }, { source: "Synthetic.Meta-Other" });
  const olderMatch = await seedMetadata("older", { [metaKey]: metaValue });
  await database.query("UPDATE lucid_memory.memories SET created_at = $2 WHERE id = $1",
    [olderMatch.id, "2026-04-01T00:00:00.000Z"]);
  const userMatch = await seedMetadata("other-user", { [metaKey]: metaValue }, { owner: otherUser });
  const workspaceMatch = await seedMetadata("other-workspace", { [metaKey]: metaValue }, { key: workspaceBKey });
  await seedMetadata("not-lexical", { [metaKey]: metaValue }, { text: "syntheticirrelevanttoken" });
  const runMeta = async (filter, { limit, source, from, explain, key = apiKey, owner = metaOwner, term = metaTerm } = {}) =>
    status(await search(scoped, key, owner, term, limit, source, explain, from, filter), 200, "SearchResult");
  const matchingIds = async (filter, options) => (await runMeta(filter, options)).items.map(({ id }) => id);
  assert.deepEqual(await matchingIds(undefined, { limit: 1 }), [higher.id]);
  const restricted = { source: metaSource, from: metaFrom };
  assert.deepEqual(await matchingIds(metaFilter, { ...restricted, limit: 1 }), [wanted.id]);
  assert.deepEqual(await matchingIds(metaFilter, restricted), [wanted.id]);
  assert.deepEqual(new Set(await matchingIds(metaFilter, { from: metaFrom })), new Set([wanted.id, differentSource.id]));
  assert.deepEqual(new Set(await matchingIds(metaFilter, { source: metaSource })), new Set([wanted.id, olderMatch.id]));
  assert.deepEqual(await matchingIds(metaFilter, { owner: otherUser }), [userMatch.id]);
  assert.deepEqual(await matchingIds(metaFilter, { key: workspaceBKey }), [workspaceMatch.id]);
  assert.deepEqual(await matchingIds(filters(metaKey, metaValue.normalize("NFD"))), [decomposed.id]);
  assert.deepEqual(await matchingIds(filters(metaKey, metaValue.toLowerCase())), [higher.id]);
  for (const [key, value] of Object.entries({ count: "1", flag: "false", unset: "null", blank: "" })) {
    assert.deepEqual(await matchingIds(filters(key, value)), [wanted.id]);
  }
  assert.deepEqual(await matchingIds(filters("blank", " ")), [decomposed.id]);
  assert.deepEqual(await matchingIds(filters("line", "left\nright")), [wanted.id]);
  assert.deepEqual(await matchingIds(filters("line", "leftright")), []);
  assert.deepEqual(await matchingIds(filters("missing", "")), []);
  assert.deepEqual(await matchingIds(metaFilter, { term: "!!!" }), []);
  const explainedMeta = await runMeta(metaFilter, { ...restricted, explain: true });
  assert.deepEqual(explainedMeta, { ...await runMeta(metaFilter, restricted), explanation: describe(true) });

  const changedMeta = await seedMetadata("changed", { tag: "previous-meta" });
  const currentMeta = status(await byId(scoped, apiKey, metaOwner, changedMeta.id), 200, "Memory");
  assert.deepEqual(await matchingIds(filters("tag", "previous-meta")), [changedMeta.id]);
  status(await byId(scoped, apiKey, metaOwner, changedMeta.id, "PATCH", {
    metadata: { tag: "live-meta" }, if_revision: currentMeta.revision, retain_previous: true,
  }), 200, "Memory");
  const previousMeta = status(await historyOf(scoped, apiKey, metaOwner, changedMeta.id), 200, "PreviousResult");
  assert.deepEqual(previousMeta.previous.metadata, { tag: "previous-meta" });
  assert.deepEqual(await matchingIds(filters("tag", "previous-meta")), []);
  assert.deepEqual(await matchingIds(filters("tag", "live-meta")), [changedMeta.id]);
  const retiredMeta = await seedMetadata("deleted", { tag: "deleted-meta" });
  status(await byId(scoped, apiKey, metaOwner, retiredMeta.id, "DELETE"), 204);
  assert.deepEqual(await seedMetadata("deleted", { tag: "deleted-meta" }), retiredMeta);
  assert.deepEqual(await matchingIds(filters("tag", "deleted-meta")), []);

  for (const invalid of [null, { key: "", value: "" }, { key: metaKey, value: 1 }, { key: metaKey, value: "", extra: true }]) {
    error(await search(scoped, apiKey, metaOwner, metaTerm, undefined, undefined, undefined, undefined, invalid), 400, "validation_error");
  }
  console.log("E11 verified: PostgreSQL applied exact scoped metadata strings to live lexical matches before rank and limit.");

  const editOwner = "fixture-e02-concurrent";
  const editSeed = status(await add(scoped, apiKey, editOwner, "edit-race", "revisionbaseline", {}, reference), 201, "Receipt");
  const editId = editSeed.id;
  const startEdit = status(await byId(scoped, apiKey, editOwner, editId), 200, "Memory");
  assert.match(startEdit.revision, /^[a-f0-9-]{36}$/);
  assert.equal(status(await listing(scoped, apiKey, editOwner), 200, "ListResult").items[0].revision, startEdit.revision);
  assert.equal(status(await search(scoped, apiKey, editOwner, "revisionbaseline"), 200, "SearchResult").items[0].revision, startEdit.revision);
  const patchEdit = (body, key = apiKey, owner = editOwner) => byId(scoped, key, owner, editId, "PATCH", body);
  for (const invalid of [{ if_revision: startEdit.revision }, { text: "bad edit", if_revision: null },
    { text: "bad edit", if_revision: "bad" }]) error(await patchEdit(invalid), 400, "validation_error");
  const held = await database.connect();
  let competingEdits;
  try {
    await held.query("BEGIN");
    await held.query("SELECT id FROM lucid_memory.memories WHERE id = $1 FOR UPDATE", [editId]);
    competingEdits = Promise.allSettled(["revisionwinnera", "revisionwinnerb"].map((text) =>
      patchEdit({ text, if_revision: startEdit.revision.toUpperCase() })));
    await until(async () => {
      const { rows: [waiters] } = await database.query(`
        SELECT count(*)::integer AS count FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%AS matches%'
      `);
      return waiters.count === 2;
    }, "two independently blocked scoped edits", 3000);
  } finally {
    await held.query("ROLLBACK");
    held.release();
  }
  const edits = (await competingEdits).map((reply) => {
    assert.equal(reply.status, "fulfilled");
    return reply.value;
  });
  assert.deepEqual(edits.map((result) => result.status).sort(), [200, 409]);
  const winner = status(edits.find((result) => result.status === 200), 200, "Memory");
  assert.notEqual(winner.revision, startEdit.revision);
  assert.equal(winner.source_ref, reference);
  const stale = edits.find((result) => result.status === 409);
  error(stale, 409, "revision_conflict");
  assert.deepEqual(Object.keys(stale.body.error).sort(), ["code", "message", "request_id"]);
  assert.ok(!stale.raw.includes(winner.revision) && !stale.raw.includes(startEdit.revision));
  assert.deepEqual(status(await byId(scoped, apiKey, editOwner, editId), 200, "Memory"), winner);
  error(await patchEdit({ text: "forbidden overwrite", if_revision: startEdit.revision }, apiKey, otherUser), 404, "not_found");
  error(await patchEdit({ text: "forbidden overwrite", if_revision: startEdit.revision }, workspaceBKey), 404, "not_found");
  const unconditional = status(await patchEdit({ text: winner.text }), 200, "Memory");
  assert.notEqual(unconditional.revision, winner.revision, "Every successful edit invalidates its old token.");
  error(await patchEdit({ text: "stale after unconditional", if_revision: winner.revision }), 409, "revision_conflict");
  const edited = status(await patchEdit({ text: "revisionkept", if_revision: unconditional.revision }), 200, "Memory");
  assert.notEqual(edited.revision, unconditional.revision);
  assert.deepEqual(status(await add(scoped, apiKey, editOwner, "edit-race", "revisionbaseline", {}, reference), 201, "Receipt"), editSeed);
  reportRevision("one concurrent conditional edit won and scoped conflicts preserved state");

  const historyOwner = "fixture-e03-history";
  const originalMetadata = { keeper: "synthetic-history-metadata" };
  const historySeed = status(await add(scoped, apiKey, historyOwner, "history-fixture", "historyseed", originalMetadata), 201, "Receipt");
  const historyId = historySeed.id;
  const liveHistory = () => byId(scoped, apiKey, historyOwner, historyId);
  const patchHistory = (body) => byId(scoped, apiKey, historyOwner, historyId, "PATCH", body);
  const inspectHistory = async () => status(await historyOf(scoped, apiKey, historyOwner, historyId), 200, "PreviousResult");
  const snapshotOf = (record) => ({ revision: record.revision, text: record.text, metadata: record.metadata, updated_at: record.updated_at });
  const seedState = status(await liveHistory(), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: seedState.revision, previous: null });
  for (const invalid of [{ text: "unlocked opt in", retain_previous: true },
    { if_revision: seedState.revision, retain_previous: true },
    { text: "bad retain flag", if_revision: seedState.revision, retain_previous: "true" }]) {
    error(await patchHistory(invalid), 400, "validation_error");
  }
  const ordinary = status(await patchHistory({ text: "historyordinary" }), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: ordinary.revision, previous: null });
  const retained = status(await patchHistory({ text: "historyone", metadata: { mark: 1 },
    if_revision: ordinary.revision, retain_previous: true }), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: retained.revision, previous: snapshotOf(ordinary) });
  const latest = status(await patchHistory({ text: "historytwo", metadata: { mark: 2 },
    if_revision: retained.revision, retain_previous: true }), 200, "Memory");
  const kept = { current_revision: latest.revision, previous: snapshotOf(retained) };
  assert.deepEqual(await inspectHistory(), kept);
  error(await patchHistory({ text: "stale history", if_revision: retained.revision, retain_previous: true }), 409, "revision_conflict");
  assert.deepEqual(await inspectHistory(), kept);
  error(await historyOf(scoped, apiKey, otherUser, historyId), 404, "not_found");
  error(await historyOf(scoped, workspaceBKey, historyOwner, historyId), 404, "not_found");
  assert.deepEqual(status(await search(scoped, apiKey, historyOwner, "historyone"), 200, "SearchResult").items, []);
  assert.deepEqual(status(await search(scoped, apiKey, historyOwner, "historyone", undefined, undefined, true), 200, "SearchResult"),
    { items: [], explanation: describe(false) });
  const publicCurrent = status(await liveHistory(), 200, "Memory");
  assert.equal(publicCurrent.text, "historytwo");
  assert.ok(Object.keys(publicCurrent).every((key) => !key.startsWith("previous")), "History stays out of ordinary reads.");

  const clearedHistoryState = status(await patchHistory({ text: "historycleared", retain_previous: false }), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: clearedHistoryState.revision, previous: null });
  const historyFinal = status(await patchHistory({ text: "historyretained", if_revision: clearedHistoryState.revision,
    retain_previous: true }), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: historyFinal.revision, previous: snapshotOf(clearedHistoryState) });

  const pagingUser = "fixture-pages";
  const tiedText = "synthetictie";
  const pageReceipts = await Promise.all(["page-a", "page-b", "page-c"].map(async (key) =>
    status(await add(service, apiKey, pagingUser, key, tiedText), 201, "Receipt")));
  await database.query("UPDATE lucid_memory.memories SET created_at = $3 WHERE workspace_id = $1 AND user_id = $2",
    [workspace, pagingUser, "2026-01-02T03:04:05.678Z"]);
  const order = pageReceipts.map((record) => record.id).sort().reverse();
  const page1 = status(await listing(service, apiKey, pagingUser, 1), 200, "ListResult");
  assert.deepEqual(page1.items.map((item) => item.id), order.slice(0, 1));
  assert.ok(page1.next_cursor);
  assert.deepEqual(status(await listing(service, apiKey, pagingUser, 2, page1.next_cursor), 200, "ListResult").items.map((item) => item.id),
    order.slice(1));
  assert.deepEqual(status(await search(service, apiKey, pagingUser, tiedText, 2), 200, "SearchResult").items.map((item) => item.id), order.slice(0, 2));
  error(await listing(scoped, apiKey, otherUser, 1, page1.next_cursor), 400, "invalid_cursor");
  error(await listing(scoped, workspaceBKey, pagingUser, 1, page1.next_cursor), 400, "invalid_cursor");
  error(await listing(service, apiKey, pagingUser, 1, page1.next_cursor + "x"), 400, "invalid_cursor");
  report("stable timestamp ties, FTS ties and scope-bound cursors");
  await proveDefaultPageSize({ service, database, apiKey, workspace });

  const continuationOwner = "fixture-page-continuation";
  const continuationText = "Synthetic pagination fixture";
  const timestamps = ["2026-01-02T03:04:05.679Z", "2026-01-02T03:04:05.678Z", "2026-01-02T03:04:05.677Z"];
  const continuationIds = (await Promise.all(Array.from({ length: 7 }, (_, index) =>
    add(service, apiKey, continuationOwner, `continuation-${index}`, continuationText)
      .then((result) => status(result, 201, "Receipt").id)))).sort();
  // UUIDs deliberately increase in older timestamp buckets to distinguish the two cursor keys.
  const [a, b, c, d, e, f, g] = continuationIds;
  const expectedPages = [[c, b, a], [f, e, d], [g]].flatMap((ids, bucket) =>
    ids.map((id) => [id, timestamps[bucket]]));
  const neighboringIds = await Promise.all([
    add(scoped, apiKey, otherUser, "continuation-neighbor", continuationText),
    add(scoped, workspaceBKey, continuationOwner, "continuation-neighbor", continuationText),
  ]).then((results) => results.map((result) => status(result, 201, "Receipt").id));
  const positions = [...expectedPages, ...neighboringIds.map((id) => [id, timestamps[0]])];
  const positioned = await database.query(`UPDATE lucid_memory.memories AS memories SET created_at = fixture.created_at
    FROM unnest($1::uuid[], $2::timestamptz[]) AS fixture(id, created_at) WHERE memories.id = fixture.id`,
  [positions.map(([id]) => id), positions.map(([, createdAt]) => createdAt)]);
  assert.equal(positioned.rowCount, positions.length, "Position every pagination fixture record");
  status(await byId(service, apiKey, continuationOwner, e, "DELETE"), 204);
  const livePositions = expectedPages.filter(([id]) => id !== e);
  const paginationCursors = [];
  async function checkedPage(limit, cursor, expected, terminal, message) {
    const { items, next_cursor: next } = status(await listing(service, apiKey, continuationOwner, limit, cursor), 200, "ListResult");
    assert.deepEqual(items.map(({ id, created_at }) => [id, created_at]), expected, message);
    assert.ok(terminal ? next === null : typeof next === "string" && next.length > 0 && next !== cursor,
      terminal ? "Terminal pagination cursor must be null" : "Pagination cursor must advance");
    if (next) paginationCursors.push(next);
    return next;
  }
  const anchor = await checkedPage(2, undefined, livePositions.slice(0, 2), false, "First pagination page preserves the newest tie");
  const middle = await checkedPage(2, anchor, livePositions.slice(2, 4), false, "Pagination must continue across the timestamp and UUID boundary");
  await checkedPage(2, middle, livePositions.slice(4), true, "Full terminal pagination page excludes the deleted row");
  status(await byId(service, apiKey, continuationOwner, b, "DELETE"), 204);

  await database.query(`
    CREATE FUNCTION lucid_memory.phase1a_receipt_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.idempotency_key IN ('concurrent-key', 'conflicting-concurrent-key', 'lost-response-key', 'drain-create-key') THEN
          PERFORM pg_advisory_xact_lock(806501, 2);
        END IF;
        RETURN NEW;
      END;
    $$;
    CREATE TRIGGER phase1a_receipt_barrier BEFORE INSERT ON lucid_memory.add_receipts
      FOR EACH ROW EXECUTE FUNCTION lucid_memory.phase1a_receipt_barrier();
  `);
  async function behindReceiptBarrier(check, actions) {
    const control = await database.connect();
    let locked = false;
    let released = false;
    try {
      await control.query("SELECT pg_advisory_lock(806501, 2)");
      locked = true;
      await actions(async (count, timeout = 2_000) => until(async () => {
        const { rows: [waiters] } = await control.query({
          text: `SELECT count(*)::integer AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND state = 'active' AND wait_event_type = 'Lock' AND wait_event = 'advisory'
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
              AND query LIKE '%INSERT INTO lucid_memory.add_receipts%'`,
          query_timeout: 250,
        });
        return waiters.count === count;
      }, check, timeout));
    } finally {
      try {
        if (locked) {
          const { rows: [result] } = await control.query({
            text: "SELECT pg_advisory_unlock(806501, 2) AS released",
            query_timeout: 250,
          });
          released = result.released;
          assert.equal(released, true, "receipt advisory barrier must unlock");
        }
      } finally {
        control.release(!released);
      }
    }
  }

  let competingCalls;
  await behindReceiptBarrier("two independent receipt transactions", async (wait) => {
    competingCalls = Promise.all([add(service, apiKey, user, "concurrent-key"), add(service, apiKey, user, "concurrent-key")]);
    void competingCalls.catch(() => {}); // Preserve the assertion path if a caller fails before the barrier opens.
    await wait(2);
  });
  const competing = await competingCalls;
  const concurrent = status(competing[0], 201, "Receipt");
  assert.deepEqual(concurrent, status(competing[1], 201, "Receipt"));
  const { rows: [dupes] } = await database.query(`SELECT
    (SELECT count(*)::integer FROM lucid_memory.add_receipts WHERE workspace_id=$1 AND user_id=$2 AND idempotency_key=$3) AS receipts,
    (SELECT count(*)::integer FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2 AND text=$4) AS memories`,
    [workspace, user, "concurrent-key", content]);
  assert.deepEqual(dupes, { receipts: 1, memories: 1 });

  const conflictingOwner = "fixture-conflicting-replay";
  const conflictingKey = "conflicting-concurrent-key";
  const payloads = ["syntheticracefirst", "syntheticracesecond"];
  const submitConflicting = (text) => add(service, apiKey, conflictingOwner, conflictingKey, text);
  const assertCreateConflict = (response) => {
    const message = error(response, 409, "idempotency_conflict");
    assert.ok(message === "The idempotency key already identifies a different request.", "create conflict has a generic message");
  };
  let conflictingCalls;
  await behindReceiptBarrier("two independent transactions sharing a key with different payloads", async (wait) => {
    conflictingCalls = Promise.all(payloads.map(submitConflicting));
    void conflictingCalls.catch(() => {});
    await wait(2);
  });
  const conflicting = await conflictingCalls;
  assert.deepEqual(conflicting.map((reply) => reply.status).sort(), [201, 409], "one successful create and one conflict");
  const winningIndex = conflicting.findIndex((reply) => reply.status === 201);
  const losingIndex = 1 - winningIndex;
  const winningReceipt = status(conflicting[winningIndex], 201, "Receipt");
  assert.ok(Object.keys(winningReceipt).sort().join(",") === "created_at,id", "the winning receipt is content-free");
  assertCreateConflict(conflicting[losingIndex]);
  async function assertConflictingReplay() {
    const replay = status(await submitConflicting(payloads[winningIndex]), 201, "Receipt");
    assert.ok(Object.keys(replay).sort().join(",") === "created_at,id" &&
      replay.id === winningReceipt.id && replay.created_at === winningReceipt.created_at, "the winning create replays its original receipt");
    assertCreateConflict(await submitConflicting(payloads[losingIndex]));
    const { items } = status(await listing(service, apiKey, conflictingOwner), 200, "ListResult");
    assert.equal(items.length, 1, "the race leaves a sole scoped memory");
    assert.ok(items[0].id === winningReceipt.id && items[0].text === payloads[winningIndex] &&
      items[0].created_at === winningReceipt.created_at, "the saved row is the winning create");
    const { rows: [persisted] } = await database.query(`
      SELECT
        (SELECT count(*)::integer FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2) AS memories,
        count(*)::integer AS receipts,
        count(*) FILTER (WHERE idempotency_key=$3 AND memory_id=$4 AND created_at=$5)::integer AS linked
      FROM lucid_memory.add_receipts WHERE workspace_id=$1 AND user_id=$2
    `, [workspace, conflictingOwner, conflictingKey, winningReceipt.id, winningReceipt.created_at]);
    assert.deepEqual(persisted, { memories: 1, receipts: 1, linked: 1 }, "one scoped memory and its original receipt");
  }
  await assertConflictingReplay();

  const rollbackText = "syntheticrollback";
  await database.query("ALTER TABLE lucid_memory.memories ADD CONSTRAINT phase1a_rollback CHECK (text <> 'syntheticrollback')");
  error(await add(service, apiKey, user, "rollback-key", rollbackText), 500, "internal_error");
  const { rows: [rollback] } = await database.query("SELECT count(*)::integer AS receipts FROM lucid_memory.add_receipts WHERE idempotency_key=$1",
    ["rollback-key"]);
  assert.equal(rollback.receipts, 0);
  assert.deepEqual(status(await search(service, apiKey, user, rollbackText), 200, "SearchResult").items, []);
  await database.query("ALTER TABLE lucid_memory.memories DROP CONSTRAINT phase1a_rollback");
  status(await add(service, apiKey, user, "rollback-key", rollbackText), 201, "Receipt");
  let lostId;
  await behindReceiptBarrier("the submitted write before losing its response", async (wait) => {
    const payload = JSON.stringify({ user_id: user, text: "syntheticlostresponse" });
    const abandoned = socketRequest(service + endpoint, { method: "POST", headers: {
      authorization: `Bearer ${apiKey}`, "idempotency-key": "lost-response-key",
      "content-type": "application/json", "content-length": Buffer.byteLength(payload),
    } });
    abandoned.on("error", () => {});
    try {
      abandoned.end(payload);
      await wait(1);
    } finally {
      abandoned.destroy();
    }
  });
  await until(async () => {
    const { rows: [record] } = await database.query(`SELECT memory_id FROM lucid_memory.add_receipts
      WHERE workspace_id=$1 AND user_id=$2 AND idempotency_key=$3`, [workspace, user, "lost-response-key"]);
    lostId = record?.memory_id;
    return Boolean(lostId);
  }, "commit of the request whose response was lost");
  report("concurrent receipt arbitration, database-triggered rollback and a lost response");

  const drainOwner = "fixture-drain-create";
  const drainKey = "drain-create-key";
  const drainText = "Synthetic in-flight create";
  const submitDrain = () => add(service, apiKey, drainOwner, drainKey, drainText);
  const draining = child;
  let drainOutput = "";
  const observeDrain = (chunk) => { drainOutput += chunk.toString(); };
  const sawDrainEvent = (event) => drainOutput.split("\n").includes(JSON.stringify({ event }));
  let submittedAt;
  let signaledAt;
  let submitted;
  let drained;
  draining.stdout.on("data", observeDrain);
  try {
    await behindReceiptBarrier("the in-flight create receipt INSERT during shutdown", async (wait) => {
      submittedAt = performance.now();
      submitted = submitDrain().catch(() => null);
      await wait(1, 1_500);
      drained = once(draining, "close", { signal: AbortSignal.timeout(5_000) });
      void drained.catch(() => {});
      signaledAt = performance.now();
      assert.equal(draining.kill("SIGTERM"), true, "signal the draining service once");
      await until(() => sawDrainEvent("service_stopping"), "the service to start draining",
        2_000 - (performance.now() - submittedAt));
      assert.equal(draining.exitCode, null, "service remains live while its create is blocked");
      assert.equal(draining.signalCode, null, "service handled SIGTERM while its create is blocked");
    });
    assert.ok(performance.now() - submittedAt < 2_500, "release the receipt barrier before the PostgreSQL lock timeout");
    assert.deepEqual(await drained, [0, null], "the draining service exits cleanly");
    assert.ok(performance.now() - signaledAt < 5_000, "the draining service exits before its soft deadline");
    assert.ok(sawDrainEvent("service_stopped"), "the draining service completed shutdown");
  } finally {
    draining.stdout.off("data", observeDrain);
  }
  const drainedReply = await submitted;
  assert.equal(drainedReply?.status, 201, "in-flight create must finish with HTTP 201 during shutdown");
  const drainedReceipt = status(drainedReply, 201, "Receipt");
  assert.deepEqual(Object.keys(drainedReceipt).sort(), ["created_at", "id"], "drained create receipt is content-free");
  async function assertDrainedCreate(message) {
    const { rows: [persisted] } = await database.query(`
      WITH scoped AS (
        SELECT id, created_at, text, deleted_at FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2
      )
      SELECT (SELECT count(*)::integer FROM scoped) AS memories, count(*)::integer AS receipts,
        count(*) FILTER (WHERE receipt.idempotency_key=$3 AND receipt.memory_id=$4 AND receipt.created_at=$5 AND EXISTS (
          SELECT 1 FROM scoped WHERE id=receipt.memory_id AND created_at=$5 AND text=$6 AND deleted_at IS NULL
        ))::integer AS linked
      FROM lucid_memory.add_receipts AS receipt WHERE workspace_id=$1 AND user_id=$2
    `, [workspace, drainOwner, drainKey, drainedReceipt.id, drainedReceipt.created_at, drainText]);
    assert.deepEqual(persisted, { memories: 1, receipts: 1, linked: 1 }, message);
  }
  await assertDrainedCreate("drained create must persist one linked record and receipt before replay");
  child = await start();
  assert.notEqual(child.pid, draining.pid, "restart the standalone service");
  status(await request(service, "/ready"), 200, "Status");
  const drainedRecord = status(await byId(service, apiKey, drainOwner, drainedReceipt.id), 200, "Memory");
  assert.ok(drainedRecord.id === drainedReceipt.id && drainedRecord.created_at === drainedReceipt.created_at &&
    drainedRecord.user_id === drainOwner && drainedRecord.text === drainText, "restart reads the exact drained record");
  const drainedReplay = status(await submitDrain(), 201, "Receipt");
  assert.ok(isDeepStrictEqual(drainedReplay, drainedReceipt), "restart replays the original drained receipt");
  await assertDrainedCreate("drained create replay must keep one linked record and receipt");
  await database.query("DROP TRIGGER phase1a_receipt_barrier ON lucid_memory.add_receipts; DROP FUNCTION lucid_memory.phase1a_receipt_barrier()");
  console.log("Create replay verified: a blocked HTTP create finished during graceful shutdown and kept its exact record and receipt after restart.");

  const forcedOwner = "fixture-forced-drain";
  const forcedKey = "forced-incomplete-create";
  const payload = JSON.stringify({ user_id: forcedOwner, text: "Synthetic incomplete create" });
  const forced = child;
  let forcedOutput = "";
  const observeForced = (chunk) => { forcedOutput += chunk.toString(); };
  const sawForcedEvent = (event) => forcedOutput.split("\n").includes(JSON.stringify({ event }));
  forced.stdout.on("data", observeForced);

  const partialCreate = socketRequest(service + endpoint, { method: "POST", headers: {
    authorization: `Bearer ${apiKey}`, "idempotency-key": forcedKey,
    "content-type": "application/json", "content-length": Buffer.byteLength(payload) + 1, expect: "100-continue",
  } });
  let socket;
  let socketClosedAt;
  let requestClosed = false;
  let acceptedHeaders = false;
  const finalStatuses = [];
  partialCreate.once("socket", (assigned) => {
    socket = assigned;
    assigned.once("close", () => { socketClosedAt = performance.now(); });
  });
  partialCreate.once("continue", () => { acceptedHeaders = true; });
  partialCreate.once("close", () => { requestClosed = true; });
  partialCreate.on("error", () => {});
  partialCreate.on("response", (response) => {
    finalStatuses.push(response.statusCode);
    response.resume();
  });

  async function assertForcedCreateAbsent(message) {
    const { rows: [persisted] } = await database.query(`
      SELECT
        (SELECT count(*)::integer FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2) AS memories,
        count(*)::integer AS receipts,
        count(*) FILTER (WHERE idempotency_key=$3)::integer AS matching
      FROM lucid_memory.add_receipts WHERE workspace_id=$1 AND user_id=$2
    `, [workspace, forcedOwner, forcedKey]);
    assert.deepEqual(persisted, { memories: 0, receipts: 0, matching: 0 }, message);
  }

  try {
    partialCreate.flushHeaders();
    await until(() => acceptedHeaders || requestClosed, "accepted headers for the incomplete create", 2_000);
    assert.ok(acceptedHeaders && socket && !socket.destroyed, "the service accepts headers on the owned active socket");
    // The JSON is complete, but the advertised trailing whitespace byte never arrives.
    assert.equal(partialCreate.write(payload), true, "the valid JSON portion is queued without backpressure");
    assert.equal(partialCreate.writableEnded, false, "the active request body remains unfinished before shutdown");
    assert.equal(socketClosedAt, undefined);
    assert.deepEqual(finalStatuses, []);

    const closed = once(forced, "close", { signal: AbortSignal.timeout(8_500) });
    void closed.catch(() => {});
    const signaledAt = performance.now();
    assert.equal(forced.kill("SIGTERM"), true, "signal the forced-drain service once");
    await until(() => sawForcedEvent("service_stopping"), "the forced drain to start", 2_000);
    assert.equal(forced.exitCode, null, "the incomplete request keeps the service in its drain window");
    assert.equal(socketClosedAt, undefined, "the active socket is not closed as an idle connection");
    await until(() => socketClosedAt !== undefined, "the soft shutdown deadline to close the owned active socket", 8_000);
    const socketDelay = socketClosedAt - signaledAt;
    assert.ok(socketDelay >= 4_750 && socketDelay < 7_000,
      "the owned socket closes at the forced drain deadline before the hard exit limit");
    assert.deepEqual(finalStatuses, [], "no final response is sent for the incomplete create");
    assert.deepEqual(await closed, [1, null], "forced drain exits with status 1 after closing the incomplete create");
    const exitDelay = performance.now() - signaledAt;
    assert.ok(exitDelay < 7_000, "the forced drain completes before the hard exit limit");
    assert.ok(sawForcedEvent("service_stopped"), "forced drain completes ordinary cleanup before exit");
    assert.equal(sawForcedEvent("service_shutdown_failed"), false);
    await assertForcedCreateAbsent("forced drain leaves no scoped record or receipt");
    console.log(`Forced drain timing: socket ${Math.round(socketDelay)} ms, process exit ${Math.round(exitDelay)} ms after SIGTERM.`);
  } finally {
    forced.stdout.off("data", observeForced);
    partialCreate.destroy();
    await until(() => requestClosed, "the owned incomplete client request to close", 2_000);
  }
  child = await start();
  assert.notEqual(child.pid, forced.pid, "restart the standalone service after forced drain");
  status(await request(service, "/ready"), 200, "Status");
  assert.deepEqual(status(await listing(service, apiKey, forcedOwner), 200, "ListResult").items, [],
    "the restarted service exposes no record for the incomplete create");
  await assertForcedCreateAbsent("restart confirms zero scoped records and receipts after forced drain");
  console.log("Forced drain verified: the incomplete HTTP create closed before the hard limit with no record or receipt, and restart was ready.");

  status(await byId(service, apiKey, user, first.id, "DELETE"), 204);
  const tombstoneSql = `SELECT text IS NULL AND metadata IS NULL AND search_vector IS NULL AS cleared,
    deleted_at FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2 AND id=$3`;
  const { rows: [tombstone] } = await database.query(tombstoneSql, [workspace, user, first.id]);
  assert.ok(tombstone.cleared);
  assert.ok(tombstone.deleted_at);
  status(await byId(service, apiKey, user, first.id, "DELETE"), 204);
  assert.deepEqual((await database.query(tombstoneSql, [workspace, user, first.id])).rows[0], tombstone);
  error(await byId(service, apiKey, user, first.id), 404, "not_found");
  error(await byId(service, apiKey, user, first.id, "PATCH", { text: replacement }), 404, "not_found");
  assert.deepEqual(status(await search(service, apiKey, user, replacement), 200, "SearchResult").items, []);
  assert.ok(status(await listing(service, apiKey, user), 200, "ListResult").items.every((item) => item.id !== first.id));
  report("content-free deletion and idempotent tombstone");

  const interrupted = once(child, "close");
  child.kill("SIGKILL");
  assert.equal((await interrupted)[1], "SIGKILL");
  const oldPid = child.pid;
  child = await start();
  assert.notEqual(child.pid, oldPid);
  status(await request(service, "/ready"), 200, "Status");
  assert.equal(status(await byId(service, apiKey, user, concurrent.id), 200, "Memory").id, concurrent.id);
  assert.deepEqual(status(await add(service, apiKey, user, "concurrent-key", content, {}), 201, "Receipt"), concurrent);
  await assertConflictingReplay();
  console.log("Create replay verified: concurrent different-payload creates left one linked row and receipt through restart.");
  assert.equal(status(await add(service, apiKey, user, "lost-response-key", "syntheticlostresponse"), 201, "Receipt").id, lostId);
  assert.deepEqual(status(await add(service, apiKey, user, "fixture-key", content, { z: [1, 2], a: true }), 201, "Receipt"), first);
  error(await byId(service, apiKey, user, first.id), 404, "not_found");
  assert.deepEqual(status(await listing(service, apiKey, pagingUser, 2, page1.next_cursor), 200, "ListResult").items.map((item) => item.id), order.slice(1));
  report("process interruption, retained data, replay and stable cursor after restart");
  error(await byId(service, apiKey, continuationOwner, b), 404, "not_found");
  const resumed = await checkedPage(2, anchor, livePositions.slice(2, 4), false, "Deleted pagination anchor resumes after restart");
  await checkedPage(2, resumed, livePositions.slice(4), true, "Full terminal page stays stable after restart");
  const resized = await checkedPage(3, anchor, livePositions.slice(2, 5), false, "Resumed pagination accepts a larger page size");
  await checkedPage(1, resized, livePositions.slice(5), true, "Resized pagination reaches the same terminal record");
  console.log("Pagination verified: HTTP traversed fixed timestamp ties and a deleted cursor anchor across restart.");
  await assertUnicodeRoundTrip();
  console.log("Unicode persistence verified: exact owner scope, text, metadata keys and original receipts survived restart.");

  assert.deepEqual(status(await byId(service, apiKey, editOwner, editId), 200, "Memory"), edited);
  status(await byId(service, apiKey, editOwner, editId, "DELETE"), 204);
  error(await byId(service, apiKey, editOwner, editId, "PATCH", { text: "late edit", if_revision: edited.revision }), 404, "not_found");
  const { rows: [clearedEdit] } = await database.query("SELECT edit_revision FROM lucid_memory.memories WHERE id = $1", [editId]);
  assert.equal(clearedEdit.edit_revision, null);
  await assert.rejects(database.query("UPDATE lucid_memory.memories SET edit_revision=$2 WHERE id=$1", [editId, edited.revision]),
    (failure) => failure.code === "23514" && failure.constraint === "deleted_memory_has_no_edit_revision",
    "Migration 003 rejects an edit revision on a tombstone");
  reportRevision("service restart kept the edit token and deletion scrubbed it");

  const retainedHistory = status(await historyOf(service, apiKey, historyOwner, historyId), 200, "PreviousResult");
  assert.deepEqual(retainedHistory, { current_revision: historyFinal.revision, previous: snapshotOf(clearedHistoryState) });

  // This restarted service shuts down gracefully so its timeout path is included in V8 coverage.
  const lockEdit = { text: "historyafterlock", if_revision: historyFinal.revision, retain_previous: true };
  const writeThroughService = () => byId(service, apiKey, historyOwner, historyId, "PATCH", lockEdit);
  const historyLock = await database.connect();
  try {
    await historyLock.query("BEGIN");
    const locked = await historyLock.query(`
      SELECT id FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2 AND id = $3 FOR UPDATE
    `, [workspace, historyOwner, historyId]);
    assert.equal(locked.rowCount, 1, "the fixture's saved history row is locked");
    const reply = await writeThroughService();
    assert.equal(reply.status, 503, "Mutation proof 55P03 guarded write");
    assert.equal(error(reply, 503, "unavailable"), "The service is unavailable.");
    console.log("Mutation checkpoint 55P03 guarded write");
    assert.deepEqual(Object.keys(reply.body), ["error"]);
    assert.deepEqual(Object.keys(reply.body.error).sort(), ["code", "message", "request_id"]);
  } finally {
    await historyLock.query("ROLLBACK").catch((failure) => {
      historyLock.release(true);
      throw failure;
    });
    historyLock.release();
  }
  assert.deepEqual(status(await byId(service, apiKey, historyOwner, historyId), 200, "Memory"), historyFinal);
  assert.deepEqual(status(await historyOf(service, apiKey, historyOwner, historyId), 200, "PreviousResult"), retainedHistory);
  const retried = status(await writeThroughService(), 200, "Memory");
  assert.equal(retried.id, historyFinal.id);
  assert.equal(retried.created_at, historyFinal.created_at);
  assert.equal(retried.text, lockEdit.text);
  assert.deepEqual(retried.metadata, historyFinal.metadata);
  assert.notEqual(retried.revision, historyFinal.revision);
  assert.deepEqual(status(await historyOf(service, apiKey, historyOwner, historyId), 200, "PreviousResult"),
    { current_revision: retried.revision, previous: snapshotOf(historyFinal) });

  await database.query(`
    CREATE FUNCTION lucid_memory.fixture_reject_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic rejected history edit' USING ERRCODE = '55P02'; END $$;
    CREATE TRIGGER fixture_reject_history AFTER UPDATE ON lucid_memory.memories
      FOR EACH ROW WHEN (NEW.text = 'historyrollback') EXECUTE FUNCTION lucid_memory.fixture_reject_history();
  `);
  try {
    const rejected = await byId(service, apiKey, historyOwner, historyId, "PATCH", {
      text: "historyrollback", if_revision: retried.revision, retain_previous: true,
    });
    assert.equal(rejected.status, 500, "Mutation proof 55P02 guarded write");
    error(rejected, 500, "internal_error");
    console.log("Mutation checkpoint 55P02 guarded write");
    assert.deepEqual(status(await historyOf(service, apiKey, historyOwner, historyId), 200, "PreviousResult"),
      { current_revision: retried.revision, previous: snapshotOf(historyFinal) });
    assert.deepEqual(status(await byId(service, apiKey, historyOwner, historyId), 200, "Memory"), retried);
  } finally {
    await database.query("DROP TRIGGER fixture_reject_history ON lucid_memory.memories; DROP FUNCTION lucid_memory.fixture_reject_history()");
  }

  reportHistory("opted-in edits kept one scoped predecessor and stale and failed writes left it unchanged");

  status(await byId(service, apiKey, historyOwner, historyId, "DELETE"), 204);
  status(await byId(service, apiKey, historyOwner, historyId, "DELETE"), 204);
  const { rows: [scrubbed] } = await database.query(`
    SELECT previous_revision IS NULL AND previous_text IS NULL AND previous_metadata IS NULL AND previous_updated_at IS NULL AS clean
    FROM lucid_memory.memories WHERE id = $1
  `, [historyId]);
  assert.equal(scrubbed.clean, true);
  assert.deepEqual(status(await add(service, apiKey, historyOwner, "history-fixture", "historyseed", originalMetadata), 201, "Receipt"), historySeed);
  error(await historyOf(service, apiKey, historyOwner, historyId), 404, "not_found");
  reportHistory("service restart preserved the predecessor and deletion and replay kept history scrubbed");

  for (const [first, proof] of [
    ["edit", "PATCH-first overlap committed the guarded edit before a content-free deletion with original replay."],
    ["delete", "DELETE-first overlap rejected the waiting guarded edit and kept the content-free tombstone and receipt."],
  ]) {
    const race = await prepareGuardedDelete({ database, workspace, base: scoped, key: apiKey, owner: "fixture-guarded-delete-" + first });
    const lastWrite = race.assertResponses(first, await race.overlap(first));
    await race.assertDeleted(lastWrite);
    console.log("Guarded delete verified: " + proof);
  }

  const { rows: [applied] } = await database.query("SELECT checksum FROM lucid_memory.schema_migrations WHERE version=1");
  await database.query("UPDATE lucid_memory.schema_migrations SET checksum='fixture-checksum-mismatch' WHERE version=1");
  error(await request(service, "/ready"), 503, "unavailable");
  await database.query("UPDATE lucid_memory.schema_migrations SET checksum=$1 WHERE version=1", [applied.checksum]);
  await database.query("INSERT INTO lucid_memory.schema_migrations (version, checksum) VALUES (5, 'fixture-incompatible')");
  error(await request(service, "/ready"), 503, "unavailable");
  error(await listing(service, apiKey, user), 503, "unavailable");
  await runCommand("status", 1, '"status":"incompatible"');
  await runCommand("migrate", 1, "Migration failed");
  await database.query("DELETE FROM lucid_memory.schema_migrations WHERE version=5");
  await database.query(`CREATE ROLE phase1a_read_only;
    GRANT USAGE ON SCHEMA lucid_memory TO phase1a_read_only;
    GRANT SELECT ON ALL TABLES IN SCHEMA lucid_memory TO phase1a_read_only`);
  const roleUrl = new URL(connectionString);
  roleUrl.searchParams.set("options", "-c role=phase1a_read_only");
  await runCommand("status", 1, '"status":"unavailable"', { ...adminEnv, MEMORY_DATABASE_URL: roleUrl.toString() });
  status(await request(service, "/ready"), 200, "Status");

  const interruptedOwner = "fixture-backend-loss";
  const interruptedKey = "backend-loss-create-key";
  const interruptedText = "Synthetic interrupted create";
  const submitInterrupted = () => add(service, apiKey, interruptedOwner, interruptedKey, interruptedText);
  await database.query(`
    CREATE FUNCTION lucid_memory.phase1a_backend_loss_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM lucid_memory.add_receipts WHERE workspace_id = NEW.workspace_id
          AND user_id = NEW.user_id AND memory_id = NEW.id AND idempotency_key = 'backend-loss-create-key') THEN
          RAISE EXCEPTION 'lost-backend fixture requires a staged receipt';
        END IF;
        PERFORM pg_advisory_xact_lock(806501, 4);
        RETURN NEW;
      END;
    $$;
    CREATE TRIGGER phase1a_backend_loss_barrier AFTER INSERT ON lucid_memory.memories
      FOR EACH ROW WHEN (NEW.user_id = 'fixture-backend-loss')
      EXECUTE FUNCTION lucid_memory.phase1a_backend_loss_barrier();
  `);
  let terminatedCreate;
  let unavailableCreate;
  try {
    const observer = await database.connect();
    let locked = false;
    let released = false;
    try {
      const { rows: [lock] } = await observer.query({
        text: "SELECT pg_try_advisory_lock(806501, 4) AS acquired",
        query_timeout: 250,
      });
      locked = lock.acquired;
      assert.equal(locked, true, "acquire the backend loss advisory barrier");
      terminatedCreate = submitInterrupted().catch(() => null);
      await until(async () => {
        const { rows } = await observer.query({
          text: `WITH blocked AS MATERIALIZED (
            SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND state = 'active'
              AND wait_event_type = 'Lock' AND wait_event = 'advisory'
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
              AND regexp_replace(query, '^[[:space:]]+', '') LIKE 'INSERT INTO lucid_memory.memories%'
          ) SELECT pg_terminate_backend(pid, 500) AS terminated
            FROM blocked WHERE (SELECT count(*) FROM blocked) = 1`,
          query_timeout: 700,
        });
        return rows[0]?.terminated === true;
      }, "termination of the sole backend blocked after staging a synthetic create", 1_300);
      console.log("Backend loss observation: PostgreSQL terminated the blocked create connection.");
    } finally {
      try {
        if (locked) {
          const { rows: [result] } = await observer.query({
            text: "SELECT pg_advisory_unlock(806501, 4) AS released",
            query_timeout: 250,
          });
          released = result.released;
          assert.equal(released, true, "backend loss advisory barrier must unlock");
        }
      } finally {
        observer.release(!released);
      }
    }
  } finally {
    unavailableCreate = await terminatedCreate;
    await database.query(`DROP TRIGGER phase1a_backend_loss_barrier ON lucid_memory.memories;
      DROP FUNCTION lucid_memory.phase1a_backend_loss_barrier()`);
  }
  assert.equal(unavailableCreate?.status ?? 0, 503, "interrupted create must return HTTP 503");
  assert.equal(error(unavailableCreate, 503, "unavailable"), "The service is unavailable.");
  assert.deepEqual(Object.keys(unavailableCreate.body), ["error"]);
  assert.deepEqual(Object.keys(unavailableCreate.body.error).sort(), ["code", "message", "request_id"]);
  status(await request(service, "/health"), 200, "Status");
  status(await request(service, "/ready"), 200, "Status");
  assert.equal(child.exitCode, null, "the standalone process stays alive after backend loss");
  assert.equal(child.signalCode, null, "backend loss does not signal the standalone process");

  const readInterruptedState = async ({ id = null, created_at = null } = {}) => {
    const { rows: [state] } = await database.query(`
      WITH scoped AS (
        SELECT id, created_at, text, deleted_at FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2
      )
      SELECT (SELECT count(*)::integer FROM scoped) AS memories, count(*)::integer AS receipts,
        count(*) FILTER (WHERE receipt.idempotency_key=$3 AND receipt.memory_id=$4 AND receipt.created_at=$5 AND EXISTS (
          SELECT 1 FROM scoped WHERE id=receipt.memory_id AND created_at=$5 AND text=$6 AND deleted_at IS NULL
        ))::integer AS linked
      FROM lucid_memory.add_receipts AS receipt WHERE workspace_id=$1 AND user_id=$2
    `, [workspace, interruptedOwner, interruptedKey, id, created_at, interruptedText]);
    return state;
  };
  assert.deepEqual(await readInterruptedState(), { memories: 0, receipts: 0, linked: 0 },
    "backend loss rolls back both the staged memory and receipt");
  const recoveredReceipt = status(await submitInterrupted(), 201, "Receipt");
  assert.deepEqual(Object.keys(recoveredReceipt).sort(), ["created_at", "id"], "recovered create receipt is content-free");
  const recoveredRecord = status(await byId(service, apiKey, interruptedOwner, recoveredReceipt.id), 200, "Memory");
  assert.ok(recoveredRecord.id === recoveredReceipt.id && recoveredRecord.user_id === interruptedOwner &&
    recoveredRecord.created_at === recoveredReceipt.created_at && recoveredRecord.text === interruptedText,
    "same-key recovery reads the exact new record");
  assert.ok(isDeepStrictEqual(status(await submitInterrupted(), 201, "Receipt"), recoveredReceipt),
    "same-key recovery replays its original receipt");
  assert.deepEqual(await readInterruptedState(recoveredReceipt), { memories: 1, receipts: 1, linked: 1 },
    "same-key recovery leaves one linked memory and receipt");
  console.log("Create replay verified: a terminated PostgreSQL backend rolled back a staged create and the same service recovered one receipt.");

  const readOnlyOwner = "fixture-read-only-readiness";
  const readOnlyKey = "fixture-read-only-recovery";
  const readOnlyText = "Synthetic writable recovery";
  await database.query(`
    CREATE ROLE phase1a_runtime_grants;
    GRANT USAGE ON SCHEMA lucid_memory TO phase1a_runtime_grants;
    GRANT SELECT ON lucid_memory.schema_migrations TO phase1a_runtime_grants;
    GRANT SELECT, INSERT, UPDATE ON lucid_memory.memories TO phase1a_runtime_grants;
    GRANT SELECT, INSERT ON lucid_memory.add_receipts TO phase1a_runtime_grants;
  `);
  const writableUrl = new URL(connectionString);
  writableUrl.searchParams.set("options", "-c role=phase1a_runtime_grants");
  const readOnlyUrl = new URL(writableUrl);
  readOnlyUrl.searchParams.set("options", "-c role=phase1a_runtime_grants -c default_transaction_read_only=on");
  const readOnlyEnv = { ...adminEnv, MEMORY_DATABASE_URL: readOnlyUrl.href };
  const observer = new pg.Client({ connectionString: readOnlyUrl.href, connectionTimeoutMillis: 1_000, statement_timeout: 1_500 });
  observer.on("error", () => {});
  try {
    await observer.connect();
    const { rows: [witness] } = await observer.query(`
      SELECT current_user AS role, current_setting('transaction_read_only') AS mode,
             has_schema_privilege('lucid_memory', 'USAGE') AND
             has_table_privilege('lucid_memory.schema_migrations', 'SELECT') AND
             has_table_privilege('lucid_memory.memories', 'SELECT') AND
             has_table_privilege('lucid_memory.memories', 'INSERT') AND
             has_table_privilege('lucid_memory.memories', 'UPDATE') AND
             has_table_privilege('lucid_memory.add_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.add_receipts', 'INSERT') AS has_grants
    `);
    assert.deepEqual(witness, { role: "phase1a_runtime_grants", mode: "on", has_grants: true });
  } finally {
    await observer.end();
  }
  console.log("Read-only fixture observed: PostgreSQL read-only transactions with all required runtime grants.");
  const stopStandalone = async () => {
    const closed = once(child, "close", { signal: AbortSignal.timeout(8_000) });
    void closed.catch(() => {}); // Preserve the signal assertion if the child has already exited.
    assert.equal(child.kill("SIGTERM"), true);
    assert.deepEqual(await closed, [0, null]);
  };
  const restartWith = async (environment) => {
    await stopStandalone();
    child = await start(environment);
  };
  await restartWith(readOnlyEnv);
  status(await request(service, "/health"), 200, "Status");
  const readiness = await request(service, "/ready");
  assert.equal(readiness.status, 503, "read-only PostgreSQL sessions must report unavailable");
  const assertUnavailable = (reply) => {
    assert.equal(error(reply, 503, "unavailable"), "The service is unavailable.");
    assert.deepEqual(Object.keys(reply.body), ["error"]);
    assert.deepEqual(Object.keys(reply.body.error).sort(), ["code", "message", "request_id"]);
  };
  assertUnavailable(readiness);
  assertUnavailable(await listing(service, apiKey, readOnlyOwner));
  const submitReadOnly = () => add(service, apiKey, readOnlyOwner, readOnlyKey, readOnlyText);
  assertUnavailable(await submitReadOnly());
  await runCommand("status", 1, '"status":"unavailable"', readOnlyEnv);

  const readOnlyCounts = async (receipt) => {
    const { rows: [counts] } = await database.query(`
      WITH scoped AS (
        SELECT id, created_at, text, deleted_at FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2
      )
      SELECT (SELECT count(*)::integer FROM scoped) AS memories, count(*)::integer AS receipts,
        count(*) FILTER (WHERE receipt.idempotency_key=$3 AND receipt.memory_id=$4 AND receipt.created_at=$5 AND EXISTS (
          SELECT 1 FROM scoped WHERE id=receipt.memory_id AND created_at=$5 AND text=$6 AND deleted_at IS NULL
        ))::integer AS linked
      FROM lucid_memory.add_receipts AS receipt WHERE workspace_id=$1 AND user_id=$2
    `, [workspace, readOnlyOwner, readOnlyKey, receipt?.id ?? null, receipt?.created_at ?? null, readOnlyText]);
    return counts;
  };
  assert.deepEqual(await readOnlyCounts(), { memories: 0, receipts: 0, linked: 0 });
  const writableEnv = { ...adminEnv, MEMORY_DATABASE_URL: writableUrl.href };
  await restartWith(writableEnv);
  status(await request(service, "/ready"), 200, "Status");
  await runCommand("status", 0, '"status":"ready"', writableEnv);
  const writableReceipt = status(await submitReadOnly(), 201, "Receipt");
  assert.deepEqual(Object.keys(writableReceipt).sort(), ["created_at", "id"]);
  const writableRecord = status(await byId(service, apiKey, readOnlyOwner, writableReceipt.id), 200, "Memory");
  assert.ok(writableRecord.id === writableReceipt.id && writableRecord.user_id === readOnlyOwner &&
    writableRecord.created_at === writableReceipt.created_at && writableRecord.text === readOnlyText);
  assert.ok(isDeepStrictEqual(status(await submitReadOnly(), 201, "Receipt"), writableReceipt));
  assert.deepEqual(await readOnlyCounts(writableReceipt), { memories: 1, receipts: 1, linked: 1 });
  console.log("Readiness verified: read-only PostgreSQL stayed unavailable with write grants and recovered one linked receipt after reconnection.");
  await restartWith(adminEnv);

  const bootQuery = "SELECT pg_postmaster_start_time() AS started";
  const databaseBoot = (await database.query(bootQuery)).rows[0].started;
  const installed = process.env.LUCID_TEST_SDK_ARTIFACTS;
  sandboxDocker("stop", "--time", "1", container);
  status(await request(service, "/health"), 200, "Status");
  error(await request(service, "/ready"), 503, "unavailable");
  if (installed) await exerciseExportUnavailable(installed, service, apiKey);
  await runCommand("status", 1, '"status":"unavailable"');
  sandboxDocker("start", container);
  assert.equal(sandboxDocker("port", container, "5432/tcp"), mapping);
  await until(async () => (await request(service, "/ready")).status === 200, "readiness after database recovery");
  assert.equal(status(await byId(service, apiKey, user, concurrent.id), 200, "Memory").id, concurrent.id);
  assert.ok((await database.query(bootQuery)).rows[0].started > databaseBoot);
  if (installed) {
    paginationCursors.push(...await exerciseInstalledSdks(installed, service, apiKey, {
      userId: continuationOwner, positions: livePositions.filter(([id]) => id !== b),
    }));
    await exerciseScopedExport(installed, scoped, apiKey, workspaceBKey, async (userId, count) => {
      await database.query(`
        INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
        SELECT $1, $2, gen_random_uuid(), 'Synthetic E07 capacity fixture', '{}'::jsonb,
          transaction_timestamp(), transaction_timestamp()
        FROM generate_series(1, $3)
      `, [workspace, userId, count]);
    });
  }
  const checked = (origin) => async (path, options, expected, schema) =>
    status(await request(origin, path, options), expected, schema);
  const evaluationPrivate = await exerciseLexicalEvaluation({
    call: checked(scoped), ownerCall: checked(service), key: apiKey, otherWorkspaceKey: workspaceBKey,
    postgres: version.version.split(" ")[0],
    async corpusSize() {
      const { rows: [counts] } = await database.query(`
        SELECT count(*)::integer AS rows, count(*) FILTER (WHERE deleted_at IS NULL)::integer AS live_rows
        FROM lucid_memory.memories
      `);
      return counts;
    },
    async setCreated(id, userId, createdAt) {
      const update = await database.query(
        "UPDATE lucid_memory.memories SET created_at=$1 WHERE workspace_id=$2 AND user_id=$3 AND id=$4",
        [createdAt, workspace, userId, id]);
      assert.equal(update.rowCount, 1, "Set one evaluation fixture timestamp");
    },
  });
  const browserReplayPrivate = [];
  if (process.env.LUCID_TEST_BROWSER === "1") {
    const { exerciseBrowser } = await import("./browser-demo.mjs");
    if (installed) await exerciseExamples(installed, service, apiKey);
    const restartFrom = child.pid;
    await exerciseBrowser({
      origin: service, key: apiKey, secrets: [dbPassword, connectionString, cursorSecret],
      async assertBrowserCreate({ sourceRef, createKey, receipt }) {
        const { rows: [persisted] } = await database.query(`
          WITH matching AS (
            SELECT id FROM lucid_memory.memories
            WHERE workspace_id=$1 AND user_id=$2 AND source_ref=$3
          )
          SELECT (SELECT count(*)::integer FROM matching) AS memories, count(*)::integer AS receipts,
            count(*) FILTER (WHERE idempotency_key=$4 AND memory_id=$5 AND created_at=$6)::integer AS linked
          FROM lucid_memory.add_receipts JOIN matching ON matching.id=memory_id
          WHERE workspace_id=$1 AND user_id=$2
        `, [workspace, "demo-mira", sourceRef, createKey, receipt.id, receipt.created_at]);
        assert.deepEqual(persisted, { memories: 1, receipts: 1, linked: 1 },
          "browser create must have one scoped memory and original receipt");
        browserReplayPrivate.push(createKey);
      },
      async stopMemory() {
        const closed = once(child, "close");
        child.kill("SIGTERM");
        assert.equal((await closed)[0], 0);
      },
      async startMemory() {
        child = await start();
        assert.notEqual(child.pid, restartFrom);
        await until(async () => (await request(service, "/ready")).status === 200, "readiness after browser-triggered restart");
      },
    });
  }
  await proveBffReceiptRecovery({ service, database, apiKey, workspace });
  const beforeRotation = status(await byId(service, apiKey, drainOwner, drainedReceipt.id), 200, "Memory");
  const originalPage = status(await listing(service, apiKey, pagingUser, 2, page1.next_cursor), 200, "ListResult");
  assert.deepEqual(originalPage.items.map(({ id }) => id), order.slice(1));
  assert.equal(originalPage.next_cursor, null);
  const databaseBeforeRotation = (await database.query(bootQuery)).rows[0].started;
  const pidBeforeRotation = child.pid;
  const replacementBearer = randomBytes(32).toString("hex");
  await restartWith({ ...adminEnv, MEMORY_API_KEY: replacementBearer });
  assert.notEqual(child.pid, pidBeforeRotation, "Bearer rotation starts a new standalone process.");
  status(await request(service, "/ready"), 200, "Status");
  assert.deepEqual((await database.query(bootQuery)).rows[0].started, databaseBeforeRotation,
    "Bearer rotation reuses the existing PostgreSQL process.");

  const retiredRead = await byId(service, apiKey, drainOwner, drainedReceipt.id);
  assert.equal(retiredRead.status, 401, "Retired bearer must be refused after restart.");
  assert.equal(error(retiredRead, 401, "unauthenticated"), "A valid bearer credential is required.");
  error(await submitDrain(), 401, "unauthenticated");
  const afterRotation = status(await byId(service, replacementBearer, drainOwner, drainedReceipt.id), 200, "Memory");
  assert.ok(isDeepStrictEqual(afterRotation, beforeRotation), "Replacement bearer reads the exact scoped record.");
  error(await byId(service, replacementBearer, otherUser, drainedReceipt.id), 404, "not_found");
  const rotatedReplay = status(await add(service, replacementBearer, drainOwner, drainKey, drainText), 201, "Receipt");
  assert.ok(isDeepStrictEqual(rotatedReplay, drainedReceipt), "Bearer rotation keeps the original create receipt.");
  await assertDrainedCreate("Bearer rotation and replay must keep one linked record and receipt.");
  const continued = status(await listing(service, replacementBearer, pagingUser, 2, page1.next_cursor), 200, "ListResult");
  assert.ok(isDeepStrictEqual(continued, originalPage), "Bearer rotation keeps the exact old cursor continuation.");
  await stopStandalone();
  const logged = logs.join("");
  assert.ok(logged.includes("service_stopped"));
  assert.ok(logged.includes('"error_code":"unavailable"'));
  for (const privateValue of [...evaluationPrivate, ...browserReplayPrivate, ...payloads, conflictingKey, conflictingOwner, cutoff, dateTerm, dateSource, metaKey, metaValue, metaTerm, apiKey, replacementBearer, workspaceBKey, cursorSecret, dbPassword, content, replacement, rollbackText,
    connectionString, user, reference, exactRef, variantRef, filterText, ...unicodeUsers, ...unicodeTexts, unicodeKey,
    ...unicodeUsers.map((owner) => new URLSearchParams({ user_id: owner }).toString()),
    startEdit.revision, winner.revision, edited.revision, historyId, lockEdit.text,
    "historyone", "historycleared", "historyrollback", "fixture-key", "syntheticlostresponse", page1.next_cursor,
    continuationOwner, continuationText, drainOwner, drainKey, drainText, drainedReceipt.id,
    interruptedOwner, interruptedKey, interruptedText, recoveredReceipt.id,
    readOnlyOwner, readOnlyKey, readOnlyText, readOnlyUrl.href, writableUrl.href, writableReceipt.id, ...paginationCursors]) {
    assert.ok(!logged.includes(privateValue), "operational logs must omit fixture data and secrets");
  }
  console.log("Bearer rotation verified: retired key was refused and the replacement preserved the record, receipt and cursor with redacted diagnostics.");
  report("incompatible schema, dependency outage, recovery, graceful shutdown and redacted logs");
});
