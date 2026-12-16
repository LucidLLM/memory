import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createMemoryClient } from "@lucidllm/memory";
import { createMemoryApp } from "@lucidllm/memory-server";
import { closeServer, createServiceFixture, endpoint, listen } from "./service-fixture.mjs";

export async function proveLexicalRecallReceipts(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, service, workspace, apiKey, workspaceBKey, adminEnv, cursorSecret } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const unaudited = await fixture.start();
  const embedded = await fixture.startScoped();
  const admin = createMemoryClient({ baseUrl: service, apiKey });
  const alternate = createMemoryClient({ baseUrl: embedded, apiKey: workspaceBKey });
  const userId = "lexical-receipt-fixture";
  const text = "synthetic recallmarker";
  const sourceRef = "Fixture.Recall";
  const original = await admin.add({ userId, text, sourceRef });
  const edited = await admin.update({
    id: original.id, userId, patch: { text: text + " edited", ifRevision: original.id, retainHistory: true },
  });
  const second = await admin.add({ userId, text, sourceRef });
  const filtered = await admin.add({ userId, text });
  const otherSubject = await admin.add({ userId: "lexical-receipt-other-subject", text, sourceRef });
  const otherWorkspace = await alternate.add({ userId, text, sourceRef });
  const read = async (overrides = {}, options = {}) => {
    const response = await fetch((options.base ?? service) + endpoint + "/search", {
      method: "POST",
      signal: AbortSignal.timeout(7_000),
      headers: { authorization: "Bearer " + (options.key ?? apiKey), "content-type": "application/json",
        ...(options.requestId ? { "x-request-id": options.requestId } : {}) },
      body: JSON.stringify({ user_id: userId, query: "recallmarker", source_ref: sourceRef, ...overrides }),
    });
    return { status: response.status, requestId: response.headers.get("x-request-id"), body: await response.json() };
  };
  const receipt = async (requestId) => {
    const { rows } = await database.query("SELECT * FROM lucid_memory.lexical_recall_receipts WHERE request_id = $1", [requestId]);
    return rows[0];
  };
  const receipts = async () => (await database.query(
    "SELECT *, occurred_at::text AS exact_time FROM lucid_memory.lexical_recall_receipts ORDER BY request_id",
  )).rows;
  const stop = async (process) => {
    const exit = once(process, "close");
    process.kill("SIGTERM");
    assert.deepEqual(await exit, [0, null]);
  };
  const verify = async (result, expected) => {
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items.map(({ revision }) => revision), expected);
    const { occurred_at, ...record } = await receipt(result.requestId);
    assert.ok(occurred_at instanceof Date);
    assert.deepEqual(record, {
      request_id: result.requestId, workspace_id: workspace, user_id: userId, principal_id: "legacy", revision_ids: expected,
    });
  };

  const control = await read({ explain: true });
  assert.equal(control.status, 200);
  const expected = control.body.items.map(({ revision }) => revision);
  assert.deepEqual(new Set(expected), new Set([edited.revision, second.id]));
  for (const id of [original.id, filtered.id, otherSubject.id, otherWorkspace.id]) assert.ok(!expected.includes(id));
  assert.equal(await receipt(control.requestId), undefined);
  await stop(unaudited);

  const enabled = { ...adminEnv, MEMORY_LEXICAL_RECALL_RECEIPTS: "true" };
  const running = await fixture.start(enabled);
  const audit = await read({ explain: true }, { requestId: control.requestId });
  assert.notEqual(audit.requestId, control.requestId);
  assert.deepEqual(audit.body, control.body);
  await verify(audit, expected);
  await verify(await read({ mode: "lexical", limit: 1 }), expected.slice(0, 1));
  await verify(await read({ query: "syntheticemptyrecall" }), []);

  // Distinct term frequencies rank all 101 matches independently of timestamps and UUIDs.
  const query = "recallboundary";
  const ranked = [];
  for (let count = 101; count >= 1; count--) {
    const { id } = await admin.add({ userId, sourceRef, text: (query + " ").repeat(count).trim() });
    ranked.push(id);
  }
  const lastId = ranked[99];
  const last = await admin.update({
    id: lastId, userId, patch: { ifRevision: lastId, text: `${query} ${query} edited` },
  });
  assert.notEqual(last.revision, lastId);
  const full = await read({ query, limit: 100 });
  await verify(full, [...ranked.slice(0, 99), last.revision]);
  const saved = await receipt(full.requestId);

  for (const [result, status, code] of [
    [await read({ query, limit: 101 }), 400, "validation_error"],
    [await read({}, { key: "invalid-fixture-token" }), 401, "unauthenticated"],
    [await read({ user_id: null }), 400, "validation_error"],
    [await read({ mode: "semantic" }), 503, "semantic_unavailable"],
  ]) {
    assert.equal(result.status, status);
    assert.equal(result.body.error.code, code);
    assert.ok(result.requestId);
    assert.equal(result.body.error.request_id, result.requestId);
    assert.equal(await receipt(result.requestId), undefined);
  }
  assert.deepEqual(await receipt(full.requestId), saved);

  const withFault = async (action, trigger, check) => {
    await database.query(`
      CREATE FUNCTION lucid_memory.recall_fixture_reject() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN ${action} END; $$;
      CREATE ${trigger} FOR EACH ROW EXECUTE FUNCTION lucid_memory.recall_fixture_reject()
    `);
    try {
      await check();
    } finally {
      await database.query(`DROP TRIGGER recall_fixture_reject ON lucid_memory.lexical_recall_receipts;
        DROP FUNCTION lucid_memory.recall_fixture_reject()`);
    }
  };
  const assertUnavailable = async (base) => {
    const failure = await read({}, { base });
    assert.equal(failure.status, 503);
    assert.ok(failure.requestId);
    assert.deepEqual(failure.body, {
      error: { code: "unavailable", message: "The service is unavailable.", request_id: failure.requestId },
    });
    assert.equal(await receipt(failure.requestId), undefined);
  };
  const verifyRecovery = async (base, prior) => {
    const retry = await read({}, { base });
    await verify(retry, expected);
    const after = await receipts();
    assert.equal(after.length, prior.length + 1);
    assert.deepEqual(after.filter((row) => row.request_id !== retry.requestId), prior);
  };
  const beforeInsert = "TRIGGER recall_fixture_reject BEFORE INSERT ON lucid_memory.lexical_recall_receipts";
  const reject = "RAISE EXCEPTION 'synthetic receipt rejection';";
  await withFault("RETURN NULL;", beforeInsert, () => assertUnavailable(service));
  await withFault(reject,
    "CONSTRAINT TRIGGER recall_fixture_reject AFTER INSERT ON lucid_memory.lexical_recall_receipts DEFERRABLE INITIALLY DEFERRED",
    () => assertUnavailable(service));

  const mixed = createServer(createMemoryApp({
    pool: database, principals: [{ key: apiKey, workspace }], cursorSecret, lexicalRecallReceipts: true,
    embedding: { identity: "a".repeat(64), dimensions: 2, async embed() { return [1, 0]; } },
  }));
  try {
    const base = `http://127.0.0.1:${await listen(mixed)}`;
    const client = createMemoryClient({ baseUrl: base, apiKey });
    await client.indexMemory({ userId, id: original.id, ifRevision: edited.revision });
    const lexical = await read({ mode: "lexical" }, { base });
    await verify(lexical, expected);
    const prior = await receipts();
    const assertSemantic = async () => {
      const result = await read({ mode: "semantic", explain: true }, { base });
      assert.equal(result.status, 200);
      assert.equal(result.body.explanation.matched_on, "live_embedding");
      assert.deepEqual(result.body.items.map(({ revision }) => revision), [edited.revision]);
      assert.deepEqual(await receipts(), prior);
    };
    await assertSemantic();
    await withFault(reject, beforeInsert, async () => {
      await assertUnavailable(base);
      await assertSemantic();
    });
    await verifyRecovery(base, prior);
  } finally {
    await closeServer(mixed);
  }

  let invalidations = 0;
  const gate = { isReady: () => invalidations === 0, invalidate: () => { invalidations += 1; } };
  for (const readiness of [gate, undefined]) {
    const audited = createServer(createMemoryApp({
      pool: database, principals: [{ key: apiKey, workspace }], cursorSecret, lexicalRecallReceipts: true, readiness,
    }));
    const base = `http://127.0.0.1:${await listen(audited)}`;
    try {
      const before = invalidations;
      await verify(await read({}, { base }), expected);
      assert.equal(invalidations, before, "Successful audited recall keeps readiness intact.");
      await withFault("RAISE insufficient_privilege;", beforeInsert, () => assertUnavailable(base));
      assert.equal(invalidations, 1);
    } finally {
      await closeServer(audited);
    }
  }

  for (const revisions of [Array(101).fill(second.id), [null], [[second.id]]]) {
    await assert.rejects(database.query(`
      INSERT INTO lucid_memory.lexical_recall_receipts (request_id, workspace_id, user_id, principal_id, revision_ids)
      VALUES (gen_random_uuid(), $1, $2, 'legacy', $3)
    `, [workspace, userId, revisions]), { code: "23514" });
  }

  const prior = await receipts();
  await stop(running);
  const disabled = await fixture.start({ ...adminEnv, MEMORY_LEXICAL_RECALL_RECEIPTS: "false" });
  const assertUnaudited = async () => {
    const matches = await read({ explain: true });
    assert.equal(matches.status, 200);
    assert.deepEqual(matches.body, control.body);
    const empty = await read({ mode: "lexical", query: "syntheticemptyrecall" });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.items, []);
    assert.deepEqual(await receipts(), prior);
  };
  await assertUnaudited();
  await withFault(reject, beforeInsert, async () => {
    await assertUnaudited();
    await stop(disabled);
    await fixture.start(enabled);
    await assertUnavailable(service);
    assert.deepEqual(await receipts(), prior);
  });
  await verifyRecovery(service, prior);

  await admin.eraseMemory({ userId, id: original.id, ifRevision: edited.revision, idempotencyKey: "recall-fixture-erase" });
  await verify(audit, expected);
  await verify(await read(), [second.id]);
}
