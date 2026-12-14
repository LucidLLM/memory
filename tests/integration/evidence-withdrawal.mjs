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
  const readOnlyKey = "synthetic-withdrawal-audit-read-only";
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const credentialRegistry = createCredentialRegistry([
    { key_sha256: digest(apiKey), workspace_id: workspace, principal_id: principalId, role: "admin" },
    { key_sha256: digest(workspaceBKey), workspace_id: otherWorkspace, principal_id: "fixture-other-withdrawal", role: "admin" },
    { key_sha256: digest(readOnlyKey), workspace_id: workspace, principal_id: "fixture-withdrawal-reader", role: "read" },
  ], cursorSecret);
  const readAttribution = async (reference = evidenceRef) => (await database.query(`
    SELECT principal_id, actor FROM lucid_memory.evidence_withdrawals
    WHERE workspace_id = $1 AND user_id = $2 AND evidence_hash = $3
  `, [workspace, userId, digest(reference)])).rows;
  const readAudit = async () => (await database.query(`
    SELECT * FROM lucid_memory.withdrawal_audit_events WHERE workspace_id = $1 AND user_id = $2 ORDER BY sequence
  `, [workspace, userId])).rows;
  const receiptLink = async (reference) => (await database.query(`
    SELECT audit_sequence, review_hash FROM lucid_memory.evidence_withdrawals
    WHERE workspace_id = $1 AND user_id = $2 AND evidence_hash = $3
  `, [workspace, userId, digest(reference)])).rows[0];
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
    const [removed, replayedCreate] = await Promise.all([
      owner.add(withdrawnInput, addOptions), owner.add(withdrawnInput, addOptions),
    ]);
    assert.deepEqual(replayedCreate, removed, "Concurrent create returns the committed receipt.");
    await assert.rejects(owner.add({ ...withdrawnInput, text: "Synthetic conflicting create" }, addOptions),
      { status: 409, code: "idempotency_conflict" });
    const kept = await add("An established checklist", [independent]);
    const oldest = await read(kept.id);
    const shared = await edit(kept.id, {
      text: "The earlier checklist was confirmed twice.", evidenceRefs: [evidenceRef, independent],
      retainHistory: true,
    });
    const intermediate = await edit(kept.id, {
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
    const reader = createMemoryClient({ baseUrl, apiKey: readOnlyKey });
    await assert.rejects(reader.add(withdrawnInput, addOptions), { status: 403, code: "forbidden" });
    await assert.rejects(reader.update({ ...scope, id: kept.id, patch: { text: "Synthetic denied edit", ifRevision: current.revision } }),
      { status: 403, code: "forbidden" });
    await assert.rejects(reader.update({ ...scope, id: kept.id, patch: { text: "Synthetic denied unguarded edit" } }),
      { status: 403, code: "forbidden" });
    await assert.rejects(reader.applyEvidenceWithdrawal(approvalOf(target, firstPreview)), { status: 403, code: "forbidden" });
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
    const beforeDelete = await readAudit();
    const deleteLate = () => owner.delete({ ...scope, id: late.id });
    for (const [client, targetScope, denied] of [
      [reader, scope, { status: 403, code: "forbidden" }],
      [foreign, scope, { status: 404, code: "not_found" }],
      [owner, otherScope, { status: 404, code: "not_found" }],
    ]) {
      await assert.rejects(client.delete({ ...targetScope, id: late.id }), denied);
    }
    assert.deepEqual(await readAudit(), beforeDelete, "Denied deletions leave no audit event in the original scope.");
    assert.deepEqual(await Promise.all([deleteLate(), deleteLate()]), [undefined, undefined]);
    const priorIndexEvents = await readAudit();
    const created = ({ id }) => ["memory.created", [[id, id]]];
    const patched = (previous, updated) => ["memory.patched", [[updated.id, previous, updated.revision]]];
    assert.deepEqual(priorIndexEvents.map(({ operation, effects }) => [operation, effects]), [
      created(fallback), created(removed), created(kept),
      patched(oldest.revision, shared), patched(shared.revision, intermediate), patched(intermediate.revision, current),
      created(historyOnly), patched(historyOnly.id, historyOnlyBefore), patched(before.revision, changed), created(late),
      ["memory.deleted", [[late.id, late.id]]],
    ]);
    const createEvent = priorIndexEvents[1];
    assert.equal(createEvent.principal_id, principalId);
    assert.equal(createEvent.occurred_at.toISOString(), removed.createdAt);
    assert.equal(createEvent.approval_digest, null);
    const createCanaries = [withdrawnInput.text, "obsoleteFlag", evidenceRef, addOptions.idempotencyKey, apiKey];
    for (const canary of createCanaries) assert.ok(!JSON.stringify(createEvent).includes(canary));
    const deletion = priorIndexEvents.at(-1);
    const { rows: [lateTombstone] } = await database.query(`
      SELECT deleted_at FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2 AND id = $3
    `, [workspace, userId, late.id]);
    assert.equal(deletion.principal_id, principalId);
    assert.equal(deletion.approval_digest, null);
    assert.deepEqual(deletion.occurred_at, lateTombstone.deleted_at);
    for (const canary of [...createCanaries, "An additional matching record"]) {
      assert.ok(!JSON.stringify(deletion).includes(canary));
    }
    await assert.rejects(reader.indexMemory({ ...scope, id: changed.id, ifRevision: changed.revision }),
      { status: 403, code: "forbidden" });
    assert.deepEqual(await readAudit(), priorIndexEvents);
    for (const record of [changed, current]) {
      await owner.indexMemory({ ...scope, id: record.id, ifRevision: record.revision });
    }
    const prefixEvents = await readAudit();
    assert.deepEqual(prefixEvents.slice(0, priorIndexEvents.length), priorIndexEvents);
    assert.deepEqual(prefixEvents.slice(priorIndexEvents.length).map(({ operation, principal_id, effects }) => [operation, principal_id, effects]), [
      ["memory.indexed", principalId, [[changed.id, changed.revision]]],
      ["memory.indexed", principalId, [[current.id, current.revision]]],
    ]);
    const head = prefixEvents.length;
    const profileInput = { ...scope, keys: ["queue", "obsoleteFlag", "checklist"] };
    assert.deepEqual(ids(await keyword("crimson")), [removed.id]);
    assert.deepEqual(ids(await semantic("crimson")), [removed.id, kept.id]);
    const profileBefore = await owner.refreshProfile(profileInput);
    assert.deepEqual(profileBefore.attributes.map(({ key, value }) => [key, value]),
      [["queue", "crimson"], ["obsoleteFlag", true], ["checklist", true]]);

    // Suppress each kind of write without an SQL error. Every reviewed change
    // and its audit event and receipt must succeed together, even when the driver reports no error.
    await database.query(`
      CREATE FUNCTION lucid_memory.reject_fixture_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.user_id = 'fixture-evidence-withdrawal' THEN
          CASE TG_ARGV[0]
            WHEN 'receipt' THEN RETURN NULL;
            WHEN 'create' THEN RETURN NULL;
            WHEN 'patch' THEN RETURN NULL;
            WHEN 'audit' THEN RETURN NULL;
            WHEN 'delete' THEN IF NEW.deleted_at IS NOT NULL THEN RETURN NULL; END IF;
            WHEN 'keep' THEN IF NEW.deleted_at IS NULL THEN RETURN NULL; END IF;
          END CASE;
        END IF;
        RETURN NEW;
      END;
      $$;
    `);
    try {
      await database.query(`
        CREATE TRIGGER suppress_fixture_patch BEFORE UPDATE ON lucid_memory.memories FOR EACH ROW
          WHEN (NEW.text = 'Synthetic suppressed guarded edit') EXECUTE FUNCTION lucid_memory.reject_fixture_withdrawal('patch')
      `);
      try {
        await assert.rejects(edit(kept.id, { text: "Synthetic suppressed guarded edit", retainHistory: true }),
          { status: 404, code: "not_found" });
        assert.deepEqual(await read(kept.id), current);
        assert.deepEqual(await history(kept.id), historyBefore);
        assert.deepEqual(await readAudit(), prefixEvents, "An edit suppressed by PostgreSQL leaves no event.");
      } finally {
        await database.query("DROP TRIGGER suppress_fixture_patch ON lucid_memory.memories");
      }
      for (const [action, operation, table] of [
        ["create", "INSERT", "memories"],
        ["delete", "UPDATE", "memories"],
        ["keep", "UPDATE", "memories"],
        ["audit", "INSERT", "withdrawal_audit_events"],
        ["receipt", "INSERT", "evidence_withdrawals"],
      ]) {
        await database.query(`CREATE TRIGGER reject_fixture_withdrawal BEFORE ${operation} ON lucid_memory.${table}
          FOR EACH ROW EXECUTE FUNCTION lucid_memory.reject_fixture_withdrawal('${action}')`);
        try {
          if (action !== "create") {
            await assert.rejects(owner.applyEvidenceWithdrawal(approval), { status: 500, code: "internal_error" });
          }
          if (action === "delete") {
            await assert.rejects(owner.delete({ ...scope, id: kept.id }), { status: 404, code: "not_found" });
          }
          if (action === "audit") {
            await assert.rejects(owner.delete({ ...scope, id: kept.id }), { status: 500, code: "internal_error" });
            await assert.rejects(edit(kept.id, {
              text: "Synthetic guarded edit rollback", retainHistory: true, changeReason: "Synthetic rollback reason",
            }), { status: 500, code: "internal_error" });
            assert.deepEqual(await read(kept.id), current);
            assert.deepEqual(await history(kept.id), historyBefore);
            assert.deepEqual(ids(await semantic("crimson")), [removed.id, kept.id],
              "A failed guarded edit audit write restores the current embedding.");
            assert.deepEqual(await readAudit(), prefixEvents);
            await assert.rejects(owner.update({ ...scope, id: kept.id, patch: { text: "Synthetic unguarded edit rollback" } }),
              { status: 500, code: "internal_error" });
            assert.deepEqual(await read(kept.id), current);
            assert.deepEqual(await history(kept.id), historyBefore);
            assert.deepEqual(ids(await semantic("crimson")), [removed.id, kept.id],
              "A failed unguarded edit audit write restores the current embedding.");
            assert.deepEqual(await readAudit(), prefixEvents);
          }
          if (action === "audit" || action === "create") {
            const failureKey = "fixture-create-audit-rollback";
            await assert.rejects(owner.add({ ...scope, text: "Synthetic create rollback" }, { idempotencyKey: failureKey }),
              { status: 500, code: "internal_error" });
            const { rows: [rollback] } = await database.query(`
              SELECT
                NOT EXISTS (SELECT 1 FROM lucid_memory.add_receipts WHERE workspace_id = $1 AND user_id = $2
                  AND idempotency_key = $3) AS no_receipt,
                NOT EXISTS (SELECT 1 FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2
                  AND text = 'Synthetic create rollback') AS no_memory
            `, [workspace, userId, failureKey]);
            assert.deepEqual(rollback, { no_receipt: true, no_memory: true });
          }
        } finally {
          await database.query(`DROP TRIGGER reject_fixture_withdrawal ON lucid_memory.${table}`);
        }
        assert.deepEqual(await readAttribution(), []);
        assert.deepEqual(await readAudit(), prefixEvents, "Rolled-back mutations preserve existing events.");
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

    const [firstEvent, ...extraEvents] = (await readAudit()).slice(head);
    assert.deepEqual(extraEvents, [], "Concurrent approval and authorized replay append one event.");
    const expectedEffects = [
      [removed.id, changed.revision, null, 0, 0],
      [kept.id, current.revision, survivor.revision, 1, 1],
      [historyOnly.id, historyOnlyBefore.revision, otherSurvivor.revision, 1, 0],
    ].sort(([left], [right]) => left.localeCompare(right));
    const approvalDigest = digest(JSON.stringify([approval.reviewToken, approval.items.map(({ id, revision }) => [id, revision])]));
    assert.deepEqual(firstEvent, {
      workspace_id: workspace, user_id: userId, sequence: String(head + 1), format_version: 1, operation: "evidence.withdrawn",
      occurred_at: firstEvent.occurred_at, principal_id: principalId, approval_digest: approvalDigest, effects: expectedEffects,
      previous_hash: prefixEvents.at(-1).event_hash, event_hash: firstEvent.event_hash,
    });
    assert.deepEqual(await receiptLink(evidenceRef), { audit_sequence: String(head + 1), review_hash: approvalDigest });
    const canaries = [withdrawnInput.text, "obsoleteFlag", "Replace the intermediate draft.", evidenceRef, actor, approval.reviewToken, apiKey];
    const serializedEvent = JSON.stringify(firstEvent);
    for (const canary of canaries) assert.ok(!serializedEvent.includes(canary), "Audit events omit raw fixture content and assertions.");
    const { rows: [scopeIsolation] } = await database.query(`
      SELECT count(*)::integer AS events FROM lucid_memory.withdrawal_audit_events
      WHERE (workspace_id = $1 AND user_id = $2) OR (workspace_id = $3 AND user_id = $4)
    `, [workspace, otherScope.userId, otherWorkspace, userId]);
    assert.equal(scopeIsolation.events, 2, "Each neighboring scope keeps its own single create event.");

    assert.deepEqual(await owner.add(withdrawnInput, addOptions), removed, "The original create receipt can replay without restoring the fact.");
    await assert.rejects(owner.add(withdrawnInput), revoked);
    await assert.rejects(edit(kept.id, { evidenceRefs: [evidenceRef, independent] }), revoked);
    assert.deepEqual(await read(kept.id), survivor);
    assert.deepEqual((await readAudit()).slice(head), [firstEvent], "Revoked evidence cannot add an edit event.");
    const unused = { ...scope, evidenceRef: "Fixture.WithdrawnUnused" };
    const anotherUnused = { ...scope, evidenceRef: "Fixture.AnotherWithdrawnUnused" };
    const emptyApprovals = await Promise.all([unused, anotherUnused].map(async (target) =>
      approvalOf(target, await owner.previewEvidenceWithdrawal(target))));
    const emptyReceipts = await Promise.all(emptyApprovals.map((approval) => owner.applyEvidenceWithdrawal(approval)));
    assert.deepEqual(emptyReceipts, [{ deletedIds: [], keptIds: [] }, { deletedIds: [], keptIds: [] }]);
    assert.deepEqual(await readAttribution(unused.evidenceRef), [{ principal_id: principalId, actor: null }]);
    await assert.rejects(add("An unused withdrawn reference", [unused.evidenceRef]), revoked);
    const emptyLinks = await Promise.all([unused, anotherUnused].map(({ evidenceRef }) => receiptLink(evidenceRef)));
    assert.deepEqual(emptyLinks.map(({ audit_sequence }) => Number(audit_sequence)).sort((a, b) => a - b), [head + 2, head + 3]);
    assert.notEqual(emptyLinks[0].review_hash, emptyLinks[1].review_hash);
    await assert.rejects(database.query(`
      UPDATE lucid_memory.evidence_withdrawals SET review_hash = $4
      WHERE workspace_id = $1 AND user_id = $2 AND evidence_hash = $3
    `, [workspace, userId, digest(unused.evidenceRef), emptyLinks[1].review_hash]), {
      code: "23503", constraint: "evidence_withdrawal_audit_event",
    });
    await assert.rejects(database.query(`
      INSERT INTO lucid_memory.evidence_withdrawals
        (workspace_id, user_id, evidence_hash, review_hash, deleted_ids, kept_ids, audit_sequence)
      VALUES ($1, $2, $3, $4, '{}'::uuid[], '{}'::uuid[], $5)
    `, [workspace, userId, digest("Fixture.SyntheticDuplicateLink"), emptyLinks[0].review_hash, emptyLinks[0].audit_sequence]), {
      code: "23505", constraint: "evidence_withdrawal_one_receipt_per_event",
    });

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
    // A double-digit head distinguishes numeric ordering from text ordering.
    const previousCount = (await readAudit()).length;
    const additionalWithdrawals = 7;
    for (let offset = 1; offset <= additionalWithdrawals; offset += 1) {
      const target = { ...scope, evidenceRef: `Fixture.UnusedAudit${offset}` };
      await owner.applyEvidenceWithdrawal(approvalOf(target, await owner.previewEvidenceWithdrawal(target)));
      assert.equal((await receiptLink(target.evidenceRef)).audit_sequence, String(previousCount + offset));
    }
    const events = await readAudit();
    assert.deepEqual(events.map(({ sequence }) => sequence),
      Array.from({ length: previousCount + additionalWithdrawals }, (_, index) => String(index + 1)));
    assert.deepEqual(events.slice(head + 1, head + 3).map(({ effects }) => effects), [[], []]);
    let previousHash = "0".repeat(64);
    for (const { sequence, format_version, operation, occurred_at, principal_id, approval_digest, effects, previous_hash, event_hash } of events) {
      assert.equal(previous_hash, previousHash);
      assert.equal(event_hash, digest(JSON.stringify([
        "lucid-memory-audit", format_version, operation, workspace, userId, sequence, previousHash,
        occurred_at.toISOString(), principal_id, approval_digest, effects,
      ])));
      previousHash = event_hash;
    }
    const assertAuditReplay = async () => assert.deepEqual(await readAudit(), events,
      "A replay after restart or rotation must preserve the exact original audit events.");
    console.log("Withdrawal audit verified: scoped approval linkage, valid chain hashes, rollback and concurrent exactly-once append.");
    return { approval, receipt, readAttribution, firstAttribution, assertAuditReplay, withdrawnInput, addOptions, removed };
  } finally {
    if (server.listening) await closeServer(server);
  }
}
