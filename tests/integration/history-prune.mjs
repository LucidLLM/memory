import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createMemoryClient } from "@lucidllm/memory";
import { verifyChain } from "../../scripts/withdrawal-audit.mjs";
import { createServiceFixture, endpoint, error, request, status } from "./service-fixture.mjs";

const scope = "workspace_id = $1 AND user_id = $2";
const evidenceRef = "Fixture.Pruned";
const otherEvidence = "Fixture.Other";
const holdError = { status: 409, code: "history_hold" };
const revision = (number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

async function seed(database, workspace, userId, id, expired, withSurvivors = false) {
  const extra = withSurvivors ? 2 : 0;
  await database.query(`
    INSERT INTO lucid_memory.memory_revisions (
      workspace_id, user_id, memory_id, position, revision, text, metadata, updated_at,
      evidence_refs, history_expires_at
    )
    SELECT $1, $2, $3, series, ('10000000-0000-4000-8000-' || lpad(series::text, 12, '0'))::uuid,
      'Synthetic predecessor', '{}', '2000-01-01', CASE WHEN series = 1 THEN ARRAY[$6::text] END,
      CASE
        WHEN series = $4 THEN '2000-01-02'::timestamptz
        WHEN series < $4 THEN '2000-01-03'::timestamptz
        WHEN series = $4 + 1 THEN statement_timestamp() + interval '1 day'
      END
    FROM generate_series(1, $4::integer + $5::integer) AS series
  `, [workspace, userId, id, expired, extra, evidenceRef]);
}

async function revisions(database, workspace, userId) {
  return (await database.query(`
    SELECT revision FROM lucid_memory.memory_revisions WHERE ${scope} ORDER BY revision
  `, [workspace, userId])).rows.map((row) => row.revision);
}

async function ledger(database, workspace, userId) {
  return (await database.query(`
    SELECT workspace_id, user_id, sequence::text, format_version, operation, occurred_at, principal_id,
      approval_digest, effects, previous_hash, event_hash
    FROM lucid_memory.withdrawal_audit_events WHERE ${scope} ORDER BY withdrawal_audit_events.sequence
  `, [workspace, userId])).rows.map((event) => ({ ...event, occurred_at: event.occurred_at.toISOString() }));
}

function reviewInput(userId, evidenceRef, { reviewToken, items }) {
  return { userId, evidenceRef, reviewToken, items: items.map(({ id, revision }) => ({ id, revision })) };
}

export async function proveHistoryPrune(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, apiKey, workspaceBKey, workspace, adminEnv, service } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const enabled = { ...adminEnv, MEMORY_POINT_IN_TIME_READS: "true" };
  const running = await fixture.start(enabled);
  const admin = createMemoryClient({ baseUrl: service, apiKey });
  const otherAdmin = createMemoryClient({ baseUrl: await fixture.startScoped(), apiKey: workspaceBKey });
  const userId = "pruning-fixture-user";
  const siblingUser = "pruning-fixture-sibling";
  const initial = await admin.add({ userId, text: "Synthetic live fact", evidenceRefs: [evidenceRef, otherEvidence] });
  const target = { userId, id: initial.id };
  const before = await admin.get(target);
  const otherWorkspace = "fixture-workspace-b";
  for (const [peerWorkspace, peerUser] of [[workspace, siblingUser], [otherWorkspace, userId]]) {
    await database.query(`
      INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
      VALUES ($1, $2, $3, 'Synthetic peer fact', '{}', '2000-01-01', '2000-01-01')
    `, [peerWorkspace, peerUser, initial.id]);
    await seed(database, peerWorkspace, peerUser, initial.id, 1);
  }

  const unusedEvidence = "Fixture.PreviouslyWithdrawn";
  const originalApproval = reviewInput(userId, unusedEvidence,
    await admin.previewEvidenceWithdrawal({ userId, evidenceRef: unusedEvidence }));
  const originalWithdrawal = await admin.applyEvidenceWithdrawal(originalApproval);
  await seed(database, workspace, userId, initial.id, 103, true);
  const priorPreview = await admin.previewEvidenceWithdrawal({ userId, evidenceRef });
  assert.deepEqual(priorPreview.items.map(({ retainedRemoved, retainedUpdated }) => [retainedRemoved, retainedUpdated]), [[1, 0]]);
  assert.deepEqual((await admin.history(target)).items.map(({ revision }) => revision), [revision(105), revision(104)]);
  const beforePrune = await ledger(database, workspace, userId);

  const path = endpoint + "/history/prune";
  const first = { userId, idempotencyKey: "fixture-prune-first" };
  const body = { user_id: userId };
  const raw = { method: "POST", replay: first.idempotencyKey, body };
  error(await request(service, path, raw), 401, "unauthenticated");
  error(await request(service, path, { method: "POST", body, key: apiKey }), 400, "validation_error");
  error(await request(service, path, {
    ...raw, key: apiKey, body: { ...body, workspace_id: otherWorkspace },
  }), 400, "validation_error");
  await admin.setHistoryHold({ userId, held: true, idempotencyKey: "hold-before-prune" });
  await assert.rejects(admin.pruneHistory(first), holdError);
  assert.equal((await revisions(database, workspace, userId)).length, 105);
  await admin.setHistoryHold({ userId, held: false, idempotencyKey: "release-before-prune" });

  const receipts = await Promise.all([admin.pruneHistory(first), admin.pruneHistory(first)]);
  assert.deepEqual(receipts, [{ prunedCount: 100 }, { prunedCount: 100 }]);
  assert.deepEqual(await revisions(database, workspace, userId), [100, 101, 102, 104, 105].map(revision));
  assert.deepEqual(await revisions(database, workspace, siblingUser), [revision(1)]);
  assert.deepEqual(await revisions(database, otherWorkspace, userId), [revision(1)]);
  assert.equal((await otherAdmin.get(target)).text, "Synthetic peer fact");
  assert.deepEqual(await admin.get(target), before);
  assert.equal((await admin.search({ userId, query: "synthetic" })).items[0].revision, before.revision);

  const refreshed = await admin.previewEvidenceWithdrawal({ userId, evidenceRef });
  assert.deepEqual(refreshed.items, [{ ...priorPreview.items[0], retainedRemoved: 0 }]);
  assert.notEqual(priorPreview.reviewToken, refreshed.reviewToken);
  await assert.rejects(admin.applyEvidenceWithdrawal(reviewInput(userId, evidenceRef, priorPreview)),
    { status: 409, code: "evidence_withdrawal_conflict" });
  assert.deepEqual(await admin.applyEvidenceWithdrawal(originalApproval), originalWithdrawal);
  const second = await request(service, path, { ...raw, key: apiKey, replay: "fixture-prune-second" });
  assert.deepEqual(status(second, 200, "HistoryPruneReceipt"), { pruned_count: 3 });
  const empty = { ...first, idempotencyKey: "fixture-prune-empty" };
  assert.deepEqual(await admin.pruneHistory(empty), { prunedCount: 0 });

  const exited = once(running, "exit", { signal: AbortSignal.timeout(8_000) });
  assert.ok(running.kill("SIGTERM"));
  assert.deepEqual(await exited, [0, null]);
  await fixture.start(enabled);
  await admin.setHistoryHold({ userId, held: true, idempotencyKey: "hold-after-prune" });
  assert.deepEqual(await admin.pruneHistory(first), { prunedCount: 100 });
  assert.deepEqual(await admin.pruneHistory(empty), { prunedCount: 0 });
  await assert.rejects(admin.pruneHistory({ ...first, idempotencyKey: "blocked-new-batch" }), holdError);
  assert.deepEqual(await revisions(database, workspace, userId), [revision(104), revision(105)]);

  const events = await ledger(database, workspace, userId);
  const pruning = events.filter(({ operation }) => operation === "history.pruned");
  assert.deepEqual(pruning.map(({ approval_digest, effects, principal_id }) => [approval_digest, effects, principal_id]), [
    [null, [...Array.from({ length: 99 }, (_, index) => index + 1), 103].map((number) => [initial.id, revision(number)]), "legacy"],
    [null, [100, 101, 102].map((number) => [initial.id, revision(number)]), "legacy"],
  ]);
  const checkpoint = { workspace_id: workspace, user_id: userId,
    sequence: beforePrune.at(-1).sequence, event_hash: beforePrune.at(-1).event_hash };
  const verified = verifyChain(checkpoint, events);
  assert.equal(verified.anchored_through, checkpoint.sequence);
  assert.equal(verified.supplied_through, events.at(-1).sequence);

  const receiptsInStore = await database.query(`
    SELECT key_hash, pruned_count FROM lucid_memory.history_prune_receipts WHERE ${scope} ORDER BY pruned_count
  `, [workspace, userId]);
  assert.deepEqual(receiptsInStore.rows, [
    ["fixture-prune-empty", 0], ["fixture-prune-second", 3], [first.idempotencyKey, 100],
  ].map(([key, pruned_count]) => ({ key_hash: createHash("sha256").update(key).digest("hex"), pruned_count })));
}

export async function proveHistoryPruneRollback(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, apiKey, workspace } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const service = await fixture.startScoped();
  const admin = createMemoryClient({ baseUrl: service, apiKey });
  const userId = "pruning-rollback-fixture";
  const target = await admin.add({ userId, text: "Synthetic rollback fact" });
  await seed(database, workspace, userId, target.id, 2);
  const before = await ledger(database, workspace, userId);
  const prune = { userId, idempotencyKey: "prune-retry-after-rollback" };
  const effects = [[target.id, revision(1)], [target.id, revision(2)]];
  await database.query(`
    CREATE FUNCTION lucid_memory.fixture_suppress_pruning() RETURNS trigger
    LANGUAGE plpgsql AS $fixture$ BEGIN RETURN NULL; END; $fixture$
  `);
  const failures = [
    ["memory_revisions", "DELETE", `WHEN (OLD.revision = '${revision(1)}')`],
    ["withdrawal_audit_events", "INSERT", "WHEN (NEW.operation = 'history.pruned')"],
    ["history_prune_receipts", "INSERT", ""],
  ];
  for (const [table, action, condition] of failures) {
    await database.query(`
      CREATE TRIGGER fixture_suppress_pruning BEFORE ${action} ON lucid_memory.${table} FOR EACH ROW
      ${condition} EXECUTE FUNCTION lucid_memory.fixture_suppress_pruning()
    `);
    try {
      await assert.rejects(admin.pruneHistory(prune), { status: 500, code: "internal_error" });
      assert.deepEqual(await revisions(database, workspace, userId), [revision(1), revision(2)]);
      assert.deepEqual(await ledger(database, workspace, userId), before);
      assert.equal((await database.query(`
        SELECT 1 FROM lucid_memory.history_prune_receipts WHERE ${scope}
      `, [workspace, userId])).rowCount, 0);
    } finally {
      await database.query(`DROP TRIGGER fixture_suppress_pruning ON lucid_memory.${table}`);
    }
  }

  const invalidEffects = [[], [[target.id, "invalid"]], [effects[0], effects[0]], effects.toReversed(),
    Array.from({ length: 101 }, (_, index) => [target.id, revision(index + 1)])];
  for (const invalid of invalidEffects) {
    await assert.rejects(database.query(`
      INSERT INTO lucid_memory.withdrawal_audit_events (
        workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
        approval_digest, effects, previous_hash, event_hash
      )
      VALUES ($1, $2, 2, 2, 'history.pruned', now(), 'legacy', NULL, $3::jsonb, $4, $4)
    `, [workspace, userId, JSON.stringify(invalid), "a".repeat(64)]),
    { code: "23514", constraint: invalid.length > 100
      ? "withdrawal_audit_events_effects_check" : "withdrawal_audit_events_mutation_check" });
  }
  assert.deepEqual(await admin.pruneHistory(prune), { prunedCount: 2 });
  assert.deepEqual(await revisions(database, workspace, userId), []);
  assert.deepEqual((await ledger(database, workspace, userId)).at(-1).effects, effects);
}
