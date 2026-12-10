import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createMemoryClient } from "@lucidllm/memory";
import { createCredentialRegistry, createMemoryApp } from "@lucidllm/memory-server";
import { closeServer, listen } from "./service-fixture.mjs";

const conflict = { status: 409, code: "evidence_withdrawal_conflict" };
const revoked = { status: 409, code: "evidence_revoked" };
const ids = ({ items }) => items.map(({ id }) => id);
const approvalOf = (target, preview) => ({
  ...target, reviewToken: preview.reviewToken, items: preview.items.map(({ id, revision }) => ({ id, revision })),
});
const run = promisify(execFile);
const example = fileURLToPath(new URL("../../examples/plain/dist/withdraw-evidence.js", import.meta.url));

async function exerciseWithdrawalExample(baseUrl, apiKey) {
  const env = { LANG: "C.UTF-8", MEMORY_BASE_URL: baseUrl, MEMORY_API_KEY: apiKey };
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  for (const answer of ["", "WITHDRAW"]) {
    const result = run(process.execPath, [example], { env, timeout: 12_000 });
    let beforeApproval = "";
    result.child.stdout.on("data", (chunk) => {
      if (result.child.stdin.writableEnded) return;
      beforeApproval += chunk;
      if (beforeApproval.includes("Type WITHDRAW")) result.child.stdin.end(answer + "\n");
    });
    const { stdout, stderr } = await result;
    assert.equal(stderr, "");
    assert.match(beforeApproval, /Route invoices to the temporary red queue[^\n]+Delete[^\n]+None/);
    assert.match(beforeApproval, /Customer updates require a one-page summary[^\n]+Keep[^\n]+Synthetic\.Approved-Policy/);
    assert.doesNotMatch(beforeApproval, /Verified|cancelled/);
    if (answer === "WITHDRAW") {
      assert.match(stdout, /Verified withdrawn-only fact is absent from recall and profile/);
      assert.match(stdout, /Verified independently supported fact is still recalled with its remaining evidence/);
    } else {
      assert.match(stdout, /Withdrawal cancelled/);
      assert.doesNotMatch(stdout, /Verified/);
    }
  }
  console.log("Evidence withdrawal example verified: printed its impact before accepting cancellation or approval.");
}

export async function exerciseEvidenceWithdrawal({ database, apiKey, workspace, workspaceBKey, cursorSecret, logs }) {
  const userId = "fixture-evidence-withdrawal";
  const evidenceRef = "Fixture.Withdrawn";
  const independent = "Fixture.Independent";
  const scope = { userId };
  const target = { ...scope, evidenceRef };
  const otherScope = { userId: `${userId}-other` };
  const otherWorkspace = `${workspace}.withdrawal-other`;
  const principalId = "fixture-withdrawal-host";
  const actor = "operator:withdrawal-reviewer";
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const credentialRegistry = createCredentialRegistry([
    { key_sha256: digest(apiKey), workspace_id: workspace, principal_id: principalId, role: "admin" },
    { key_sha256: digest(workspaceBKey), workspace_id: otherWorkspace, principal_id: "fixture-other-withdrawal", role: "admin" },
  ], cursorSecret);
  const readAttribution = async (reference = evidenceRef) => (await database.query(`
    SELECT principal_id, actor FROM lucid_memory.evidence_withdrawals
    WHERE workspace_id = $1 AND user_id = $2 AND evidence_hash = $3
  `, [workspace, userId, digest(reference)])).rows;
  const server = createServer(createMemoryApp({
    pool: database, cursorSecret, credentialRegistry,
    log: (event) => logs.push(JSON.stringify(event)),
    embedding: {
      identity: "a".repeat(64), dimensions: 2,
      async embed(text) { return text.includes("crimson") ? [1, 0] : [0, 1]; },
    },
  }));

  try {
    const baseUrl = `http://127.0.0.1:${await listen(server)}`;
    await exerciseWithdrawalExample(baseUrl, apiKey);
    const owner = createMemoryClient({ baseUrl, apiKey });
    const foreign = createMemoryClient({ baseUrl, apiKey: workspaceBKey });
    const add = (text, evidenceRefs, metadata) => owner.add({ ...scope, text, evidenceRefs, metadata });
    const read = (id) => owner.get({ ...scope, id });
    const edit = async (id, patch) => owner.update({
      ...scope, id, patch: { ifRevision: (await read(id)).revision, ...patch },
    });
    const history = (id) => owner.history({ ...scope, id });
    const keyword = (query) => owner.search({ ...scope, query });
    const semantic = (query) => owner.search({ ...scope, query, mode: "semantic", limit: 2 });

    const fallback = await add("Verified default queue", [independent], { profile: { queue: "default" } });
    const withdrawnInput = {
      ...scope, text: "The obsolete crimson queue is mandatory.", evidenceRefs: [evidenceRef],
      metadata: { profile: { queue: "crimson", obsoleteFlag: true } },
    };
    const addOptions = { idempotencyKey: "fixture-withdrawal-add" };
    const removed = await owner.add(withdrawnInput, addOptions);
    const kept = await add("An established checklist", [independent]);
    const oldest = await read(kept.id);
    const shared = await edit(kept.id, {
      text: "The earlier checklist was confirmed twice.", evidenceRefs: [evidenceRef, independent],
      retainHistory: true,
    });
    await edit(kept.id, {
      text: "An obsolete intermediate draft", evidenceRefs: [evidenceRef], retainHistory: true,
    });
    const current = await edit(kept.id, {
      text: "The emerald checklist is still required.", evidenceRefs: [evidenceRef, independent],
      metadata: { profile: { checklist: true } }, retainHistory: true, changeReason: "Replace the intermediate draft.",
    });
    const historyOnly = await add("An earlier unsupported note", [evidenceRef]);
    const historyOnlyBefore = await edit(historyOnly.id, {
      text: "A newer note with no evidence IDs", evidenceRefs: [], retainHistory: true,
    });
    const neighbor = await owner.add({ ...otherScope, text: withdrawnInput.text, evidenceRefs: [evidenceRef] });
    const foreignNeighbor = await foreign.add({ ...withdrawnInput });
    const neighborBefore = await owner.get({ ...otherScope, id: neighbor.id });
    const foreignBefore = await foreign.get({ ...scope, id: foreignNeighbor.id });
    const before = await read(removed.id);
    const historyBefore = await history(kept.id);

    const firstPreview = await owner.previewEvidenceWithdrawal(target);
    const expected = [
      { id: removed.id, revision: before.revision, action: "delete", remainingEvidenceRefs: [],
        retainedRemoved: 0, retainedUpdated: 0 },
      { id: kept.id, revision: current.revision, action: "keep", remainingEvidenceRefs: [independent],
        retainedRemoved: 1, retainedUpdated: 1 },
      { id: historyOnly.id, revision: historyOnlyBefore.revision, action: "keep", remainingEvidenceRefs: [],
        retainedRemoved: 1, retainedUpdated: 0 },
    ].sort((left, right) => left.id.localeCompare(right.id));
    assert.deepEqual(firstPreview.items, expected);
    assert.deepEqual(await read(removed.id), before);
    assert.deepEqual(await read(kept.id), current);
    assert.deepEqual(await history(kept.id), historyBefore);
    assert.deepEqual(ids(await foreign.previewEvidenceWithdrawal(target)), [foreignNeighbor.id]);
    assert.deepEqual(ids(await owner.previewEvidenceWithdrawal({ ...otherScope, evidenceRef })), [neighbor.id]);
    await assert.rejects(foreign.applyEvidenceWithdrawal(approvalOf(target, firstPreview)), conflict);
    await assert.rejects(owner.applyEvidenceWithdrawal(approvalOf({ ...otherScope, evidenceRef }, firstPreview)), conflict);

    // A stale revision and a newly matching record must each invalidate approval.
    const changed = await edit(removed.id, { evidenceRefs: [evidenceRef] });
    await assert.rejects(owner.applyEvidenceWithdrawal(approvalOf(target, firstPreview)), conflict);
    assert.deepEqual(await read(removed.id), changed);
    const preview = await owner.previewEvidenceWithdrawal(target);
    const approval = { ...approvalOf(target, preview), actor };
    const forged = await fetch(`${baseUrl}/v1/memories/evidence/withdrawal/apply`, {
      method: "POST",
      headers: { "authorization": `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        user_id: userId, evidence_ref: evidenceRef, review_token: approval.reviewToken, items: approval.items,
        actor, principal_id: "fixture-forged-principal",
      }),
    });
    assert.equal(forged.status, 400);
    assert.equal((await forged.json()).error.code, "validation_error");
    assert.deepEqual(await readAttribution(), []);
    const late = await add("An additional matching record", [evidenceRef]);
    await assert.rejects(owner.applyEvidenceWithdrawal(approval), conflict);
    assert.deepEqual(await read(kept.id), current);
    await owner.delete({ ...scope, id: late.id });

    for (const record of [changed, current]) {
      await owner.indexMemory({ ...scope, id: record.id, ifRevision: record.revision });
    }
    const profileInput = { ...scope, keys: ["queue", "obsoleteFlag", "checklist"] };
    assert.deepEqual(ids(await keyword("crimson")), [removed.id]);
    assert.deepEqual(ids(await semantic("crimson")), [removed.id, kept.id]);
    const profileBefore = await owner.refreshProfile(profileInput);
    assert.deepEqual(profileBefore.attributes.map(({ key, value }) => [key, value]),
      [["queue", "crimson"], ["obsoleteFlag", true], ["checklist", true]]);

    // Suppress each kind of write without an SQL error. Every reviewed change
    // and its receipt must succeed together, even when the driver reports no error.
    await database.query(`
      CREATE FUNCTION lucid_memory.reject_fixture_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.user_id = 'fixture-evidence-withdrawal' THEN
          CASE TG_ARGV[0]
            WHEN 'receipt' THEN RETURN NULL;
            WHEN 'delete' THEN IF NEW.deleted_at IS NOT NULL THEN RETURN NULL; END IF;
            WHEN 'keep' THEN IF NEW.deleted_at IS NULL THEN RETURN NULL; END IF;
          END CASE;
        END IF;
        RETURN NEW;
      END;
      $$;
    `);
    try {
      for (const [action, operation, table] of [
        ["delete", "UPDATE", "memories"],
        ["keep", "UPDATE", "memories"],
        ["receipt", "INSERT", "evidence_withdrawals"],
      ]) {
        await database.query(`CREATE TRIGGER reject_fixture_withdrawal BEFORE ${operation} ON lucid_memory.${table}
          FOR EACH ROW EXECUTE FUNCTION lucid_memory.reject_fixture_withdrawal('${action}')`);
        try {
          await assert.rejects(owner.applyEvidenceWithdrawal(approval), { status: 500, code: "internal_error" });
        } finally {
          await database.query(`DROP TRIGGER reject_fixture_withdrawal ON lucid_memory.${table}`);
        }
        assert.deepEqual(await readAttribution(), []);
        assert.deepEqual(await owner.previewEvidenceWithdrawal(target), preview);
        assert.deepEqual(await read(removed.id), changed);
        assert.deepEqual(await read(kept.id), current);
        assert.deepEqual(await history(kept.id), historyBefore);
        assert.deepEqual(ids(await semantic("crimson")), [removed.id, kept.id]);
      }
    } finally {
      await database.query("DROP FUNCTION lucid_memory.reject_fixture_withdrawal()");
    }

    const [receipt, concurrentReceipt] = await Promise.all([
      owner.applyEvidenceWithdrawal(approval),
      owner.applyEvidenceWithdrawal(approval),
    ]);
    assert.deepEqual(receipt, { deletedIds: [removed.id], keptIds: [kept.id, historyOnly.id].sort() });
    assert.deepEqual(concurrentReceipt, receipt);
    assert.deepEqual(await owner.applyEvidenceWithdrawal({
      ...approval, items: [...approval.items].reverse(), actor: "operator:fixture-replay",
    }), receipt);
    const firstAttribution = [{ principal_id: principalId, actor }];
    assert.deepEqual(await readAttribution(), firstAttribution);
    const emptyAfter = await owner.previewEvidenceWithdrawal(target);
    assert.deepEqual(emptyAfter.items, []);
    await assert.rejects(owner.applyEvidenceWithdrawal(approvalOf(target, emptyAfter)), conflict);
    assert.deepEqual(await owner.lookupEvidence(target), { items: [], nextCursor: null });
    await assert.rejects(read(removed.id), { status: 404, code: "not_found" });
    assert.deepEqual(ids(await keyword("crimson")), []);
    assert.deepEqual(ids(await keyword("emerald")), [kept.id]);
    assert.deepEqual(ids(await semantic("crimson")), [kept.id]);
    assert.deepEqual(ids(await semantic("emerald")), [kept.id]);

    const survivor = await read(kept.id);
    assert.notEqual(survivor.revision, current.revision);
    assert.deepEqual(survivor, { ...current, revision: survivor.revision, evidenceRefs: [independent] });
    const retained = await history(kept.id);
    assert.equal(retained.currentRevision, survivor.revision);
    assert.deepEqual(retained.items, historyBefore.items.slice(1).map((record) =>
      record.revision === shared.revision ? { ...record, evidenceRefs: [independent] } : record));
    assert.equal(retained.items.at(-1).revision, oldest.revision);
    const otherSurvivor = await read(historyOnly.id);
    assert.notEqual(otherSurvivor.revision, historyOnlyBefore.revision);
    assert.deepEqual(otherSurvivor, { ...historyOnlyBefore, revision: otherSurvivor.revision });
    assert.deepEqual(await history(historyOnly.id), { currentRevision: otherSurvivor.revision, items: [] });
    const profileAfter = await owner.refreshProfile(profileInput);
    assert.deepEqual(profileAfter.attributes.map(({ key, value, evidence }) => [key, value, evidence.id]),
      [["queue", "default", fallback.id], ["checklist", true, kept.id]]);
    assert.deepEqual(profileAfter.attributes[1].evidence.evidenceRefs, [independent]);
    assert.deepEqual(await owner.get({ ...otherScope, id: neighbor.id }), neighborBefore);
    assert.deepEqual(await foreign.get({ ...scope, id: foreignNeighbor.id }), foreignBefore);
    assert.deepEqual(ids(await owner.search({ ...otherScope, query: "crimson" })), [neighbor.id]);
    assert.deepEqual(ids(await foreign.search({ ...scope, query: "crimson" })), [foreignNeighbor.id]);

    assert.deepEqual(await owner.add(withdrawnInput, addOptions), removed, "The original create receipt can replay without restoring the fact.");
    await assert.rejects(owner.add(withdrawnInput), revoked);
    await assert.rejects(edit(kept.id, { evidenceRefs: [evidenceRef, independent] }), revoked);
    assert.deepEqual(await read(kept.id), survivor);
    const unused = { ...scope, evidenceRef: "Fixture.WithdrawnUnused" };
    const unusedReview = await owner.previewEvidenceWithdrawal(unused);
    assert.deepEqual(await owner.applyEvidenceWithdrawal(approvalOf(unused, unusedReview)), { deletedIds: [], keptIds: [] });
    assert.deepEqual(await readAttribution(unused.evidenceRef), [{ principal_id: principalId, actor: null }]);
    await assert.rejects(add("An unused withdrawn reference", [unused.evidenceRef]), revoked);

    const intended = { ...scope, evidenceRef: "Fixture.ReviewIntended" };
    const different = { ...scope, evidenceRef: "Fixture.ReviewDifferent" };
    const sharedTarget = await add("Two evidence IDs support this fact", [intended.evidenceRef, different.evidenceRef]);
    const intendedReview = await owner.previewEvidenceWithdrawal(intended);
    const differentReview = await owner.previewEvidenceWithdrawal(different);
    const intendedApproval = approvalOf(intended, intendedReview);
    assert.deepEqual(intendedApproval.items, approvalOf(different, differentReview).items);
    assert.notEqual(intendedReview.reviewToken, differentReview.reviewToken);
    await assert.rejects(owner.applyEvidenceWithdrawal({ ...intendedApproval, evidenceRef: different.evidenceRef }), conflict);
    assert.deepEqual((await read(sharedTarget.id)).evidenceRefs, [intended.evidenceRef, different.evidenceRef]);

    const lineageTarget = { ...scope, evidenceRef: "Fixture.WithdrawnAfterConsolidation" };
    const lineageKeep = await add("An independently verified schedule", [lineageTarget.evidenceRef, independent]);
    const lineageRemove = await add("An independently verified schedule", [independent]);
    const pair = await owner.previewConsolidation({ ...scope, keepId: lineageKeep.id, removeId: lineageRemove.id });
    await owner.decideConsolidation({ ...scope, keepId: pair.keep.id, removeId: pair.remove.id,
      keepRevision: pair.keep.revision, removeRevision: pair.remove.revision, decision: "approve" });
    const lineageBefore = await history(lineageKeep.id);
    assert.deepEqual(lineageBefore.items[0].consolidatedFrom, { id: pair.remove.id, revision: pair.remove.revision });
    const lineageReview = await owner.previewEvidenceWithdrawal(lineageTarget);
    assert.deepEqual(await owner.applyEvidenceWithdrawal(approvalOf(lineageTarget, lineageReview)),
      { deletedIds: [], keptIds: [lineageKeep.id] });
    const lineageAfter = await history(lineageKeep.id);
    assert.deepEqual(lineageAfter.items, lineageBefore.items.map((item) => ({ ...item, evidenceRefs: [independent] })));
    assert.deepEqual((await read(lineageKeep.id)).evidenceRefs, [independent]);

    const crowdedScope = { userId: `${userId}-crowded` };
    const crowded = { ...crowdedScope, evidenceRef };
    const addCrowded = (count) => database.query(`
        INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, evidence_refs, created_at, updated_at)
        SELECT $1, $2, pg_catalog.gen_random_uuid(), 'Synthetic withdrawal overflow', '{}'::jsonb,
          ARRAY[$3::text], transaction_timestamp(), transaction_timestamp()
        FROM generate_series(1, $4::integer)
      `, [workspace, crowdedScope.userId, evidenceRef, count]);
    try {
      await addCrowded(100);
      const crowdedReview = await owner.previewEvidenceWithdrawal(crowded);
      assert.equal(crowdedReview.items.length, 100);
      await addCrowded(1);
      const tooLarge = { status: 409, code: "evidence_withdrawal_scope_too_large" };
      await assert.rejects(owner.previewEvidenceWithdrawal(crowded), tooLarge);
      await assert.rejects(owner.applyEvidenceWithdrawal(approvalOf(crowded, crowdedReview)), tooLarge);
      assert.equal((await owner.lookupEvidence({ ...crowded, limit: 100 })).items.length, 100);
    } finally {
      await database.query("DELETE FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2",
        [workspace, crowdedScope.userId]);
    }
    console.log("Evidence withdrawal verified: unchanged preview, stale approval refusal, rollback, replay, scope and retained history.");
    console.log("Evidence withdrawal verified: keyword and semantic recall, live profiles, surviving evidence and blocked reattachment.");
    for (const marker of [actor, principalId, "fixture-forged-principal", "operator:fixture-replay"]) {
      assert.ok(logs.every((entry) => !entry.includes(marker)), "Operational logs omit attribution and rejected assertions");
    }
    return { approval, receipt, readAttribution, firstAttribution };
  } finally {
    if (server.listening) await closeServer(server);
  }
}
