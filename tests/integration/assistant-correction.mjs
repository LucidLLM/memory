import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { migrate } from "@lucidllm/memory-server";
import { MemoryStore } from "../../packages/server/dist/storage.js";
import { createServiceFixture } from "./service-fixture.mjs";

export async function proveAssistantCorrection(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, workspace, cursorSecret } = await fixture.initialize();
  await migrate(database);
  const user = "review-subject";
  const namespace = "preferences";
  const scope = { workspace, user };
  const principal = { ...scope, namespace, id: "review-host", role: "assistant_writer" };
  const store = new MemoryStore(database, cursorSecret, true);
  const put = (key, body, authority = principal) => store.putAssistantPreference(() => authority, key, body);
  const { rows: [clock] } = await database.query("SELECT clock_timestamp() + interval '4 minutes' AS expiry");
  const create = {
    user_id: user, namespace, key: randomUUID(), actor: "synthetic-reviewer", expires_at: clock.expiry.toISOString(),
    action: "put", expected: "absent", text: "Synthetic compact tables",
  };
  const { id } = await put(randomUUID(), create);
  const metadata = { format: "weekly" };
  const { revision } = await store.patch(scope, "ordinary", id, { if_revision: id, metadata, retain_history: true });
  const identity = "a".repeat(64);
  await store.indexMemory(scope, "indexer", id, revision, identity, [1, 0]);
  const expected = { id, revision };
  const correction = { ...create, expected, text: "Synthetic detailed listings" };
  const counts = async () => (await database.query(`
    SELECT (SELECT count(*)::int FROM lucid_memory.assistant_receipts) AS receipts,
      (SELECT count(*)::int FROM lucid_memory.withdrawal_audit_events) AS events,
      (SELECT count(*)::int FROM lucid_memory.memory_revisions) AS retained
  `)).rows[0];
  for (const change of [{ workspace: "other" }, { user: "other" }, { namespace: "other" }]) {
    assert.equal(await put(randomUUID(), { ...correction, user_id: change.user ?? user, namespace: change.namespace ?? namespace },
      { ...principal, ...change }), "not_found");
  }
  for (const change of [{ key: randomUUID() }, { expected: { ...expected, id: randomUUID() } }]) {
    assert.equal(await put(randomUUID(), { ...correction, ...change }), "not_found");
  }
  assert.equal(await put(randomUUID(), { ...correction, text: create.text }), "unchanged");
  assert.equal(await put(randomUUID(), { ...correction, expected: { id, revision: id } }), "revision_conflict");

  const requests = [randomUUID(), randomUUID()];
  await database.query(`
    CREATE FUNCTION suppress_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
    CREATE TRIGGER suppress_receipt BEFORE INSERT ON lucid_memory.assistant_receipts
      FOR EACH ROW EXECUTE FUNCTION suppress_receipt()
  `);
  await assert.rejects(put(requests[0], correction), /receipt could not be stored/);
  await database.query("DROP TRIGGER suppress_receipt ON lucid_memory.assistant_receipts; DROP FUNCTION suppress_receipt()");
  assert.deepEqual(await counts(), { receipts: 1, events: 3, retained: 1 });
  assert.equal((await store.get(scope, id)).revision, revision);
  assert.equal((await store.semanticIndexCoverage(scope, identity)).indexed_count, 1);

  const race = await Promise.all(requests.map((key) => put(key, correction)));
  const winner = race.findIndex((result) => result.outcome === "corrected");
  assert.ok(winner >= 0);
  assert.equal(race[1 - winner], "revision_conflict");
  const receipt = race[winner];
  const next = receipt.revision;
  assert.notEqual(next, revision);
  assert.deepEqual(receipt, { outcome: "corrected", id, revision: next, sequence: "4" });
  assert.deepEqual(await store.resolveAssistantKey(scope, namespace, create.key), { state: "live", id, revision: next });
  const live = await store.get(scope, id);
  assert.ok(live.text === correction.text);
  assert.deepEqual(live.metadata, metadata);
  const history = await store.history(scope, id);
  assert.deepEqual(history.items.map((item) => item.revision), [revision, id]);
  assert.ok(history.items[0].text === create.text);
  assert.deepEqual(history.items[0].metadata, metadata);
  assert.equal((await store.semanticIndexCoverage(scope, identity)).indexed_count, 0);
  assert.equal((await store.search(scope, "compact", 2, {})).length, 0);
  assert.deepEqual((await store.search(scope, "detailed", 2, {})).map((item) => item.id), [id]);
  const { rows: [event] } = await database.query(`
    SELECT e.principal_id, e.operation, e.effects, e.format_version, r.actor
    FROM lucid_memory.withdrawal_audit_events e JOIN lucid_memory.assistant_receipts r USING (workspace_id, user_id, sequence)
    WHERE r.workspace_id = $1 AND r.user_id = $2 AND r.sequence = $3
  `, [workspace, user, receipt.sequence]);
  assert.deepEqual(event, { principal_id: principal.id, operation: "memory.patched", effects: [[id, revision, next]],
    format_version: 2, actor: create.actor });
  const request = requests[winner];
  assert.deepEqual(await put(request, { ...correction, expected: { id: id.toUpperCase(), revision: revision.toUpperCase() } }), receipt);
  assert.equal(await put(request, create), "idempotency_conflict");
  assert.equal(await put(request, correction, { ...principal, id: "other" }), "forbidden");
  assert.deepEqual(await counts(), { receipts: 2, events: 4, retained: 2 });

  const edit = { ...correction, expected: { id, revision: next }, text: "Synthetic alternative" };
  const [reviewed, ordinary] = await Promise.all([
    put(randomUUID(), edit),
    store.patch(scope, "ordinary", id, { if_revision: next, text: "Synthetic legacy edit", retain_history: true }),
  ]);
  if (ordinary === "conflict") assert.equal(reviewed.outcome, "corrected");
  else {
    assert.notEqual(ordinary.revision, next);
    assert.equal(reviewed, "revision_conflict");
  }
  assert.deepEqual(await counts(), { events: 5, receipts: ordinary === "conflict" ? 3 : 2, retained: 3 });

  const current = await store.get(scope, id);
  const sourced = await store.patch(scope, "ordinary", id, { if_revision: current.revision, evidence_refs: ["synthetic"] });
  const before = await counts();
  assert.equal(await put(randomUUID(), { ...correction, expected: { id, revision: sourced.revision } }), "source_review_required");
  assert.deepEqual((await store.get(scope, id)).evidence_refs, ["synthetic"]);
  assert.deepEqual(await counts(), before);
  // Model a legacy source-only binding, which needs the ordinary editor too.
  await database.query(`
    UPDATE lucid_memory.memories SET source_ref = 'synthetic-source', evidence_refs = NULL
    WHERE workspace_id = $1 AND user_id = $2 AND id = $3
  `, [workspace, user, id]);
  assert.equal(await put(randomUUID(), { ...correction, expected: { id, revision: sourced.revision } }), "source_review_required");
  assert.equal((await store.get(scope, id)).source_ref, "synthetic-source");
  assert.deepEqual(await counts(), before);
  assert.equal(await store.delete(scope, "ordinary", id), true);
  assert.equal(await put(randomUUID(), correction), "not_found");
  assert.deepEqual(await put(request, correction), receipt);
}
