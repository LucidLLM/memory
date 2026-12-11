import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { MemoryStore } from "../../packages/server/dist/storage.js";
import { add, byId, error, historyOf, listing, search, status, until } from "./service-fixture.mjs";

const original = { text: "Synthetic guardeddelete original", metadata: { stage: "original" }, source: "Race.Guarded-Delete" };
const savedText = "Synthetic guardeddelete saved edit";
const editedText = "Synthetic guardeddelete competing edit";
const replayKey = "guarded-edit-and-delete";

export async function assertDeleteUsesOneTimestamp({ database, workspace }) {
  const scope = { workspace, user: "fixture-delete-timestamp" };
  const id = "a63084b1-3c9d-48c4-8ebd-b34c54a7f0dd";
  const target = [scope.workspace, scope.user, id];
  const connection = await database.connect();
  let reusable = false;
  try {
    await connection.query("BEGIN");
    await connection.query("CREATE TEMPORARY SEQUENCE fixture_delete_clock");
    const seed = (workspace, user) => connection.query(`
      INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, transaction_timestamp()::timestamptz(3), transaction_timestamp()::timestamptz(3))
      RETURNING updated_at
    `, [workspace, user, id, original.text, original.metadata]);
    const { rows: [prior] } = await seed(scope.workspace, scope.user);
    await seed(scope.workspace, "fixture-delete-other-user");
    await seed("fixture-delete-other-workspace", scope.user);
    assert.ok(prior?.updated_at instanceof Date, "the fixture pins the previous update before the first clock tick");
    const store = new MemoryStore({
      async connect() {
        return {
          query(sql, values) {
            // Keep each service transaction inside the fixture's rolled-back transaction.
            if (sql === "BEGIN ISOLATION LEVEL READ COMMITTED") return connection.query("SAVEPOINT fixture_delete");
            if (sql === "COMMIT") return connection.query("RELEASE SAVEPOINT fixture_delete");
            if (sql === "ROLLBACK") return connection.query("ROLLBACK TO SAVEPOINT fixture_delete");
            // Advance the clock on each use while executing the storage statement in real PostgreSQL.
            const clock = "(transaction_timestamp() + nextval('pg_temp.fixture_delete_clock') * interval '1 millisecond')";
            return connection.query(sql.replaceAll("clock_timestamp()", clock), values);
          },
          on: connection.on.bind(connection),
          off: connection.off.bind(connection),
          release() {},
        };
      },
    });
    const remove = () => store.delete(scope, "fixture-delete-principal", id);
    assert.equal(await remove(), true, "the scoped delete finds the intended record");
    async function readback() {
      const { rows: [row] } = await connection.query(`
        SELECT deleted_at, deleted_at = updated_at AS same_timestamp, deleted_at > $4::timestamptz AS advances,
          (SELECT is_called AND last_value = 1 FROM pg_temp.fixture_delete_clock) AS sampled_once
        FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2 AND id = $3
      `, [...target, prior.updated_at]);
      assert.equal(row?.same_timestamp, true, "Delete stores one identical tombstone and update timestamp");
      assert.equal(row.advances, true, "The sampled deletion time follows the previous update");
      assert.equal(row.sampled_once, true, "The deletion clock is sampled only once");
      return row.deleted_at;
    }
    const firstTimestamp = await readback();
    assert.equal(await remove(), true, "a repeated scoped delete still finds its tombstone");
    assert.deepEqual(await readback(), firstTimestamp, "A repeated delete preserves the first timestamp");
    await connection.query(`
      UPDATE lucid_memory.memories SET updated_at = deleted_at + interval '1 millisecond'
      WHERE workspace_id = $1 AND user_id = $2 AND id = $3
    `, target);
    assert.equal(await remove(), true);
    assert.deepEqual(await readback(), firstTimestamp, "A legacy split timestamp keeps the original deletion time");
    const { rows: events } = await connection.query(`
      SELECT operation, effects, principal_id, occurred_at
      FROM lucid_memory.withdrawal_audit_events WHERE workspace_id = $1 AND user_id = $2
    `, target.slice(0, 2));
    assert.deepEqual(events, [{
      operation: "memory.deleted", effects: [[id, id]], principal_id: "fixture-delete-principal", occurred_at: firstTimestamp,
    }]);
    const { rows: [siblings] } = await connection.query(`
      SELECT count(*) = 2 AND bool_and(deleted_at IS NULL AND text = $4) AS intact
      FROM lucid_memory.memories WHERE id = $3 AND NOT (workspace_id = $1 AND user_id = $2)
    `, [...target, original.text]);
    assert.equal(siblings?.intact, true, "The same record ID stays live in both neighboring scopes");
  } finally {
    try {
      await connection.query("ROLLBACK");
      reusable = true;
    } finally {
      connection.release(!reusable);
    }
  }
  console.log("Delete timestamp verified: one clock sample sets both timestamps and a repeated delete preserves them.");
}

async function waitForBlockedWrite(control, blocker, waitEvents, query, description) {
  let pid;
  await until(async () => {
    const { rows } = await control.query(`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock'
        AND regexp_replace(query, '^[[:space:]]+', '') LIKE $2
        AND $1::integer = ANY(pg_blocking_pids(pid)) AND wait_event = ANY($3::text[])
    `, [blocker, query, waitEvents]);
    if (rows.length !== 1) return false;
    pid = rows[0].pid;
    return true;
  }, description, 1_400);
  return pid;
}

export async function prepareGuardedDelete({ database, workspace, base, key, owner }) {
  const submit = () => add(base, key, owner, replayKey, original.text, original.metadata, original.source);
  const receipt = status(await submit(), 201, "Receipt");
  assert.match(receipt.id, /^[0-9a-f-]{36}$/);
  const memory = (method, body) => byId(base, key, owner, receipt.id, method, body);
  const readHistory = () => historyOf(base, key, owner, receipt.id);
  const initial = status(await memory(), 200, "Memory");
  const saved = status(await memory("PATCH", {
    text: savedText, metadata: { stage: "saved" }, if_revision: initial.revision, retain_previous: true,
  }), 200, "Memory");
  const history = status(await readHistory(), 200, "PreviousResult");
  assert.ok(saved.revision !== initial.revision && history.current_revision === saved.revision &&
    history.previous?.revision === initial.revision && history.previous.text === original.text &&
    isDeepStrictEqual(history.previous.metadata, original.metadata), "a real guarded edit leaves a nonempty predecessor before racing");

  const scope = [workspace, owner];
  async function storedReceipt() {
    const { rows } = await database.query(`
      SELECT fingerprint, memory_id AS id, idempotency_key, created_at = $3::timestamptz AS original_time
      FROM lucid_memory.add_receipts WHERE workspace_id = $1 AND user_id = $2
    `, [...scope, receipt.created_at]);
    assert.ok(rows.length === 1 && rows[0].id === receipt.id && rows[0].idempotency_key === replayKey &&
      rows[0].original_time === true, "exactly one scoped receipt keeps its original identity and time");
    return rows[0];
  }
  const previousReceipt = await storedReceipt();
  const actions = {
    edit: () => memory("PATCH", { text: editedText, if_revision: saved.revision, retain_previous: true }),
    delete: () => memory("DELETE"),
  };

  async function overlap(first) {
    assert.ok(first === "edit" || first === "delete", "a supported request runs first");
    const second = first === "edit" ? "delete" : "edit";
    // The UUID is validated above. Only the fixture's newly created record can hit the barrier.
    await database.query(`
      CREATE FUNCTION lucid_memory.fixture_guarded_delete_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_WHEN = 'BEFORE' THEN
          -- Keep the waiting delete below the edit's timestamp unless it sees the committed row.
          NEW.updated_at = greatest(NEW.updated_at, OLD.updated_at + interval '1 minute');
        ELSE
          PERFORM pg_advisory_xact_lock(806501, 3);
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER fixture_guarded_delete_edit_time BEFORE UPDATE ON lucid_memory.memories
        FOR EACH ROW WHEN (NEW.id = '${receipt.id}'::uuid AND NEW.deleted_at IS NULL)
        EXECUTE FUNCTION lucid_memory.fixture_guarded_delete_barrier();
      CREATE TRIGGER fixture_guarded_delete_barrier AFTER UPDATE ON lucid_memory.memories
        FOR EACH ROW WHEN (NEW.id = '${receipt.id}'::uuid)
        EXECUTE FUNCTION lucid_memory.fixture_guarded_delete_barrier();
    `);
    const pending = new Map();
    const launch = (action) => pending.set(action, Promise.allSettled([actions[action]()]));
    try {
      const control = await database.connect();
      let locked = false;
      let usable = false;
      try {
        const { rows: [{ pid }] } = await control.query("SELECT pg_backend_pid() AS pid");
        await control.query("SELECT pg_advisory_lock(806501, 3)");
        locked = true;
        launch(first);
        const deleteQuery = "WITH locked_memory AS MATERIALIZED (%";
        const firstQuery = first === "edit" ? "WITH updated AS (%UPDATE lucid_memory.memories SET%" : deleteQuery;
        const firstPid = await waitForBlockedWrite(control, pid, ["advisory"], firstQuery,
          "the first write holding the row while waiting on the advisory barrier");
        launch(second);
        const query = second === "edit" ? "SELECT coalesce(edit_revision, id)%AS matches%" : deleteQuery;
        await waitForBlockedWrite(control, firstPid, ["tuple", "transactionid"], query,
          "the competing write blocked by the first write");
      } finally {
        try {
          if (locked) {
            const { rows: [{ released }] } = await control.query("SELECT pg_advisory_unlock(806501, 3) AS released");
            assert.equal(released, true, "the fixture released its advisory barrier");
            usable = true;
          }
        } finally {
          control.release(!usable);
          await Promise.all(pending.values());
        }
      }
    } finally {
      await database.query(`
        DROP TRIGGER fixture_guarded_delete_barrier ON lucid_memory.memories;
        DROP TRIGGER fixture_guarded_delete_edit_time ON lucid_memory.memories;
        DROP FUNCTION lucid_memory.fixture_guarded_delete_barrier()
      `);
    }
    const result = async (action) => {
      const [reply] = await pending.get(action);
      assert.equal(reply.status, "fulfilled", `${action} request completed through HTTP`);
      return reply.value;
    };
    return { edit: await result("edit"), deletion: await result("delete") };
  }

  function assertResponses(first, { edit, deletion }) {
    status(deletion, 204);
    if (first === "delete") {
      assert.equal(edit.status, 404, "DELETE-first guarded PATCH reports not_found");
      error(edit, 404, "not_found");
      return saved;
    }
    const updated = status(edit, 200, "Memory");
    assert.ok(updated.id === receipt.id && updated.created_at === receipt.created_at &&
      typeof updated.revision === "string" && updated.revision !== saved.revision && updated.text === editedText &&
      updated.source_ref === original.source && isDeepStrictEqual(updated.metadata, saved.metadata),
      "PATCH-first commits the guarded edit before deletion");
    return updated;
  }

  async function assertDeleted(lastLive) {
    const tombstone = async () => {
      const { rows } = await database.query(`
        SELECT id, deleted_at, created_at = $3::timestamptz AS original_time,
          deleted_at = updated_at AS same_timestamp, deleted_at >= $4::timestamptz AS follows_write,
          text IS NULL AND metadata IS NULL AND search_vector IS NULL AND source_ref IS NULL AND
          edit_revision IS NULL AND NOT EXISTS (
            SELECT 1 FROM lucid_memory.memory_revisions AS retained
            WHERE retained.workspace_id = memories.workspace_id AND retained.user_id = memories.user_id
              AND retained.memory_id = memories.id
          ) AS scrubbed
        FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2
      `, [...scope, receipt.created_at, lastLive.updated_at]);
      assert.ok(rows.length === 1 && rows[0].id === receipt.id && rows[0].deleted_at &&
        rows[0].original_time && rows[0].scrubbed, "the sole guarded-delete tombstone is content-free");
      assert.equal(rows[0].same_timestamp, true, "Guarded delete assigns identical tombstone and update times");
      assert.equal(rows[0].follows_write, true, "Guarded delete respects the last committed locked row update");
      return rows[0];
    };
    const deleted = await tombstone();
    const deletionEvents = async () => (await database.query(`
      SELECT sequence, occurred_at, approval_digest, effects
      FROM lucid_memory.withdrawal_audit_events
      WHERE workspace_id = $1 AND user_id = $2 AND operation = 'memory.deleted'
    `, scope)).rows;
    const expectedEvents = [{
      sequence: lastLive.revision === saved.revision ? "3" : "4",
      occurred_at: deleted.deleted_at, approval_digest: null, effects: [[receipt.id, lastLive.revision]],
    }];
    assert.deepEqual(await deletionEvents(), expectedEvents, "Delete withdraws the last committed live revision.");
    assert.ok(isDeepStrictEqual(await storedReceipt(), previousReceipt), "the guarded-delete receipt is unchanged");
    const replay = status(await submit(), 201, "Receipt");
    assert.ok(Object.keys(replay).sort().join(",") === "created_at,id" && replay.id === receipt.id &&
      replay.created_at === receipt.created_at, "replay returns the original content-free create receipt");
    status(await memory("DELETE"), 204);
    assert.deepEqual(await deletionEvents(), expectedEvents, "Repeating DELETE adds no event.");
    assert.ok(isDeepStrictEqual(await tombstone(), deleted), "replay and repeated deletion preserve the tombstone and timestamps");
    assert.ok(isDeepStrictEqual(await storedReceipt(), previousReceipt), "replay preserves the original receipt row");
    error(await memory(), 404, "not_found");
    error(await readHistory(), 404, "not_found");
    assert.equal(status(await listing(base, key, owner), 200, "ListResult").items.length, 0);
    assert.equal(status(await search(base, key, owner, "guardeddelete"), 200, "SearchResult").items.length, 0);
  }

  return { overlap, assertResponses, assertDeleted };
}
