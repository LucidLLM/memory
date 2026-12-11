import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createMemoryClient } from "@lucidllm/memory";
import { verifyChain } from "../../scripts/withdrawal-audit.mjs";
import { createServiceFixture, endpoint, error, request, until } from "./service-fixture.mjs";

const notFound = { status: 404, code: "not_found" };
const conflict = { status: 409, code: "revision_conflict" };

async function auditEvents(database, keys) {
  const { rows } = await database.query(`
    SELECT workspace_id, user_id, sequence::text, format_version, operation, occurred_at, principal_id, approval_digest,
      effects, previous_hash, event_hash FROM lucid_memory.withdrawal_audit_events
    WHERE workspace_id = $1 AND user_id = $2 ORDER BY withdrawal_audit_events.sequence
  `, keys);
  return rows.map((row) => ({ ...row, occurred_at: row.occurred_at.toISOString() }));
}

export async function proveMemoryErase(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, apiKey, workspace, workspaceBKey, service, adminEnv } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const options = { ...adminEnv, MEMORY_POINT_IN_TIME_READS: "true" };
  const running = await fixture.start(options);
  const admin = createMemoryClient({ baseUrl: service, apiKey });
  const scoped = await fixture.startScoped();
  const embedded = createMemoryClient({ baseUrl: scoped, apiKey });
  const other = createMemoryClient({ baseUrl: scoped, apiKey: workspaceBKey });
  const userId = "erase-fixture-user";
  const peerUser = "erase-fixture-sibling";
  const evidenceRef = "Fixture.Erase";
  const initialInput = { userId, text: "erasablefixture original", metadata: { profile: { marker: "synthetic" } },
    sourceRef: "Fixture.Erase.Source", evidenceRefs: [evidenceRef] };
  const createKey = { idempotencyKey: "erase-fixture-create" };
  const initial = await admin.add(initialInput, createKey);
  const target = { userId, id: initial.id };
  const before = await admin.get(target);
  const keys = [workspace, userId];
  const { rows: [interval] } = await database.query(`
    SELECT history_at FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2 AND id = $3
  `, [...keys, initial.id]);
  const firstBoundary = interval.history_at.toISOString();
  await until(async () => {
    const { rows: [clock] } = await database.query("SELECT clock_timestamp() > $1::timestamptz + interval '1 ms' AS elapsed",
      [firstBoundary]);
    return clock.elapsed;
  }, "the next historical interval");
  const head = await admin.update({ ...target, patch: { text: "erasablefixture updated", ifRevision: before.revision,
    retainHistory: true, changeReason: "synthetic historical reason" } });
  for (const [peerWorkspace, subject] of [[workspace, peerUser], ["fixture-workspace-b", userId]]) {
    await database.query(`INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
      VALUES ($1, $2, $3, 'Synthetic peer fact', '{}', now(), now())`, [peerWorkspace, subject, initial.id]);
  }
  const unaffected = await admin.add({ userId, text: "Synthetic sibling in the same scope" });
  await database.query(`
    UPDATE lucid_memory.memories SET embedding = ARRAY[1,0]::double precision[],
      embedding_revision = $4, embedding_identity = repeat('f', 64)
    WHERE workspace_id = $1 AND user_id = $2 AND id = $3
  `, [...keys, initial.id, head.revision]);
  assert.equal((await admin.get({ ...target, asOf: firstBoundary })).revision, before.revision);
  assert.equal((await admin.history(target)).items[0].revision, before.revision);
  assert.equal((await admin.previous(target)).previous.revision, before.revision);
  assert.equal((await admin.search({ userId, query: "erasablefixture" })).items[0].id, initial.id);
  assert.equal((await admin.lookupEvidence({ userId, evidenceRef })).items[0].id, initial.id);
  assert.equal((await admin.refreshProfile({ userId, keys: ["marker"] })).attributes[0].value, "synthetic");

  const erase = { ...target, ifRevision: head.revision, idempotencyKey: "erase-fixture" };
  const path = endpoint + "/" + initial.id + "/erase";
  const raw = { method: "POST", replay: erase.idempotencyKey, body: { user_id: userId, if_revision: head.revision } };
  error(await request(service, path, raw), 401, "unauthenticated");
  error(await request(service, path, { ...raw, key: apiKey, replay: undefined }), 400, "validation_error");
  error(await request(service, path, { ...raw, key: apiKey, body: { ...raw.body, workspace_id: workspace } }), 400, "validation_error");
  await assert.rejects(other.eraseMemory(erase), conflict);
  await assert.rejects(admin.eraseMemory({ ...erase, userId: peerUser }), conflict);
  await assert.rejects(embedded.eraseMemory({ ...erase, id: randomUUID() }), notFound);
  await assert.rejects(admin.eraseMemory({ ...erase, ifRevision: before.revision }), conflict);
  await admin.setHistoryHold({ userId, held: true, idempotencyKey: "hold-before-erase" });
  await assert.rejects(admin.eraseMemory({ ...erase, ifRevision: before.revision }), conflict);
  await assert.rejects(embedded.eraseMemory(erase), { status: 409, code: "history_hold" });
  await admin.setHistoryHold({ userId, held: false, idempotencyKey: "release-before-erase" });

  assert.deepEqual(await Promise.all([admin.eraseMemory(erase), admin.eraseMemory(erase)]), [undefined, undefined]);
  await embedded.eraseMemory(erase);
  await assert.rejects(embedded.eraseMemory({ ...erase, idempotencyKey: "erase-tombstone" }), notFound);
  for (const change of [{ id: unaffected.id }, { ifRevision: before.revision }]) {
    await assert.rejects(embedded.eraseMemory({ ...erase, ...change }), { status: 409, code: "idempotency_conflict" });
  }
  for (const at of [firstBoundary, head.updatedAt]) await assert.rejects(admin.get({ ...target, asOf: at }), notFound);
  await assert.rejects(admin.get(target), notFound);
  await assert.rejects(admin.previous(target), notFound);
  await assert.rejects(admin.history(target), notFound);
  assert.deepEqual((await admin.search({ userId, query: "erasablefixture" })).items, []);
  assert.deepEqual((await admin.lookupEvidence({ userId, evidenceRef })).items, []);
  assert.deepEqual((await admin.refreshProfile({ userId, keys: ["marker"] })).attributes, []);
  assert.equal((await admin.get({ userId, id: unaffected.id })).id, unaffected.id);
  assert.equal((await other.get(target)).text, "Synthetic peer fact");
  assert.equal((await admin.get({ ...target, userId: peerUser })).text, "Synthetic peer fact");
  assert.deepEqual(await admin.add(initialInput, createKey), initial);
  await assert.rejects(admin.get(target), notFound);
  const { rows: [cleared] } = await database.query(`
    SELECT deleted_at IS NOT NULL AND text IS NULL AND metadata IS NULL AND source_ref IS NULL AND
      edit_revision IS NULL AND evidence_refs IS NULL AND search_vector IS NULL AND embedding IS NULL AND
      embedding_revision IS NULL AND embedding_identity IS NULL AS tombstone,
      NOT EXISTS (SELECT 1 FROM lucid_memory.memory_revisions WHERE
        workspace_id = $1 AND user_id = $2 AND memory_id = $3) AS history_removed
    FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2 AND id = $3
  `, [...keys, initial.id]);
  assert.deepEqual(cleared, { tombstone: true, history_removed: true });
  const { rows: [receipt] } = await database.query(`
    SELECT key_hash, memory_id, revision FROM lucid_memory.memory_erase_receipts WHERE workspace_id = $1 AND user_id = $2
  `, keys);
  assert.deepEqual(receipt, { key_hash: createHash("sha256").update(erase.idempotencyKey).digest("hex"),
    memory_id: initial.id, revision: head.revision });

  await admin.setHistoryHold({ userId, held: true, idempotencyKey: "hold-after-erase" });
  const stopped = once(running, "close");
  running.kill("SIGTERM");
  await stopped;
  const rotatedKey = randomUUID().replaceAll("-", "");
  await fixture.start({ ...options, MEMORY_API_KEY: rotatedKey });
  const rotated = createMemoryClient({ baseUrl: service, apiKey: rotatedKey });
  await assert.rejects(admin.eraseMemory(erase), { status: 401, code: "unauthenticated" });
  await rotated.eraseMemory({ ...erase, id: initial.id.toUpperCase(), ifRevision: head.revision.toUpperCase() });
  await assert.rejects(rotated.eraseMemory({ ...erase, idempotencyKey: "still-a-tombstone" }), notFound);

  const events = await auditEvents(database, keys);
  assert.deepEqual(events.filter(({ operation }) => operation === "memory.erased").map(({ effects }) => effects),
    [[[initial.id, head.revision]]]);
  const last = events.at(-1);
  const verified = verifyChain({
    workspace_id: workspace, user_id: userId, sequence: last.sequence, event_hash: last.event_hash,
  }, events);
  assert.equal(verified.anchored_through, last.sequence);
  assert.equal(verified.pending_count, 0);
}

export async function proveMemoryEraseRollback(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, apiKey, workspace } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const service = await fixture.startScoped();
  const admin = createMemoryClient({ baseUrl: service, apiKey });
  const userId = "erase-fixture-rollback";
  const { id } = await admin.add({ userId, text: "Synthetic original content" });
  const target = { userId, id };
  const update = await admin.update({ ...target, patch: { text: "Synthetic newer content", ifRevision: id, retainHistory: true } });
  const erase = { ...target, ifRevision: update.revision, idempotencyKey: "interrupted-erase" };
  const keys = [workspace, userId];
  const beforeAudit = await auditEvents(database, keys);
  const beforeHistory = await admin.history(target);

  for (const [table, operation, condition] of [
    ["memories", "UPDATE", "WHEN (NEW.deleted_at IS NOT NULL)"],
    ["memory_revisions", "DELETE", ""],
    ["withdrawal_audit_events", "INSERT", "WHEN (NEW.operation = 'memory.erased')"],
    ["memory_erase_receipts", "INSERT", ""],
  ]) {
    await database.query(`
      CREATE FUNCTION lucid_memory.erase_fixture_failure() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RETURN NULL; END; $$;
      CREATE TRIGGER erase_fixture_failure BEFORE ${operation} ON lucid_memory.${table}
        FOR EACH ROW ${condition} EXECUTE FUNCTION lucid_memory.erase_fixture_failure()
    `);
    try {
      await assert.rejects(admin.eraseMemory(erase), { status: 500, code: "internal_error" });
      assert.deepEqual(await admin.get(target), update);
      assert.deepEqual(await admin.history(target), beforeHistory);
      assert.deepEqual(await auditEvents(database, keys), beforeAudit);
      const receipts = await database.query(`SELECT 1 FROM lucid_memory.memory_erase_receipts
        WHERE workspace_id = $1 AND user_id = $2`, keys);
      assert.equal(receipts.rowCount, 0);
    } finally {
      await database.query(`DROP TRIGGER erase_fixture_failure ON lucid_memory.${table};
        DROP FUNCTION lucid_memory.erase_fixture_failure()`);
    }
  }

  const prior = beforeAudit.at(-1);
  for (const effects of [[], [[id, update.revision, "synthetic content"]], [[id, update.revision], [id, id]]]) {
    await assert.rejects(database.query(`
      INSERT INTO lucid_memory.withdrawal_audit_events
        (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
         approval_digest, effects, previous_hash, event_hash)
      VALUES ($1, $2, $3, 2, 'memory.erased', now(), 'legacy', NULL, $4::jsonb, $5, $5)
    `, [...keys, Number(prior.sequence) + 1, JSON.stringify(effects), prior.event_hash]),
    { code: "23514", constraint: "withdrawal_audit_events_mutation_check" });
  }
  await admin.eraseMemory(erase);
  await assert.rejects(admin.get(target), notFound);
  assert.equal((await auditEvents(database, keys)).length, beforeAudit.length + 1);
}
