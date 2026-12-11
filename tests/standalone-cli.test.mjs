import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import pg from "pg";
import { commandFailure, createShutdown } from "../services/memory/dist/cli.js";
import { readSettings } from "../services/memory/dist/config.js";
import { closeServer, listen } from "./integration/service-fixture.mjs";

function observeShutdown(database) {
  const trace = [];
  const shutdown = createShutdown(database, {
    log: (event) => trace.push(event),
    fail: () => trace.push("failure status"),
    hardExit: () => trace.push("hard exit"),
  });
  return { shutdown, trace };
}

test("standalone shutdown closes the listener and pool once despite a repeat", { timeout: 5_000 }, async (t) => {
  const listener = createServer();
  const database = new pg.Pool();
  t.after(async () => { if (listener.listening) await closeServer(listener); });
  const close = t.mock.method(listener, "close");
  const end = t.mock.method(database, "end");
  const { shutdown, trace } = observeShutdown(database);
  await listen(listener);
  assert.equal(shutdown.accepting(), true);

  const first = shutdown.stop(listener);
  const repeat = shutdown.stop(listener);
  assert.equal(shutdown.accepting(), false);
  assert.equal(close.mock.callCount(), 1, "A repeated stop must not close the listener twice.");
  assert.deepEqual(trace, [{ event: "service_stopping" }]);
  await Promise.all([first, repeat]);
  assert.equal(listener.listening, false);
  assert.equal(end.mock.callCount(), 1, "A repeated stop must not end the pool twice.");
  assert.deepEqual(trace, [{ event: "service_stopping" }, { event: "service_stopped" }]);
});

test("standalone shutdown records safe failure for an unopened listener or ended pool", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const unopened = createServer();
  const untouched = new pg.Pool();
  const end = t.mock.method(untouched, "end");
  const closeFailure = observeShutdown(untouched);
  await closeFailure.shutdown.stop(unopened);
  assert.equal(end.mock.callCount(), 0, "A real close callback error prevents pool shutdown.");
  assert.deepEqual(closeFailure.trace, [{ event: "service_stopping" }, { event: "service_shutdown_failed" }, "failure status"],
    "A close error must log only its fixed failure and mark unsuccessful exit.");
  await untouched.end();

  const listener = createServer();
  const ended = new pg.Pool();
  await ended.end();
  t.after(async () => { if (listener.listening) await closeServer(listener); });
  await listen(listener);
  const poolFailure = observeShutdown(ended);
  await poolFailure.shutdown.stop(listener);
  assert.equal(listener.listening, false);
  assert.deepEqual(poolFailure.trace, [{ event: "service_stopping" }, { event: "service_shutdown_failed" }, "failure status"],
    "A real ended pool rejection must log only its fixed failure and mark unsuccessful exit.");
  t.mock.timers.tick(7_000);
  for (const observed of [closeFailure, poolFailure]) {
    assert.deepEqual(observed.trace, [{ event: "service_stopping" }, { event: "service_shutdown_failed" }, "failure status"],
      "A failed shutdown must leave both deadlines cleared.");
  }
});

test("standalone shutdown keeps the five and seven second bounds during held cleanup", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const listener = createServer();
  const held = Promise.withResolvers();
  const endStarted = Promise.withResolvers();
  t.after(async () => {
    held.resolve();
    if (listener.listening) await closeServer(listener);
  });
  const force = t.mock.method(listener, "closeAllConnections");
  const { shutdown, trace } = observeShutdown({
    end() {
      endStarted.resolve();
      return held.promise;
    },
  });
  await listen(listener);
  const stopped = shutdown.stop(listener);
  const phase = await Promise.race([endStarted.promise.then(() => "pool"), stopped.then(() => "stopped")]);
  assert.equal(phase, "pool", "The real listener must close before the held pool cleanup.");
  t.mock.timers.tick(4_999);
  assert.equal(force.mock.callCount(), 0);
  assert.deepEqual(trace, [{ event: "service_stopping" }]);
  t.mock.timers.tick(1);
  assert.equal(force.mock.callCount(), 1, "The deadline must close remaining connections at five seconds.");
  assert.deepEqual(trace, [{ event: "service_stopping" }, "failure status"]);
  t.mock.timers.tick(1_999);
  assert.equal(trace.at(-1), "failure status");
  t.mock.timers.tick(1);
  assert.equal(trace.at(-1), "hard exit", "Held cleanup must reach the seven-second hard limit.");
  held.resolve();
  await stopped;
  assert.deepEqual(trace, [{ event: "service_stopping" }, "failure status", "hard exit", { event: "service_stopped" }]);
});

test("standalone command failure exposes only the fixed expected diagnostics", () => {
  for (const message of ["Set MEMORY_API_KEY.", "Service could not bind the configured address.",
    "Migration failed. Check the database connection, role and migration ledger.", "Supply start, migrate or status."]) {
    assert.equal(commandFailure(new Error(message)), message);
  }
  const detail = "Unexpected synthetic exception detail";
  for (const error of [new Error(detail), { message: "Supply synthetic object detail." }, "Set synthetic string detail."]) {
    assert.ok(commandFailure(error) === "Memory command failed.", "Unexpected failures must use the fixed fallback diagnostic.");
  }
});


test("standalone point-in-time reads require explicit opt-in", () => {
  const environment = {
    MEMORY_DATABASE_URL: "postgresql://fixture@127.0.0.1:5432/memory",
    MEMORY_API_KEY: "a".repeat(32), MEMORY_CURSOR_SECRET: "b".repeat(32), MEMORY_WORKSPACE_ID: "fixture",
  };
  assert.equal(readSettings(environment).pointInTimeReads, false);
  assert.equal(readSettings({ ...environment, MEMORY_POINT_IN_TIME_READS: "false" }).pointInTimeReads, false);
  assert.equal(readSettings({ ...environment, MEMORY_POINT_IN_TIME_READS: "true" }).pointInTimeReads, true);
  assert.throws(() => readSettings({ ...environment, MEMORY_POINT_IN_TIME_READS: "TRUE" }),
    { message: "Set MEMORY_POINT_IN_TIME_READS to true or false." });
});

test("standalone history retention requires a bounded day count and point-in-time reads", () => {
  const environment = {
    MEMORY_DATABASE_URL: "postgresql://fixture@127.0.0.1:5432/memory",
    MEMORY_API_KEY: "a".repeat(32), MEMORY_CURSOR_SECRET: "b".repeat(32), MEMORY_WORKSPACE_ID: "fixture",
    MEMORY_POINT_IN_TIME_READS: "true",
  };
  assert.equal(readSettings(environment).historyRetentionDays, undefined);
  assert.equal(readSettings({ ...environment, MEMORY_HISTORY_RETENTION_DAYS: "" }).historyRetentionDays, undefined);
  for (const duration of [1, 3650]) {
    assert.equal(readSettings({ ...environment, MEMORY_HISTORY_RETENTION_DAYS: String(duration) }).historyRetentionDays, duration);
  }
  const invalid = { message: "Set MEMORY_HISTORY_RETENTION_DAYS from 1 to 3650 and enable MEMORY_POINT_IN_TIME_READS." };
  for (const duration of ["0", "-1", "01", " 1", "1.5", "1e2", "3651", "10000"]) {
    assert.throws(() => readSettings({ ...environment, MEMORY_HISTORY_RETENTION_DAYS: duration }), invalid);
  }
  assert.throws(() => readSettings({
    ...environment, MEMORY_HISTORY_RETENTION_DAYS: "1", MEMORY_POINT_IN_TIME_READS: "false",
  }), invalid);
});

test("standalone lexical recall receipts require explicit opt-in", () => {
  const environment = {
    MEMORY_DATABASE_URL: "postgresql://fixture@127.0.0.1:5432/memory",
    MEMORY_API_KEY: "a".repeat(32), MEMORY_CURSOR_SECRET: "b".repeat(32), MEMORY_WORKSPACE_ID: "fixture",
  };
  assert.equal(readSettings(environment).lexicalRecallReceipts, false);
  assert.equal(readSettings({ ...environment, MEMORY_LEXICAL_RECALL_RECEIPTS: "false" }).lexicalRecallReceipts, false);
  assert.equal(readSettings({ ...environment, MEMORY_LEXICAL_RECALL_RECEIPTS: "true" }).lexicalRecallReceipts, true);
  assert.throws(() => readSettings({ ...environment, MEMORY_LEXICAL_RECALL_RECEIPTS: "TRUE" }),
    { message: "Set MEMORY_LEXICAL_RECALL_RECEIPTS to true or false." });
});
