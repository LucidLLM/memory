import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { schemas } from "@lucidllm/memory-contracts";
import { captureChildCoverage, closeServer, error, listen, request, status, until } from "./service-fixture.mjs";

async function observe(result, milliseconds, description) {
  const timer = new AbortController();
  try {
    return await Promise.race([result,
      pause(milliseconds, undefined, { signal: timer.signal, ref: false }).then(() => assert.fail(description)),
    ]);
  } finally {
    timer.abort();
  }
}

export async function proveStartupDrain(database, environment, service) {
  const lock = await database.connect();
  let child;
  let closed;
  try {
    await lock.query("BEGIN");
    await lock.query("LOCK TABLE lucid_memory.schema_migrations IN ACCESS EXCLUSIVE MODE");

    child = spawn(process.execPath, ["services/memory/dist/cli.js", "start"], {
      env: captureChildCoverage(environment), stdio: ["ignore", "pipe", "ignore"],
    });
    closed = once(child, "close");
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    await until(async () => {
      const { rows: [witness] } = await database.query(`
        SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE 'SELECT version, checksum FROM lucid_memory.schema_migrations%') AS held
      `);
      return witness.held;
    }, "initial readiness probe to be held on the owned migration ledger", 2_000);
    status(await request(service, "/health"), 200, "Status");
    error(await request(service, "/ready"), 503, "unavailable");
    assert.equal(child.kill("SIGTERM"), true);
    await until(() => output.includes('"event":"service_stopping"'), "shutdown to close admission while validation is held", 1_500);
    assert.equal(child.exitCode, null, "The host must drain the active probe before exiting.");
    if (environment.MEMORY_API_KEYS_FILE) {
      assert.equal(child.kill("SIGHUP"), true);
      await pause(125);
      assert.ok(!output.includes('"event":"credentials_reload'), "A draining service must ignore reload signals.");
      console.log("Credential file shutdown verified: SIGHUP left the draining snapshot alone.");
    }
    await lock.query("ROLLBACK");
    assert.deepEqual(await observe(closed, 7_500, "The service must exit after the held startup probe drains."), [0, null]);
    assert.ok(output.includes('"event":"service_stopped"'));
    assert.ok(!output.includes('"event":"service_listening"'), "Shutdown during initial validation suppresses the startup event.");
  } finally {
    lock.release(true);
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await observe(closed, 3_000, "The owned startup fixture child must be reaped.");
    }
  }
  console.log("Standalone startup drain verified: liveness stayed available while initial validation held admission closed, then one signal drained the probe.");
}

export async function proveStandaloneCliMatrix({ database, connectionString, adminEnv, incompatibleUrl, service }) {
  const occupied = createServer();
  const matrixUrl = new URL(connectionString);
  matrixUrl.pathname = "/phase1a_cli_matrix";
  let owned = false;
  let child;
  let closed;
  try {
    await database.query("CREATE DATABASE phase1a_cli_matrix");
    owned = true;
    const occupiedPort = await listen(occupied);
    const env = captureChildCoverage({
      ...adminEnv,
      MEMORY_DATABASE_URL: matrixUrl.href,
      LUCID_CLI_MATRIX_INCOMPATIBLE_URL: incompatibleUrl.href,
      LUCID_CLI_MATRIX_OCCUPIED_PORT: String(occupiedPort),
    });
    child = fork(new URL("./standalone-cli-driver.mjs", import.meta.url), {
      env, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let stdout = "";
    let stderr = "";
    let overflow = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    function record(stream, chunk) {
      if (stdout.length + stderr.length + chunk.length > 16_384) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      if (stream === "stdout") stdout += chunk;
      else stderr += chunk;
    }
    child.stdout.on("data", (chunk) => record("stdout", chunk));
    child.stderr.on("data", (chunk) => record("stderr", chunk));
    const ready = once(child, "message").then(([message]) => message, () => "child error");
    closed = once(child, "close").then(([code, signal]) => ({ code, signal }), () => ({ error: true }));
    const phase = await observe(Promise.race([ready, closed]), 25_000, "The imported CLI matrix must reach its live listener.");
    assert.ok(phase === "listening", "The CLI matrix must reach its ready observation before exiting.");
    assert.deepEqual(status(await request(service, "/ready"), 200, "Status"), { status: "ok" });
    assert.equal(child.kill("SIGTERM"), true, "Send one signal to the owned, ready service.");
    assert.deepEqual(await observe(closed, 7_500, "The CLI matrix must finish cleanly after the signal."), { code: 0, signal: null });
    assert.equal(overflow, false, "The CLI matrix output must stay within its capture bound.");
    assert.ok(stderr === "", "The successful matrix must keep stderr empty.");
    for (const privateValue of [matrixUrl.href, incompatibleUrl.href, matrixUrl.password, env.MEMORY_API_KEY, env.MEMORY_CURSOR_SECRET]) {
      assert.ok(privateValue && !stdout.includes(privateValue), "CLI events must omit database and session credentials.");
    }
    let events;
    try {
      events = stdout.trim().split("\n").map((line) => JSON.parse(line));
    } catch {
      assert.fail("The CLI matrix must emit safe JSON events.");
    }
    assert.ok(isDeepStrictEqual(events.filter((value) => value.event), [
      { event: "database_status", status: "unmigrated" },
      { event: "database_status", status: "ready" },
      { event: "database_status", status: "ready" },
      { event: "database_status", status: "ready" },
      { event: "database_status", status: "incompatible" },
      { event: "service_listening", port: Number(adminEnv.MEMORY_PORT) },
      { event: "service_stopping" }, { event: "service_stopped" },
    ]), "The CLI must emit its exact database and listener event sequence.");
    const reads = events.filter((value) => !value.event);
    assert.equal(reads.length, 1);
    assert.ok(isDeepStrictEqual(Object.keys(reads[0]).sort(), ["duration_ms", "request_id", "route", "status"]) &&
      reads[0].route === "/ready" && reads[0].status === 200 && schemas.RequestId.safeParse(reads[0].request_id).success &&
      Number.isFinite(reads[0].duration_ms) && reads[0].duration_ms >= 0,
    "The readiness event must expose only its fixed metadata and a valid correlation ID.");

    const inspection = new pg.Pool({
      connectionString: matrixUrl.href, connectionTimeoutMillis: 800, statement_timeout: 4_000,
    });
    try {
      const { rows: [state] } = await inspection.query(`
        SELECT (SELECT array_agg(version ORDER BY version) FROM lucid_memory.schema_migrations) AS versions,
          (SELECT count(*)::integer FROM lucid_memory.memories) AS memories,
          (SELECT count(*)::integer FROM lucid_memory.add_receipts) AS receipts`);
      assert.deepEqual(state, { versions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27], memories: 0, receipts: 0 },
        "Repeated migration and status must leave the exact durable ledger and no writes.");
      await proveStartupDrain(inspection, env, service);
    } finally {
      await inspection.end();
    }
  } finally {
    try {
      if (child) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await observe(closed, 3_000, "The owned CLI matrix child must be reaped.");
      }
    } finally {
      try {
        if (occupied.listening) await closeServer(occupied);
      } finally {
        if (owned) await database.query("DROP DATABASE phase1a_cli_matrix");
      }
    }
  }
  console.log("Standalone command matrix verified: compiled main preserved migration state, refused incompatible storage and occupied bind, then drained after one signal.");
}
