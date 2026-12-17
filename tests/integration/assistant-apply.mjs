import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createCredentialRegistry, createMemoryApp, migrate } from "@lucidllm/memory-server";
import { byId, closeServer, createServiceFixture, error, listen, request, status, until } from "./service-fixture.mjs";

export async function proveAssistantApply(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, workspace, cursorSecret, apiKey, workspaceBKey } = await fixture.initialize();
  await migrate(database);
  const { schemas } = JSON.parse(await readFile("tests/fixtures/contracts/assistant.json", "utf8"));
  const input = (name) => schemas.find((vector) => vector.name === name).input;
  const { user_id, namespace } = input("resolve");
  const writer = randomUUID();
  const replacement = randomUUID();
  const digest = (key) => createHash("sha256").update(key).digest("hex");
  const entry = (key, fields) => ({
    key_sha256: digest(key), principal_id: "review-host", workspace_id: workspace,
    role: "assistant_writer", user_id, namespace, ...fields,
  });
  const registry = createCredentialRegistry([entry(writer)], cursorSecret);
  const logs = [];
  const server = createServer(createMemoryApp({
    pool: database, cursorSecret, credentialRegistry: registry, log: (event) => logs.push(event),
  }));
  const base = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => closeServer(server));
  const ordinary = await fixture.startScoped();
  const apply = (body, replay = randomUUID(), key = writer) =>
    request(base, "/v1/assistant/apply", { method: "POST", key, replay, body });
  const receipt = (response) => status(response, 200, "AssistantApplyReceipt");
  const expiry = async (seconds) => (await database.query(
    "SELECT clock_timestamp() + $1 * interval '1 second' AS expiry", [seconds],
  )).rows[0].expiry.toISOString();
  const createKey = randomUUID();
  const create = { ...input("create"), expires_at: await expiry(240) };
  error(await apply({ ...create, expires_at: await expiry(-1) }), 409, "review_expired");

  // Revoke the bearer after the write starts but before the event can be appended.
  const blocker = await database.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [workspace, user_id]);
    const pending = apply(create, createKey);
    try {
      await until(async () => (await blocker.query(`
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 2 AND NOT granted
      `)).rowCount > 0, "HTTP assistant write waiting for audit chain");
      registry.replace([]);
    } finally {
      await blocker.query("ROLLBACK");
      error(await pending, 401, "unauthenticated");
    }
  } finally {
    blocker.release(true);
  }
  registry.replace([entry(writer)]);
  const resolve = async () => status(await request(base, "/v1/assistant/resolve", {
    method: "POST", key: writer, body: input("resolve"),
  }), 200, "AssistantResolveResult");
  assert.deepEqual(await resolve(), { state: "absent" });
  const attempts = await Promise.all([apply(create, createKey), apply(create, createKey)]);
  assert.notEqual(attempts[0].requestId, attempts[1].requestId);
  const created = receipt(attempts[0]);
  const { id } = created;
  assert.deepEqual(created, { outcome: "created", id, revision: id, sequence: "1" });
  assert.deepEqual(receipt(attempts[1]), created);
  assert.deepEqual(await resolve(), { state: "live", id, revision: id });
  error(await apply(create), 409, "key_taken");
  error(await apply({ ...create, actor: "other" }, createKey), 409, "idempotency_conflict");
  registry.replace([entry(writer, { principal_id: "other" })]);
  error(await apply(create, createKey), 403, "forbidden");
  registry.replace([entry(writer)]);
  const correct = { ...input("correct"), expires_at: create.expires_at, expected: { id, revision: id } };
  error(await apply(correct), 409, "unchanged");
  const correction = { ...correct, text: "Synthetic expanded tables" };
  const correctionKey = randomUUID();
  const corrected = receipt(await apply(correction, correctionKey));
  assert.notEqual(corrected.revision, id);
  assert.deepEqual(corrected, { outcome: "corrected", id, revision: corrected.revision, sequence: "2" });
  error(await apply(correction), 409, "revision_conflict");
  registry.replace([entry(writer, { workspace_id: "other" })]);
  error(await apply(correction), 404, "not_found");
  registry.replace([entry(writer)]);

  const inspectConflict = async (revision, proposal) => {
    const blocked = await apply({ ...proposal, expected: { id, revision } });
    assert.equal(error(blocked, 409, "source_review_required"),
      "Use a separately authorized read to review source_ref and evidence_refs on this revision before editing.");
    const live = status(await byId(ordinary, apiKey, user_id, id), 200, "Memory");
    assert.equal(live.id, id);
    assert.equal(live.revision, revision);
    return live;
  };
  const evidence = ["synthetic-support", "synthetic-second"];
  const attached = status(await byId(ordinary, apiKey, user_id, id, "PATCH", {
    if_revision: corrected.revision, evidence_refs: evidence,
  }), 200, "Memory");
  error(await byId(base, writer, user_id, id), 403, "forbidden");
  error(await byId(ordinary, workspaceBKey, user_id, id), 404, "not_found");
  error(await byId(ordinary, apiKey, "other", id), 404, "not_found");
  // Even identical text requires source review before the unchanged check.
  const inspected = await inspectConflict(attached.revision, correction);
  assert.deepEqual(inspected, attached);
  assert.equal(inspected.source_ref, undefined);
  assert.deepEqual(inspected.evidence_refs, evidence);
  const edited = status(await byId(ordinary, apiKey, user_id, id, "PATCH", {
    if_revision: inspected.revision, text: "Synthetic reviewed tables", evidence_refs: inspected.evidence_refs,
  }), 200, "Memory");
  assert.notEqual(edited.revision, inspected.revision);
  assert.deepEqual(edited.evidence_refs, evidence);

  // Model a legacy binding with a source reference alone.
  await database.query(`
    UPDATE lucid_memory.memories SET source_ref = 'synthetic-source', evidence_refs = NULL
    WHERE workspace_id = $1 AND user_id = $2 AND id = $3
  `, [workspace, user_id, id]);
  const { revision } = edited;
  const sourced = await inspectConflict(revision, correct);
  assert.equal(sourced.source_ref, "synthetic-source");
  assert.equal(sourced.evidence_refs, undefined);
  const expected = { id, revision };
  const hold = async (held) => status(await request(ordinary, "/v1/memories/history/hold", {
    method: "POST", key: apiKey, replay: randomUUID(), body: { user_id, held },
  }), 200, "HistoryHoldReceipt");
  await hold(true);
  const deletion = { ...input("delete"), expires_at: create.expires_at, expected };
  error(await apply(deletion), 409, "history_hold");
  await hold(false);
  const deleteKey = randomUUID();
  const review = { ...deletion, expires_at: await expiry(2) };
  const deleted = receipt(await apply(review, deleteKey));
  assert.deepEqual(deleted, { outcome: "deleted", id, revision, sequence: "7" });
  assert.deepEqual(await resolve(), { state: "retired" });
  error(await apply(deletion), 404, "not_found");
  registry.replace([entry(replacement)]);
  await until(async () => (await expiry(0)) > review.expires_at, "committed HTTP review expiry");
  error(await apply(review, deleteKey), 401, "unauthenticated");
  assert.deepEqual(receipt(await apply(review, deleteKey, replacement)), deleted);
  assert.deepEqual(receipt(await apply(create, createKey, replacement)), created);
  assert.deepEqual(receipt(await apply(correction, correctionKey, replacement)), corrected);
  const { rows } = await database.query(`
    SELECT e.principal_id, e.operation, r.outcome FROM lucid_memory.withdrawal_audit_events e
    JOIN lucid_memory.assistant_receipts r USING (workspace_id, user_id, sequence) ORDER BY e.sequence
  `);
  assert.deepEqual(rows, [
    { principal_id: "review-host", operation: "memory.created", outcome: "created" },
    { principal_id: "review-host", operation: "memory.patched", outcome: "corrected" },
    { principal_id: "review-host", operation: "memory.deleted", outcome: "deleted" },
  ]);
  const recorded = JSON.stringify(logs);
  for (const value of [writer, replacement, create.key, create.actor, create.text, correction.text, createKey, deleteKey,
    ...evidence, sourced.source_ref]) {
    assert.ok(!recorded.includes(value), "assistant request logs must omit private fields");
  }
}
