import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, request as socketRequest } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import pg from "pg";
import { schemas } from "@lucidnodes/memory-contracts";
import { createMemoryApp } from "@lucidnodes/memory-server";
import { exerciseInstalledSdks } from "./installed-sdks.mjs";
import { exerciseExamples } from "./example-clis.mjs";
import { exerciseExportUnavailable, exerciseScopedExport } from "./export-example.mjs";
import { exerciseLexicalEvaluation } from "./lexical-evaluation.mjs";

const cli = "services/memory/dist/cli.js";
const endpoint = "/v1/memories";
const report = (step) => console.log(`Phase 1A verified: ${step}.`);
const reportSource = (step) => console.log(`E01 verified: ${step}.`);
const reportRevision = (step) => console.log(`E02 verified: ${step}.`);
const reportHistory = (step) => console.log(`E03 verified: ${step}.`);

function sandboxDocker(...args) {
  const socket = process.env.LUCID_TEST_DOCKER_SOCKET;
  if (socket !== "/var/run/docker.sock" && socket !== `/run/user/${process.getuid()}/docker.sock`) {
    throw new Error("Set LUCID_TEST_DOCKER_SOCKET to the local Docker Unix socket.");
  }
  try {
    return execFileSync("docker", [`--host=unix://${socket}`, ...args], {
      timeout: 90_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    }).trim();
  } catch {
    throw new Error(`Disposable Docker command failed: docker ${args[0]}. Check local Docker access and the PostgreSQL 16 image.`);
  }
}

async function until(check, description, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // Endpoints may be absent during transport and process startup.
    }
    await pause(125);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function closeServer(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.equal(address.address, "127.0.0.1");
  return address.port;
}

function captureChildCoverage(environment) {
  const coverage = process.env.NODE_V8_COVERAGE;
  return coverage ? { ...environment, NODE_V8_COVERAGE: coverage } : environment;
}

function runCli(command, environment, expected, event) {
  const child = spawn(process.execPath, [cli, command], { env: captureChildCoverage(environment), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const limit = setTimeout(() => child.kill("SIGKILL"), 20_000);
  return once(child, "close").then(([code]) => {
    assert.equal(code, expected, `CLI command ${command} exit`);
    assert.ok(output.includes(event), `CLI command ${command} bounded result`);
    return output;
  }).finally(() => clearTimeout(limit));
}

async function request(base, path, options = {}) {
  const headers = new Headers(options.headers);
  if (options.key) headers.set("authorization", `Bearer ${options.key}`);
  if (options.replay) headers.set("idempotency-key", options.replay);
  if (options.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(base + path, {
    method: options.method ?? "GET", signal: AbortSignal.timeout(7_000), headers,
    ...(options.body === undefined ? {} : { body: options.raw ? options.body : JSON.stringify(options.body) }),
  });
  const correlation = response.headers.get("x-request-id");
  assert.ok(schemas.RequestId.safeParse(correlation).success, "missing or invalid request ID");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const raw = await response.text();
  const body = raw ? JSON.parse(raw) : undefined;
  if (response.status >= 400) {
    assert.ok(schemas.Error.safeParse(body).success, "response error envelope");
    assert.equal(body.error.request_id, correlation);
  }
  return { status: response.status, body, raw };
}

function status(response, expected, schema) {
  assert.equal(response.status, expected, "HTTP status");
  if (schema) assert.ok(schemas[schema].safeParse(response.body).success, `${schema} response body`);
  if (expected === 204) assert.equal(response.raw, "");
  return response.body;
}

function error(response, expected, code) {
  const body = status(response, expected, "Error");
  assert.equal(body.error.code, code);
  return body.error.message;
}

test("compiled service and migration commands use a real isolated PostgreSQL 16 database", { timeout: 270_000 }, async (t) => {
  const name = "lucid_phase1a_" + randomUUID().replaceAll("-", "");
  const labelKey = "com.lucidnodes.memory.phase1a";
  const dbPassword = randomBytes(24).toString("hex");
  const apiKey = randomBytes(32).toString("hex");
  const workspaceBKey = randomBytes(32).toString("hex");
  const cursorSecret = randomBytes(32).toString("hex");
  const logs = [];
  const processes = new Set();
  let container;
  let database;
  let scopedListener;
  const image = "postgres:16";
  t.after(async () => {
    try {
      for (const child of processes) {
        if (child.exitCode === null && child.signalCode === null) {
          const closed = once(child, "close");
          child.kill("SIGKILL");
          await closed;
        }
      }
      if (scopedListener?.listening) await closeServer(scopedListener);
      if (database) await database.end();
    } finally {
      if (container && /^[0-9a-f]{64}$/.test(container)) sandboxDocker("rm", "--force", "--volumes", container);
    }
  });

  const reserveDatabasePort = createServer();
  const dockerPort = await listen(reserveDatabasePort);
  await closeServer(reserveDatabasePort);
  container = sandboxDocker("run", "-d", "--name", name, "--label", `${labelKey}=${name}`,
    "-p", `127.0.0.1:${dockerPort}:5432`, "-e", `POSTGRES_DB=${name}`, "-e", "POSTGRES_USER=lucid_fixture",
    "-e", `POSTGRES_PASSWORD=${dbPassword}`, image);
  assert.match(container, /^[0-9a-f]{64}$/);
  assert.equal(sandboxDocker("inspect", "--format", `{{index .Config.Labels "${labelKey}"}}`, container), name);
  const mapping = sandboxDocker("port", container, "5432/tcp");
  assert.equal(mapping, `127.0.0.1:${dockerPort}`);
  const connectionString = `postgresql://lucid_fixture:${dbPassword}@${mapping}/${name}`;
  database = new pg.Pool({ connectionString, connectionTimeoutMillis: 800, statement_timeout: 4_000, max: 8 });
  database.on("error", () => {});
  await until(async () => {
    const { rows: [row] } = await database.query("SELECT current_database() AS name, current_setting('server_version_num')::integer AS version");
    return row.name === name && row.version >= 160000 && row.version < 170000;
  }, "the harness-owned PostgreSQL 16 database", 45_000);
  const { rows: [version] } = await database.query("SELECT current_setting('server_version') AS version");
  assert.match(version.version, /^16\.\d+/);
  report(`loopback PostgreSQL ${version.version.split(" ")[0]}`);

  const reserve = createServer();
  const servicePort = await listen(reserve);
  await closeServer(reserve);
  const service = `http://127.0.0.1:${servicePort}`;
  const workspace = "fixture-workspace-a";
  const otherWorkspace = "fixture-workspace-b";
  const adminEnv = {
    PATH: process.env.PATH, MEMORY_DATABASE_URL: connectionString, MEMORY_WORKSPACE_ID: workspace,
    MEMORY_API_KEY: apiKey, MEMORY_CURSOR_SECRET: cursorSecret, MEMORY_PORT: String(servicePort),
  };
  const runCommand = async (command, expected, event, environment = adminEnv) => {
    logs.push(await runCli(command, environment, expected, event));
  };
  async function start() {
    const child = spawn(process.execPath, [cli, "start"], { env: captureChildCoverage(adminEnv), stdio: ["ignore", "pipe", "pipe"] });
    processes.add(child);
    child.stdout.on("data", (chunk) => logs.push(chunk.toString()));
    child.stderr.on("data", (chunk) => logs.push(chunk.toString()));
    await until(async () => (await request(service, "/health")).status === 200, "standalone service liveness");
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    return child;
  }
  const user = "fixture-user-a";
  const otherUser = "fixture-user-b";
  const content = "synthetic-marker-unique  Café 日本語";
  const add = (base, key, user_id, replay, text = content, metadata, source_ref) => request(base, endpoint, {
    method: "POST", key, replay, body: { user_id, text, ...(metadata === undefined ? {} : { metadata }),
      ...(source_ref === undefined ? {} : { source_ref }) },
  });
  const listing = (base, key, user_id, limit = 20, cursor) => request(base, endpoint + "?" +
    new URLSearchParams({ user_id, limit: String(limit), ...(cursor ? { cursor } : {}) }), { key });
  const historyOf = (base, key, user_id, id) => request(base,
    `${endpoint}/${id}/previous?${new URLSearchParams({ user_id })}`, { key });
  const byId = (base, key, user_id, id, method = "GET", body) => request(base,
    `${endpoint}/${id}?${new URLSearchParams({ user_id })}`, { key, method, body });
  const search = (base, key, user_id, query, limit, source_ref, explain, created_from, metadata_equals) => request(base, endpoint + "/search", {
    key, method: "POST", body: { user_id, query, limit, source_ref, explain, created_from, metadata_equals },
  });

  await database.query("CREATE DATABASE phase1a_non_utf8 TEMPLATE template0 ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C'");
  const incompatibleUrl = new URL(connectionString);
  incompatibleUrl.pathname = "/phase1a_non_utf8";
  const incompatibleEnv = { ...adminEnv, MEMORY_DATABASE_URL: incompatibleUrl.toString() };
  await runCommand("status", 1, '"status":"incompatible"', incompatibleEnv);
  await runCommand("migrate", 1, "Migration failed", incompatibleEnv);
  await runCommand("start", 1, "Set MEMORY_API_KEY", { ...adminEnv, MEMORY_API_KEY: "invalid" });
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

  await database.query("CREATE DATABASE fixture_e01_legacy");
  const legacyUrl = new URL(connectionString);
  legacyUrl.pathname = "/fixture_e01_legacy";
  const legacyEnv = { ...adminEnv, MEMORY_DATABASE_URL: legacyUrl.toString() };
  const legacy = new pg.Pool({ connectionString: legacyUrl.toString() });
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

  scopedListener = createServer(createMemoryApp({
    pool: database, principals: [{ key: apiKey, workspace }, { key: workspaceBKey, workspace: otherWorkspace }],
    cursorSecret, log: (event) => logs.push(JSON.stringify(event)),
  }));
  const scoped = `http://127.0.0.1:${await listen(scopedListener)}`;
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
    (failure) => failure.code === "23514" && failure.constraint === "memory_source_reference_format");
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

  await database.query(`
    CREATE FUNCTION lucid_memory.fixture_reject_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic rejected history edit'; END $$;
    CREATE TRIGGER fixture_reject_history AFTER UPDATE ON lucid_memory.memories
      FOR EACH ROW WHEN (NEW.text = 'historyrollback') EXECUTE FUNCTION lucid_memory.fixture_reject_history();
  `);
  try {
    error(await patchHistory({ text: "historyrollback", if_revision: latest.revision, retain_previous: true }), 500, "internal_error");
    assert.deepEqual(await inspectHistory(), kept);
    assert.deepEqual(status(await liveHistory(), 200, "Memory"), publicCurrent);
  } finally {
    await database.query("DROP TRIGGER fixture_reject_history ON lucid_memory.memories; DROP FUNCTION lucid_memory.fixture_reject_history()");
  }
  const clearedHistoryState = status(await patchHistory({ text: "historycleared", retain_previous: false }), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: clearedHistoryState.revision, previous: null });
  const historyFinal = status(await patchHistory({ text: "historyretained", if_revision: clearedHistoryState.revision,
    retain_previous: true }), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: historyFinal.revision, previous: snapshotOf(clearedHistoryState) });
  reportHistory("opted-in edits kept one scoped predecessor and stale and failed writes left it unchanged");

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

  await database.query(`
    CREATE FUNCTION lucid_memory.phase1a_receipt_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.idempotency_key IN ('concurrent-key', 'lost-response-key') THEN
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
    try {
      await control.query("SELECT pg_advisory_lock(806501, 2)");
      await actions(async (count) => until(async () => {
        const { rows: [waiters] } = await database.query(`SELECT count(*)::integer AS count FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND state = 'active' AND wait_event_type = 'Lock'
            AND query LIKE '%INSERT INTO lucid_memory.add_receipts%'`);
        return waiters.count === count;
      }, check, 2_000));
    } finally {
      try {
        await control.query("SELECT pg_advisory_unlock(806501, 2)");
      } finally {
        control.release();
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
  await database.query("DROP TRIGGER phase1a_receipt_barrier ON lucid_memory.add_receipts; DROP FUNCTION lucid_memory.phase1a_receipt_barrier()");
  report("concurrent receipt arbitration, database-triggered rollback and a lost response");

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
  assert.equal(status(await add(service, apiKey, user, "lost-response-key", "syntheticlostresponse"), 201, "Receipt").id, lostId);
  assert.deepEqual(status(await add(service, apiKey, user, "fixture-key", content, { z: [1, 2], a: true }), 201, "Receipt"), first);
  error(await byId(service, apiKey, user, first.id), 404, "not_found");
  assert.deepEqual(status(await listing(service, apiKey, pagingUser, 2, page1.next_cursor), 200, "ListResult").items.map((item) => item.id), order.slice(1));
  report("process interruption, retained data, replay and stable cursor after restart");

  assert.deepEqual(status(await byId(service, apiKey, editOwner, editId), 200, "Memory"), edited);
  status(await byId(service, apiKey, editOwner, editId, "DELETE"), 204);
  error(await byId(service, apiKey, editOwner, editId, "PATCH", { text: "late edit", if_revision: edited.revision }), 404, "not_found");
  const { rows: [clearedEdit] } = await database.query("SELECT edit_revision FROM lucid_memory.memories WHERE id = $1", [editId]);
  assert.equal(clearedEdit.edit_revision, null);
  await assert.rejects(database.query("UPDATE lucid_memory.memories SET edit_revision=$2 WHERE id=$1", [editId, edited.revision]),
    (failure) => failure.code === "23514" && failure.constraint === "deleted_memory_has_no_edit_revision");
  reportRevision("service restart kept the edit token and deletion scrubbed it");

  const retainedHistory = status(await historyOf(service, apiKey, historyOwner, historyId), 200, "PreviousResult");
  assert.deepEqual(retainedHistory, { current_revision: historyFinal.revision, previous: snapshotOf(clearedHistoryState) });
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
    await exerciseInstalledSdks(installed, service, apiKey);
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
  if (process.env.LUCID_TEST_BROWSER === "1") {
    const { exerciseBrowser } = await import("./browser-demo.mjs");
    if (installed) await exerciseExamples(installed, service, apiKey);
    const restartFrom = child.pid;
    await exerciseBrowser({
      origin: service, key: apiKey, secrets: [dbPassword, connectionString, cursorSecret],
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
  const stopped = once(child, "close");
  child.kill("SIGTERM");
  assert.equal((await stopped)[0], 0);
  const logged = logs.join("");
  assert.ok(logged.includes("service_stopped"));
  assert.ok(logged.includes('"error_code":"unavailable"'));
  for (const privateValue of [...evaluationPrivate, cutoff, dateTerm, dateSource, metaKey, metaValue, metaTerm, apiKey, workspaceBKey, cursorSecret, dbPassword, content, replacement, rollbackText,
    connectionString, user, reference, exactRef, variantRef, filterText, startEdit.revision, winner.revision, edited.revision, historyId, "historyone", "historycleared", "historyrollback", "fixture-key", "syntheticlostresponse", page1.next_cursor]) {
    assert.ok(!logged.includes(privateValue), "operational logs must omit fixture data and secrets");
  }
  report("incompatible schema, dependency outage, recovery, graceful shutdown and redacted logs");
});
