import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { createCredentialRegistry, migrate } from "@lucidllm/memory-server";
import { MemoryStore } from "../../packages/server/dist/storage.js";
import { createServiceFixture, until } from "./service-fixture.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");

export async function proveAssistantCreate(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, workspace, cursorSecret, connectionString } = await fixture.initialize();
  await migrate(database);
  const user = "review-subject";
  const namespace = "preferences";
  const scope = { workspace, user };
  const credential = (key, fields = {}) => ({
    key_sha256: digest(key), principal_id: "review-host", workspace_id: workspace,
    role: "assistant_writer", user_id: user, namespace, ...fields,
  });
  const token = randomUUID();
  const replacement = randomUUID();
  const registry = createCredentialRegistry([credential(token)], cursorSecret);
  const store = new MemoryStore(database, cursorSecret, true);
  const apply = (key, body) => store.createAssistantPreference(() => registry.authenticate(token), key, body);
  const expiry = async (seconds) => (await database.query(
    "SELECT clock_timestamp() + $1 * interval '1 second' AS expiry", [seconds],
  )).rows[0].expiry.toISOString();
  const request = {
    user_id: user, namespace, key: randomUUID(), actor: "synthetic-reviewer", expires_at: await expiry(240),
    action: "put", expected: "absent", text: "Synthetic compact tables",
  };
  const counts = async () => (await database.query(`
    SELECT (SELECT count(*)::int FROM lucid_memory.memories) AS memories,
      (SELECT count(*)::int FROM lucid_memory.assistant_keys) AS bindings,
      (SELECT count(*)::int FROM lucid_memory.assistant_receipts) AS receipts,
      (SELECT count(*)::int FROM lucid_memory.withdrawal_audit_events) AS events,
      (SELECT count(*)::int FROM lucid_memory.add_receipts) AS ordinary
  `)).rows[0];
  const totals = (n, events = n) => ({ memories: n, bindings: n, receipts: n, events, ordinary: 0 });

  for (const seconds of [-1, 360]) {
    assert.equal(await apply(randomUUID(), { ...request, expires_at: await expiry(seconds) }), "review_expired");
  }
  const requestKey = randomUUID();
  for (const timing of ["BEFORE", "AFTER"]) {
    const deferred = timing === "AFTER";
    await database.query(`
      CREATE FUNCTION fail_review() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN ${deferred ? "RAISE EXCEPTION 'Synthetic commit failure';" : "RETURN NULL;"} END $$;
      CREATE ${deferred ? "CONSTRAINT" : ""} TRIGGER fail_review ${timing} INSERT ON lucid_memory.assistant_receipts
        ${deferred ? "DEFERRABLE INITIALLY DEFERRED" : ""} FOR EACH ROW EXECUTE FUNCTION fail_review()
    `);
    await assert.rejects(apply(requestKey, request), deferred ? /Synthetic commit failure/ : /receipt could not be stored/);
    assert.deepEqual(await counts(), totals(0));
    await database.query("DROP TRIGGER fail_review ON lucid_memory.assistant_receipts; DROP FUNCTION fail_review()");
  }

  // Force a wait after provisional writes. Revocation must undo the entire transaction.
  const blocker = await database.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [workspace, user]);
    const pending = apply(requestKey, request);
    try {
      await until(async () => (await blocker.query(`
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 2 AND NOT granted
      `)).rowCount > 0, "assistant create waiting for audit chain");
      registry.replace([]);
    } finally {
      await blocker.query("ROLLBACK");
      assert.equal(await pending, "unauthenticated");
    }
    assert.deepEqual(await counts(), totals(0));
    registry.replace([credential(token)]);
  } finally {
    blocker.release(true);
  }

  const pair = [requestKey, randomUUID()];
  const race = await Promise.all(pair.map((key) => apply(key, request)));
  const winner = race.findIndex((result) => result.outcome === "created");
  assert.ok(winner >= 0);
  const key = pair[winner];
  const { id } = race[winner];
  const receipt = { outcome: "created", id, revision: id, sequence: "1" };
  assert.deepEqual(race[winner], receipt);
  assert.equal(race[1 - winner], "key_taken");
  assert.deepEqual(await counts(), totals(1));
  const live = await store.get(scope, id);
  assert.ok(live.text === request.text);
  assert.deepEqual(live.metadata, {});
  assert.equal(live.source_ref, undefined);
  assert.equal(live.evidence_refs, undefined);
  assert.deepEqual(await store.resolveAssistantKey(scope, namespace, request.key), { state: "live", id, revision: id });
  assert.deepEqual((await store.search(scope, "compact", 2, {})).map((memory) => memory.id), [id]);
  const now = (await database.query("SELECT clock_timestamp() AS stamp")).rows[0].stamp.toISOString();
  assert.equal((await store.getAsOf(scope, id, now)).id, id);
  const { rows: [linked] } = await database.query(`
    SELECT r.actor, r.request_key_hash, r.fingerprint, e.principal_id, e.format_version, e.operation, e.effects
    FROM lucid_memory.assistant_receipts r JOIN lucid_memory.withdrawal_audit_events e USING (workspace_id, user_id, sequence)
    WHERE r.workspace_id = $1 AND r.user_id = $2 AND r.memory_id = $3
  `, [workspace, user, id]);
  assert.ok(linked.actor === request.actor && linked.request_key_hash === digest(key));
  assert.ok(linked.fingerprint === digest("lucid-memory:assistant:v1\0" + JSON.stringify(request, Object.keys(request).sort())));
  assert.equal(linked.principal_id, "review-host");
  assert.equal(linked.format_version, 2);
  assert.equal(linked.operation, "memory.created");
  assert.deepEqual(linked.effects, [[id, id]]);

  const expected = { id, revision: id };
  const { text, ...withoutText } = request;
  const deletion = { ...withoutText, expected, action: "delete" };
  for (const changed of [{ ...request, text: text + "." }, { ...request, key: randomUUID() }, { ...request, expected },
    { ...request, actor: "different" }, { ...request, expires_at: await expiry(120) }, deletion]) {
    assert.equal(await apply(key, changed), "idempotency_conflict");
  }
  for (const change of [{ principal_id: "other" }, { namespace: "other" }]) {
    registry.replace([credential(token, change)]);
    assert.equal(await apply(key, { ...request, namespace: change.namespace ?? namespace }), "forbidden");
  }
  registry.replace([credential(token)]);
  const shared = randomUUID();
  const contenders = [randomUUID(), randomUUID()].map((target) => ({ ...request, key: target }));
  const results = await Promise.all(contenders.map((body) => apply(shared, body)));
  assert.equal(results.filter((result) => result.outcome === "created").length, 1);
  const loser = results.indexOf("idempotency_conflict");
  assert.ok(loser >= 0);
  assert.deepEqual(await store.resolveAssistantKey(scope, namespace, contenders[loser].key), { state: "absent" });
  assert.deepEqual(await counts(), totals(2));

  const retryKey = randomUUID();
  const shortReview = { ...request, key: randomUUID(), expires_at: await expiry(1) };
  // Ignore the response, then recover from a fresh pool with a replacement credential after expiry.
  await apply(retryKey, shortReview);
  const { id: recovered } = await store.resolveAssistantKey(scope, namespace, shortReview.key);
  assert.ok(recovered);
  assert.equal(await store.delete(scope, "ordinary-writer", recovered), true);
  registry.replace([credential(replacement)]);
  assert.equal(await apply(retryKey, shortReview), "unauthenticated");
  await until(async () => (await expiry(0)) > shortReview.expires_at, "committed review expiry");
  const pool = new pg.Pool({ connectionString });
  try {
    const fresh = new MemoryStore(pool, cursorSecret);
    const retry = (token, body) => fresh.createAssistantPreference(() => registry.authenticate(replacement), token, body);
    assert.deepEqual(await fresh.resolveAssistantKey(scope, namespace, shortReview.key), { state: "retired" });
    const replay = { outcome: "created", id: recovered, revision: recovered, sequence: "3" };
    assert.deepEqual(await Promise.all([retry(retryKey, shortReview), retry(retryKey, shortReview)]), [replay, replay]);
    assert.equal(await retry(randomUUID(), { ...shortReview, expires_at: await expiry(120) }), "key_taken");
    assert.deepEqual(await counts(), totals(3, 4));
  } finally {
    await pool.end();
  }
}
