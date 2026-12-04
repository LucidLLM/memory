import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request as socketRequest } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import pg from "pg";
import { schemas } from "@lucidnodes/memory-contracts";
import { createMemoryApp } from "@lucidnodes/memory-server";
import { exerciseInstalledSdks } from "./installed-sdks.mjs";
import { exerciseExamples } from "./example-clis.mjs";

const cli = "services/memory/dist/cli.js";
const endpoint = "/v1/memories";
const report = (step) => console.log(`Phase 1A verified: ${step}.`);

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
  const add = (base, key, user_id, replay, text = content, metadata) => request(base, endpoint, {
    method: "POST", key, replay, body: { user_id, text, ...(metadata === undefined ? {} : { metadata }) },
  });
  const listing = (base, key, user_id, limit = 20, cursor) => request(base, endpoint + "?" +
    new URLSearchParams({ user_id, limit: String(limit), ...(cursor ? { cursor } : {}) }), { key });
  const byId = (base, key, user_id, id, method = "GET", body) => request(base,
    `${endpoint}/${id}?${new URLSearchParams({ user_id })}`, { key, method, body });
  const search = (base, key, user_id, query, limit) => request(base, endpoint + "/search", {
    key, method: "POST", body: { user_id, query, ...(limit ? { limit } : {}) },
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
  const { rows: [schema] } = await database.query("SELECT count(*)::integer AS count FROM lucid_memory.schema_migrations");
  assert.equal(schema.count, 1);
  report("fresh and repeat migrations, readiness and invalid startup");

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

  const { rows: [applied] } = await database.query("SELECT checksum FROM lucid_memory.schema_migrations WHERE version=1");
  await database.query("UPDATE lucid_memory.schema_migrations SET checksum='fixture-checksum-mismatch' WHERE version=1");
  error(await request(service, "/ready"), 503, "unavailable");
  await database.query("UPDATE lucid_memory.schema_migrations SET checksum=$1 WHERE version=1", [applied.checksum]);
  await database.query("INSERT INTO lucid_memory.schema_migrations (version, checksum) VALUES (2, 'fixture-incompatible')");
  error(await request(service, "/ready"), 503, "unavailable");
  error(await listing(service, apiKey, user), 503, "unavailable");
  await runCommand("status", 1, '"status":"incompatible"');
  await runCommand("migrate", 1, "Migration failed");
  await database.query("DELETE FROM lucid_memory.schema_migrations WHERE version=2");
  await database.query(`CREATE ROLE phase1a_read_only;
    GRANT USAGE ON SCHEMA lucid_memory TO phase1a_read_only;
    GRANT SELECT ON ALL TABLES IN SCHEMA lucid_memory TO phase1a_read_only`);
  const roleUrl = new URL(connectionString);
  roleUrl.searchParams.set("options", "-c role=phase1a_read_only");
  await runCommand("status", 1, '"status":"unavailable"', { ...adminEnv, MEMORY_DATABASE_URL: roleUrl.toString() });
  status(await request(service, "/ready"), 200, "Status");

  const bootQuery = "SELECT pg_postmaster_start_time() AS started";
  const databaseBoot = (await database.query(bootQuery)).rows[0].started;
  sandboxDocker("stop", "--time", "1", container);
  status(await request(service, "/health"), 200, "Status");
  error(await request(service, "/ready"), 503, "unavailable");
  await runCommand("status", 1, '"status":"unavailable"');
  sandboxDocker("start", container);
  assert.equal(sandboxDocker("port", container, "5432/tcp"), mapping);
  await until(async () => (await request(service, "/ready")).status === 200, "readiness after database recovery");
  assert.equal(status(await byId(service, apiKey, user, concurrent.id), 200, "Memory").id, concurrent.id);
  assert.ok((await database.query(bootQuery)).rows[0].started > databaseBoot);
  const installed = process.env.LUCID_TEST_SDK_ARTIFACTS;
  if (installed) await exerciseInstalledSdks(installed, service, apiKey);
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
  for (const privateValue of [apiKey, workspaceBKey, cursorSecret, dbPassword, content, replacement, rollbackText,
    connectionString, user, "fixture-key", "syntheticlostresponse", page1.next_cursor]) {
    assert.ok(!logged.includes(privateValue), "operational logs must omit fixture data and secrets");
  }
  report("incompatible schema, dependency outage, recovery, graceful shutdown and redacted logs");
});
