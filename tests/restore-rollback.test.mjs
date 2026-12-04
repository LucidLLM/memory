import assert from "node:assert/strict";
import test from "node:test";
import { assertRestoreFault, assertRestoreSuccess, restoreFaultMarker, verifyRestoreRollback } from "./integration/restore-rollback.mjs";

const diagnostic = "pg_restore: error: could not execute query: ERROR:  quality_fixture_restore_index_rejected";

test("restore rejection requires the exact pg_restore exit and diagnostic", () => {
  assert.doesNotThrow(() => assertRestoreFault(1, Buffer.from(diagnostic + "\nCONTEXT: fixture query")));
  for (const status of [0, 2, null]) {
    assert.throws(() => assertRestoreFault(status, diagnostic), /reject the injected post-data fault/);
  }
  for (const stderr of [
    "private fixture details",
    "Command was: SELECT 'quality_fixture_restore_index_rejected';",
    diagnostic + "_lookalike",
    diagnostic.replace("index_rejected", "missing_archive_data"),
  ]) {
    assert.throws(() => assertRestoreFault(1, stderr), { message: "Expected the fixed post-data restore diagnostic." });
  }
});

test("restore rollback requires schema absence before removing the fixture", (t) => {
  const steps = [];
  t.mock.method(console, "log", (marker) => steps.push(marker));
  const sql = (statement) => {
    if (statement.includes("CREATE EVENT TRIGGER")) {
      assert.match(statement, /WHEN TAG IN \('CREATE INDEX'\)/);
      assert.match(statement, /FROM lucid_memory\.add_receipts/);
      steps.push("install");
    } else if (statement.includes("DROP EVENT TRIGGER")) {
      assert.doesNotMatch(statement, /CASCADE/);
      steps.push("remove");
    } else {
      assert.equal(statement, "SELECT to_regnamespace('lucid_memory') IS NULL;");
      steps.push("empty schema");
      return "t";
    }
  };
  verifyRestoreRollback(sql, () => steps.push("rejection confirmed"));
  assert.deepEqual(steps, ["install", "rejection confirmed", restoreFaultMarker, "empty schema", "remove"]);
});

test("restore rollback rejects a partial schema and removes the fixture", (t) => {
  const steps = [];
  t.mock.method(console, "log", () => {});
  const sql = (statement) => {
    if (statement.includes("CREATE EVENT TRIGGER")) steps.push("install");
    else if (statement.includes("DROP EVENT TRIGGER")) steps.push("remove");
    else return "f";
  };
  assert.throws(() => verifyRestoreRollback(sql, () => steps.push("restore")), /left partial Memory schema/);
  assert.deepEqual(steps, ["install", "restore", "remove"]);
});

test("an unexpected restore failure still removes the fixture", () => {
  const steps = [];
  const sql = (statement) => {
    steps.push(statement.includes("CREATE EVENT TRIGGER") ? "install" : "remove");
  };
  assert.throws(() => verifyRestoreRollback(sql, () => { throw new Error("Unexpected archive failure."); }),
    /Unexpected archive failure/);
  assert.deepEqual(steps, ["install", "remove"]);
});

test("retry success is checked without displaying unexpected archive output", () => {
  assert.doesNotThrow(() => assertRestoreSuccess(0, Buffer.from("private fixture details")));
  assert.throws(() => assertRestoreSuccess(1, Buffer.from("private fixture details")), (error) =>
    error.message.startsWith("Expected the verified archive restore to succeed.") &&
    error.actual === 1 && error.expected === 0 && !error.message.includes("private fixture details"));
});

test("fixture teardown preserves the rollback failure if cleanup also fails", (t) => {
  t.mock.method(console, "log", () => {});
  for (const restoreFails of [false, true]) {
    const restore = () => {
      if (restoreFails) throw new Error("Fixed restore failure");
    };
    const sql = (statement) => {
      if (statement.includes("DROP EVENT TRIGGER")) throw new Error("Fixed cleanup failure");
      return "t";
    };
    assert.throws(() => verifyRestoreRollback(sql, restore), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors.map((part) => part.message),
        restoreFails ? ["Fixed restore failure", "Fixed cleanup failure"] : ["Fixed cleanup failure"]);
      return true;
    });
  }
});
