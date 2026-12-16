import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createMemoryClient } from "@lucidllm/memory";
import { schemas } from "@lucidllm/memory-contracts";
import { closeServer, createServiceFixture, endpoint, listen, request, sandboxDocker, until } from "./service-fixture.mjs";

const receiptTable = "lucid_memory.lexical_recall_receipts";
const applicationName = "receipt-fault-fixture";
const searchPath = endpoint + "/search";

async function readResponse(response) {
  const requestId = response.headers.get("x-request-id");
  assert.ok(schemas.RequestId.safeParse(requestId).success);
  return { status: response.status, requestId, body: await response.json() };
}

function assertUnavailable(result) {
  assert.equal(result.status, 503);
  assert.deepEqual(result.body, {
    error: { code: "unavailable", message: "The service is unavailable.", request_id: result.requestId },
  });
}

export async function proveAuditRecallFaults(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, adminEnv, apiKey, workspace, service, container } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const databaseUrl = new URL(adminEnv.MEMORY_DATABASE_URL);
  databaseUrl.searchParams.set("application_name", applicationName);
  databaseUrl.searchParams.set("options", "-c synchronous_commit=off");
  const auditedEnv = {
    ...adminEnv, MEMORY_DATABASE_URL: databaseUrl.toString(), MEMORY_LEXICAL_RECALL_RECEIPTS: "true",
  };
  const child = await fixture.start(auditedEnv);
  const userId = "recall-fault-fixture";
  const query = "recallfaultmarker";
  const client = createMemoryClient({ baseUrl: service, apiKey });
  const first = await client.add({ userId, text: query });
  const second = await client.add({ userId, text: query + " " + query });
  const revised = await client.update({
    id: first.id, userId, patch: { ifRevision: first.id, retainHistory: true, text: "Edited " + query },
  });
  const expected = [second.id, revised.revision];
  const read = (base = service, subject = userId) => fetch(base + searchPath, {
    method: "POST", signal: AbortSignal.timeout(7_000),
    headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
    body: JSON.stringify({ user_id: subject, query, mode: "lexical" }),
  });
  const receipts = async () => (await database.query(`SELECT * FROM ${receiptTable} ORDER BY request_id`)).rows;
  const assertStored = (receipt, requestId, subject, revisions) => {
    const { occurred_at, ...identity } = receipt;
    assert.ok(occurred_at instanceof Date && Number.isFinite(occurred_at.getTime()));
    assert.deepEqual(identity, {
      request_id: requestId, workspace_id: workspace, user_id: subject, principal_id: "legacy",
      revision_ids: revisions,
    });
  };
  const assertReceipt = (result, receipt, subject = userId, revisions = expected) => {
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items.map(({ revision }) => revision), revisions);
    assertStored(receipt, result.requestId, subject, revisions);
  };

  // Hold only the first user’s receipt inside COMMIT from a separate session.
  await database.query(`
    CREATE FUNCTION lucid_memory.pause_recall_receipt_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('synchronous_commit') NOT IN ('local', 'on') THEN
        RAISE EXCEPTION 'The fixture requires a locally durable recall receipt';
      END IF;
      PERFORM pg_advisory_xact_lock(833741, hashtext(NEW.user_id));
      RETURN NULL;
    END;
    $$;
    CREATE CONSTRAINT TRIGGER pause_recall_receipt_commit
      AFTER INSERT ON ${receiptTable} DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION lucid_memory.pause_recall_receipt_commit()
  `);
  const waitingSessions = async () => (await database.query(`
    SELECT pid, query FROM pg_stat_activity
    WHERE application_name = $1 AND wait_event_type = 'Lock' AND wait_event = 'advisory'
  `, [applicationName])).rows;
  const withBlockedReceipt = async (before, during, { terminate = false } = {}) => {
    const gate = await database.connect();
    let receivedHeaders = false;
    let pending;
    try {
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock(833741, hashtext($1))", [userId]);
      pending = read().then((response) => {
        receivedHeaders = true;
        return readResponse(response);
      });
      void pending.catch(() => {});
      let waiting;
      await until(async () => {
        [waiting] = await waitingSessions();
        return waiting !== undefined;
      }, "the lexical receipt COMMIT waiting for its advisory lock", 1_800);
      assert.equal(waiting.query, "COMMIT");
      assert.equal(receivedHeaders, false);
      assert.deepEqual(await receipts(), before);

      await during(pending);
      assert.deepEqual(await waitingSessions(), [waiting]);
      assert.equal(receivedHeaders, false);
      if (terminate) {
        const { rows: [terminated] } = await database.query("SELECT pg_terminate_backend($1, 1500) AS stopped", [waiting.pid]);
        assert.equal(terminated.stopped, true);
      }
    } finally {
      try {
        await gate.query("ROLLBACK");
      } finally {
        gate.release();
      }
    }
    return pending;
  };

  let emptyReceipt;
  const interrupted = await withBlockedReceipt([], async () => {
    const emptyUser = "recall-fault-empty";
    const empty = await readResponse(await read(service, emptyUser));
    const visible = await receipts();
    assert.equal(visible.length, 1);
    [emptyReceipt] = visible;
    assertReceipt(empty, emptyReceipt, emptyUser, []);
  }, { terminate: true });
  assertUnavailable(interrupted);
  assert.notEqual(interrupted.requestId, emptyReceipt.request_id);
  assert.deepEqual(await receipts(), [emptyReceipt]);
  await until(async () => (await request(service, "/ready")).status === 200, "readiness after backend termination");

  // Consume the real successful upstream response, then close the downstream socket before sending headers.
  const upstream = Promise.withResolvers();
  const bridge = createServer((incoming, outgoing) => {
    fetch(service + searchPath, {
      method: incoming.method, headers: incoming.headers, body: incoming, duplex: "half",
      signal: AbortSignal.timeout(7_000),
    }).then(readResponse).then(upstream.resolve, upstream.reject).finally(() => outgoing.destroy());
  });
  const bridgeBase = "http://127.0.0.1:" + await listen(bridge);
  let lost;
  try {
    [lost] = await Promise.all([
      upstream.promise,
      assert.rejects(read(bridgeBase), (error) =>
        error instanceof TypeError && error.cause?.code === "UND_ERR_SOCKET" && error.cause.socket?.bytesRead === 0),
    ]);
  } finally {
    await closeServer(bridge);
  }
  const committed = await receipts();
  assert.equal(committed.length, 2);
  assert.deepEqual(committed.find(({ request_id }) => request_id === emptyReceipt.request_id), emptyReceipt);
  const durable = committed.find(({ request_id }) => request_id === lost.requestId);
  assertReceipt(lost, durable);

  assert.equal((await database.query("SHOW fsync")).rows[0].fsync, "on");
  sandboxDocker("kill", "--signal=KILL", container);
  assert.equal(sandboxDocker("inspect", "--format", "{{.State.Running}}", container), "false");
  assert.equal((await request(service, "/health")).status, 200);
  const outage = await readResponse(await read());
  assertUnavailable(outage);
  await until(async () => (await request(service, "/ready")).status === 503, "readiness during PostgreSQL outage");
  sandboxDocker("start", container);
  await until(async () => (await request(service, "/ready")).status === 200, "readiness after PostgreSQL crash recovery");

  const closed = once(child, "close");
  child.kill("SIGTERM");
  assert.deepEqual(await closed, [0, null]);
  const restarted = await fixture.start(auditedEnv);
  await until(async () => (await request(service, "/ready")).status === 200, "readiness after service restart");

  assert.deepEqual(await receipts(), committed);
  // Change a selected record after the search has staged its receipt but before COMMIT finishes.
  let replacement;
  const retry = await withBlockedReceipt(committed, async () => {
    replacement = await client.update({
      id: first.id, userId, patch: { ifRevision: revised.revision, retainHistory: true, text: "Replaced " + query },
    });
    assert.notEqual(replacement.revision, revised.revision);
    assert.deepEqual(await receipts(), committed);
  });
  const recovered = await receipts();
  assert.equal(recovered.length, 3);
  assert.deepEqual(recovered.filter(({ request_id }) => request_id !== retry.requestId), committed);
  assertReceipt(retry, recovered.find(({ request_id }) => request_id === retry.requestId));

  const fresh = await readResponse(await read());
  const requestIds = [emptyReceipt.request_id, interrupted.requestId, lost.requestId, outage.requestId,
    retry.requestId, fresh.requestId];
  assert.equal(new Set(requestIds).size, requestIds.length);
  const latest = await receipts();
  assert.equal(latest.length, 4);
  assert.deepEqual(latest.filter(({ request_id }) => request_id !== fresh.requestId), recovered);
  const current = [second.id, replacement.revision];
  assertReceipt(fresh, latest.find(({ request_id }) => request_id === fresh.requestId), userId, current);

  // PostgreSQL has already received COMMIT. Keep it blocked until the service and client socket are gone.
  const crash = withBlockedReceipt(latest, async (pending) => {
    const killed = once(restarted, "close", { signal: AbortSignal.timeout(2_000) });
    assert.ok(restarted.kill("SIGKILL"));
    assert.deepEqual(await killed, [null, "SIGKILL"]);
    await assert.rejects(pending);
    assert.deepEqual(await receipts(), latest);
  });
  await assert.rejects(crash, (error) =>
    error instanceof TypeError && ["UND_ERR_SOCKET", "ECONNRESET"].includes(error.cause?.code));

  await until(async () => (await receipts()).length > latest.length, "receipt commit after the service crash");
  const afterCrash = await receipts();
  assert.equal(afterCrash.length, latest.length + 1);
  const extra = afterCrash.filter(({ request_id }) => !requestIds.includes(request_id));
  assert.equal(extra.length, 1);
  const crashId = extra[0].request_id;
  assert.ok(schemas.RequestId.safeParse(crashId).success);
  assertStored(extra[0], crashId, userId, current);
  assert.deepEqual(afterCrash.filter(({ request_id }) => request_id !== crashId), latest);

  await fixture.start(auditedEnv);
  await until(async () => (await request(service, "/ready")).status === 200, "readiness after service crash");
  assert.deepEqual(await receipts(), afterCrash);
  const resumed = await readResponse(await read());
  assert.ok(!requestIds.includes(resumed.requestId) && resumed.requestId !== crashId);
  const final = await receipts();
  assert.equal(final.length, afterCrash.length + 1);
  assert.deepEqual(final.filter(({ request_id }) => request_id !== resumed.requestId), afterCrash);
  assertReceipt(resumed, final.find(({ request_id }) => request_id === resumed.requestId), userId, current);
}
