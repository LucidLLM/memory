import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { migrate } from "@lucidllm/memory-server";
import { MemoryStore } from "../../packages/server/dist/storage.js";
import { createServiceFixture } from "./service-fixture.mjs";

export async function proveAssistantDeletion(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, workspace, cursorSecret } = await fixture.initialize();
  await migrate(database);
  const user = "review-subject";
  const namespace = "preferences";
  const scope = { workspace, user };
  const principal = { ...scope, namespace, id: "review-host", role: "assistant_writer" };
  const store = new MemoryStore(database, cursorSecret, true);
  const apply = (key, body, authority = principal) => store.applyAssistantWrite(() => authority, key, body);
  const { rows: [clock] } = await database.query("SELECT clock_timestamp() + interval '4 minutes' AS expiry");
  const review = {
    user_id: user, namespace, key: randomUUID(), actor: "synthetic-reviewer", expires_at: clock.expiry.toISOString(),
  };
  const create = { ...review, action: "put", expected: "absent", text: "Synthetic compact tables" };
  const createKey = randomUUID();
  const original = await apply(createKey, create);
  const { id } = original;
  const sibling = await apply(randomUUID(), { ...create, namespace: "other", text: "Synthetic sibling" },
    { ...principal, namespace: "other" });

  // An ordinary editor has attached live and retained evidence since creation.
  const prior = await store.patch(scope, "ordinary", id, { if_revision: id, retain_history: true, evidence_refs: ["past"] });
  const { revision } = await store.patch(scope, "ordinary", id, {
    if_revision: prior.revision, retain_history: true, evidence_refs: ["current"], metadata: { profile: { layout: "table" } },
  });
  const identity = "a".repeat(64);
  await store.indexMemory(scope, "indexer", id, revision, identity, [1, 0]);
  const expected = { id, revision };
  const deletion = { ...review, action: "delete", expected };
  const key = randomUUID();
  const counts = async () => (await database.query(`
    SELECT (SELECT count(*)::int FROM lucid_memory.assistant_receipts) AS receipts,
      (SELECT count(*)::int FROM lucid_memory.withdrawal_audit_events) AS events,
      (SELECT count(*)::int FROM lucid_memory.memory_revisions) AS retained
  `)).rows[0];
  for (const change of [{ workspace: "other" }, { user: "other" }, { namespace: "other" }]) {
    assert.equal(await apply(key, { ...deletion, user_id: change.user ?? user, namespace: change.namespace ?? namespace },
      { ...principal, ...change }), "not_found");
  }
  assert.equal(await apply(key, { ...deletion, key: randomUUID() }), "not_found");
  assert.equal(await apply(key, { ...deletion, expected: { id: sibling.id, revision: sibling.revision } }), "not_found");
  assert.equal(await apply(key, { ...deletion, expected: { id, revision: prior.revision } }), "revision_conflict");
  assert.equal(await apply(key, { ...deletion, expires_at: "2000-01-01T00:00:00.000Z" }), "review_expired");
  await store.setHistoryHold(scope, "admin", randomUUID(), true);
  assert.equal(await apply(key, deletion), "history_hold");
  await store.setHistoryHold(scope, "admin", randomUUID(), false);

  await database.query(`
    CREATE FUNCTION fail_delete_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic delete commit failure'; END $$;
    CREATE CONSTRAINT TRIGGER fail_delete_commit AFTER INSERT ON lucid_memory.assistant_receipts
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_delete_commit()
  `);
  await assert.rejects(apply(key, deletion), /Synthetic delete commit failure/);
  await database.query("DROP TRIGGER fail_delete_commit ON lucid_memory.assistant_receipts; DROP FUNCTION fail_delete_commit()");
  assert.deepEqual(await counts(), { receipts: 2, events: 7, retained: 2 });
  const { rows: [snapshot] } = await database.query("SELECT clock_timestamp() AS stamp");
  const at = snapshot.stamp.toISOString();
  assert.equal((await store.getAsOf(scope, id, at)).revision, revision);
  assert.deepEqual((await store.history(scope, id)).items.map((item) => item.revision), [prior.revision, id]);
  assert.equal((await store.refreshProfile(scope, ["layout"])).attributes[0].evidence.id, id);
  assert.equal((await store.lookupEvidence(scope, "past", 5)).items[0].retained, true);
  assert.equal((await store.lookupEvidence(scope, "current", 5)).items[0].live, true);
  assert.equal((await store.semanticSearch(scope, identity, [1, 0], 5, {}))[0].id, id);
  assert.equal((await store.search(scope, "compact", 5, {}))[0].id, id);

  const receipt = { outcome: "deleted", id, revision, sequence: "8" };
  assert.deepEqual(await Promise.all([apply(key, deletion), apply(key, deletion)]), [receipt, receipt]);
  assert.deepEqual(await store.resolveAssistantKey(scope, namespace, review.key), { state: "retired" });
  assert.deepEqual(await store.resolveAssistantKey(scope, "other", review.key),
    { state: "live", id: sibling.id, revision: sibling.revision });
  assert.deepEqual((await store.list(scope, 5)).map((item) => item.id), [sibling.id]);
  assert.equal(await store.get(scope, id), undefined);
  assert.equal(await store.getAsOf(scope, id, at), undefined);
  assert.equal(await store.history(scope, id), undefined);
  assert.deepEqual((await store.refreshProfile(scope, ["layout"])).attributes, []);
  for (const ref of ["past", "current"]) assert.deepEqual((await store.lookupEvidence(scope, ref, 5)).items, []);
  assert.deepEqual(await store.semanticSearch(scope, identity, [1, 0], 5, {}), []);
  assert.deepEqual(await store.search(scope, "compact", 5, {}), []);
  const { rows: [event] } = await database.query(`
    SELECT e.principal_id, e.operation, e.effects, e.format_version, r.actor,
      m.deleted_at IS NOT NULL AND m.text IS NULL AND m.metadata IS NULL AND m.source_ref IS NULL
        AND m.evidence_refs IS NULL AND m.edit_revision IS NULL AND m.embedding IS NULL
        AND m.embedding_revision IS NULL AND m.embedding_identity IS NULL AS cleared
    FROM lucid_memory.withdrawal_audit_events e JOIN lucid_memory.assistant_receipts r USING (workspace_id, user_id, sequence)
    JOIN lucid_memory.memories m ON (m.workspace_id, m.user_id, m.id) = (r.workspace_id, r.user_id, r.memory_id)
    WHERE r.workspace_id = $1 AND r.user_id = $2 AND r.sequence = $3
  `, [workspace, user, receipt.sequence]);
  assert.deepEqual(event, { principal_id: principal.id, operation: "memory.deleted", effects: [[id, revision]],
    format_version: 2, actor: review.actor, cleared: true });
  assert.equal(await apply(randomUUID(), deletion), "not_found");
  assert.equal(await apply(randomUUID(), create), "key_taken");
  assert.deepEqual(await apply(createKey, create), original);
  assert.equal(await apply(key, { ...create, expected }), "idempotency_conflict");
  assert.equal(await apply(key, deletion, { ...principal, id: "other" }), "forbidden");
  assert.deepEqual(await apply(key, { ...deletion, expected: { id: id.toUpperCase(), revision: revision.toUpperCase() } }), receipt);
  assert.deepEqual(await counts(), { receipts: 3, events: 8, retained: 0 });

  const target = { ...create, key: randomUUID() };
  const fresh = await apply(randomUUID(), target);
  const guard = { id: fresh.id, revision: fresh.revision };
  const [removed, corrected] = await Promise.all([
    apply(randomUUID(), { ...deletion, key: target.key, expected: guard }),
    apply(randomUUID(), { ...target, expected: guard, text: "Synthetic alternative" }),
  ]);
  if (removed.outcome === "deleted") assert.equal(corrected, "not_found");
  else {
    assert.equal(removed, "revision_conflict");
    assert.equal(corrected.outcome, "corrected");
  }
  assert.deepEqual(await counts(), { receipts: 5, events: 10, retained: removed.outcome === "deleted" ? 0 : 1 });
}
