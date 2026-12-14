import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createMemoryClient } from "@lucidllm/memory";
import { createCredentialRegistry, createMemoryApp } from "@lucidllm/memory-server";
import { verifyChain } from "../../scripts/withdrawal-audit.mjs";
import { closeServer, createServiceFixture, endpoint, error, listen, request } from "./service-fixture.mjs";

const heldError = { kind: "http", status: 409, code: "history_hold" };

async function makeDuplicatePair(sdk, userId, text) {
  const keep = await sdk.add({ userId, text });
  const remove = await sdk.add({ userId, text });
  const preview = await sdk.previewConsolidation({ userId, keepId: keep.id, removeId: remove.id });
  return { userId, keepId: keep.id, removeId: remove.id, keepRevision: preview.keep.revision,
    removeRevision: preview.remove.revision };
}

async function readLedger(database, workspace, userId) {
  const { rows } = await database.query(`
    SELECT workspace_id, user_id, sequence::text, format_version, operation, occurred_at, principal_id,
      approval_digest, effects, previous_hash, event_hash
    FROM lucid_memory.withdrawal_audit_events WHERE workspace_id = $1 AND user_id = $2
    ORDER BY withdrawal_audit_events.sequence
  `, [workspace, userId]);
  return rows.map((event) => ({ ...event, occurred_at: event.occurred_at.toISOString() }));
}

export async function proveHistoryHold(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, apiKey, workspaceBKey, cursorSecret, workspace, service } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const standalone = await fixture.start();
  const admin = createMemoryClient({ baseUrl: service, apiKey });
  const otherWorkspace = createMemoryClient({ baseUrl: await fixture.startScoped(), apiKey: workspaceBKey });
  const writerKey = randomBytes(32).toString("hex");
  const userId = "held-fixture +/青";
  const sister = "unheld-fixture";
  const writerAuthority = createCredentialRegistry([{
    key_sha256: createHash("sha256").update(writerKey).digest("hex"),
    workspace_id: workspace, principal_id: "hold-fixture-writer", role: "write",
  }], cursorSecret);
  const writerHost = createServer(createMemoryApp({ pool: database, credentialRegistry: writerAuthority, cursorSecret }));
  const writerUrl = `http://127.0.0.1:${await listen(writerHost)}`;
  t.after(() => closeServer(writerHost));

  const evidenceRef = "Fixture.Held";
  const target = await admin.add({ userId, text: "synthetic held evidence", evidenceRefs: [evidenceRef] });
  const sisterTarget = await admin.add({ userId: sister, text: "synthetic unheld user" });
  const otherTarget = await otherWorkspace.add({ userId, text: "synthetic unheld workspace" });
  const tombstone = await admin.add({ userId, text: "synthetic retention batch member" });
  const batchReplay = { userId, createdThrough: tombstone.createdAt, items: [{ id: tombstone.id, revision: tombstone.id }] };
  assert.deepEqual(await admin.applyRetention(batchReplay), { deletedIds: [tombstone.id] });
  const oldEvidence = "Fixture.Hold.Replay";
  const empty = await admin.previewEvidenceWithdrawal({ userId, evidenceRef: oldEvidence });
  const oldApproval = { userId, evidenceRef: oldEvidence, reviewToken: empty.reviewToken, items: [] };
  assert.deepEqual(await admin.applyEvidenceWithdrawal(oldApproval), { deletedIds: [], keptIds: [] });
  const approvedPair = { ...await makeDuplicatePair(admin, userId, "synthetic approved duplicate"), decision: "approve" };
  const approvalReplay = await admin.decideConsolidation(approvedPair);
  const blockedPair = await makeDuplicatePair(admin, userId, "synthetic blocked duplicate");

  const set = { userId, held: true, idempotencyKey: "first-hold" };
  const expectHeld = { held: true };
  assert.deepEqual(await Promise.all([admin.setHistoryHold(set), admin.setHistoryHold(set)]), [expectHeld, expectHeld]);
  const path = endpoint + "/history/hold";
  const body = { user_id: userId, held: true };
  const rawHold = { method: "POST", body, replay: set.idempotencyKey };
  error(await request(writerUrl, path, { ...rawHold, key: writerKey }), 403, "forbidden");
  error(await request(service, path, rawHold), 401, "unauthenticated");
  error(await request(service, path, { key: apiKey, method: "POST", body }), 400, "validation_error");
  error(await request(service, path, {
    ...rawHold, key: apiKey, body: { ...body, workspace_id: "forged" },
  }), 400, "validation_error");
  assert.deepEqual(await admin.setHistoryHold({ ...set, idempotencyKey: "no-op-hold" }), expectHeld);
  await assert.rejects(admin.setHistoryHold({ ...set, held: false }), { status: 409, code: "idempotency_conflict" });

  for (let revision = target.id, edit = 1; edit <= 7; edit += 1) {
    ({ revision } = await admin.update({ userId, id: target.id,
      patch: { ifRevision: revision, text: `synthetic held edit ${edit}`, evidenceRefs: [evidenceRef] } }));
  }
  const review = await admin.previewEvidenceWithdrawal({ userId, evidenceRef });
  assert.deepEqual(review.items.map(({ retainedRemoved }) => retainedRemoved), [7]);
  assert.equal((await admin.history({ userId, id: target.id })).items.length, 5);
  const withdrawal = { userId, evidenceRef, reviewToken: review.reviewToken,
    items: review.items.map(({ id, revision }) => ({ id, revision })) };
  const newBatch = { ...batchReplay, createdThrough: target.createdAt, items: withdrawal.items };
  const ledgerBefore = await readLedger(database, workspace, userId);
  await Promise.all([
    assert.rejects(admin.delete({ userId, id: target.id }), heldError),
    assert.rejects(admin.applyRetention(newBatch), heldError),
    assert.rejects(admin.applyEvidenceWithdrawal(withdrawal), heldError),
    assert.rejects(admin.decideConsolidation({ ...blockedPair, decision: "approve" }), heldError),
  ]);
  assert.deepEqual(await admin.applyEvidenceWithdrawal(oldApproval), { deletedIds: [], keptIds: [] });
  assert.deepEqual(await admin.applyRetention(batchReplay), { deletedIds: [tombstone.id] });
  assert.deepEqual(await admin.decideConsolidation(approvedPair), approvalReplay);
  await admin.delete({ userId, id: tombstone.id });
  await assert.rejects(admin.delete({ userId, id: sisterTarget.id }), { status: 404, code: "not_found" });
  assert.deepEqual(await readLedger(database, workspace, userId), ledgerBefore);
  assert.equal((await admin.decideConsolidation({ ...blockedPair, decision: "reject" })).decision, "reject");
  await admin.delete({ userId: sister, id: sisterTarget.id });
  await otherWorkspace.delete({ userId, id: otherTarget.id });

  const stopped = once(standalone, "close");
  standalone.kill("SIGTERM");
  assert.deepEqual(await stopped, [0, null]);
  await fixture.start();
  await assert.rejects(admin.delete({ userId, id: target.id }), heldError);
  const release = { ...set, held: false, idempotencyKey: "release-hold" };
  assert.deepEqual(await admin.setHistoryHold(release), { held: false });
  assert.deepEqual(await admin.setHistoryHold(set), expectHeld, "a replay returns the original state without reactivating the hold");
  assert.deepEqual(await admin.applyEvidenceWithdrawal(withdrawal), { deletedIds: [target.id], keptIds: [] });

  const events = await readLedger(database, workspace, userId);
  const holdEvents = events.filter(({ operation }) => operation.startsWith("history.hold_"));
  assert.deepEqual(holdEvents.map(({ operation, principal_id, approval_digest, effects }) =>
    [operation, principal_id, approval_digest, effects]), [
    ["history.hold_set", "legacy", null, []], ["history.hold_released", "legacy", null, []],
  ]);
  assert.equal(events.at(-1).effects[0][3], 7);
  const { sequence, event_hash } = events.at(-1);
  assert.equal(verifyChain({ workspace_id: workspace, user_id: userId, sequence, event_hash }, events).anchored_through, sequence);
}

export async function proveHoldRollback(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, apiKey, workspace } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const admin = createMemoryClient({ baseUrl: await fixture.startScoped(), apiKey });
  const userId = "fixture-hold-failure";
  const input = { userId, held: true, idempotencyKey: "rollback-hold" };
  for (const [table, when] of [
    ["history_holds", ""],
    ["withdrawal_audit_events", "WHEN (NEW.operation = 'history.hold_set')"],
    ["history_hold_receipts", ""],
  ]) {
    await database.query(`
      CREATE FUNCTION lucid_memory.fail_hold_insert() RETURNS trigger
      LANGUAGE plpgsql AS $test$ BEGIN RETURN NULL; END; $test$;
      CREATE TRIGGER fail_hold_insert BEFORE INSERT ON lucid_memory.${table}
      FOR EACH ROW ${when} EXECUTE FUNCTION lucid_memory.fail_hold_insert()
    `);
    try {
      await assert.rejects(admin.setHistoryHold(input), { status: 500, code: "internal_error" });
      assert.deepEqual(await readLedger(database, workspace, userId), []);
      for (const owned of ["history_holds", "history_hold_receipts"]) {
        assert.equal((await database.query(`
          SELECT 1 FROM lucid_memory.${owned} WHERE workspace_id = $1 AND user_id = $2
        `, [workspace, userId])).rowCount, 0);
      }
    } finally {
      await database.query(`
        DROP TRIGGER fail_hold_insert ON lucid_memory.${table};
        DROP FUNCTION lucid_memory.fail_hold_insert()
      `);
    }
  }
  assert.deepEqual(await admin.setHistoryHold(input), { held: true });
  assert.equal((await readLedger(database, workspace, userId)).length, 1);
  await assert.rejects(database.query(`
    INSERT INTO lucid_memory.withdrawal_audit_events
      (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
       approval_digest, effects, previous_hash, event_hash)
    VALUES ($1, $2, 2, 2, 'history.hold_set', now(), 'legacy', NULL, '[["unexpected-effect"]]', $3, $3)
  `, [workspace, userId, "0".repeat(64)]), { code: "23514", constraint: "withdrawal_audit_events_mutation_check" });
}
