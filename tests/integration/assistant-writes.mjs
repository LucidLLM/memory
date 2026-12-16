import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createCredentialRegistry, createMemoryApp } from "@lucidllm/memory-server";
import { add, byId, closeServer, createServiceFixture, error, listen, status } from "./service-fixture.mjs";

export async function proveAssistantWriteLimits(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, apiKey, workspace, cursorSecret, workspaceBKey } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const reader = randomBytes(32).toString("hex");
  const editor = randomBytes(32).toString("hex");
  const credential = (key, principal_id, role, workspace_id = workspace) => ({
    key_sha256: createHash("sha256").update(key).digest("hex"), principal_id, role, workspace_id,
  });
  const credentialRegistry = createCredentialRegistry([
    credential(reader, "assistant-reader", "read"),
    credential(apiKey, "dashboard-writer", "write"),
    credential(editor, "other-editor", "write"),
    credential(workspaceBKey, "peer-writer", "write", "peer-workspace"),
  ], cursorSecret);
  const server = createServer(createMemoryApp({ pool: database, credentialRegistry, cursorSecret }));
  const base = `http://127.0.0.1:${await listen(server)}`;
  try {
    const user = "fixture-owner";
    const metadata = { namespace: "preferences", key: "delivery" };
    const create = (key, subject, replay, text = "Synthetic initial preference") =>
      add(base, key, subject, replay, text, metadata);
    const submit = () => create(apiKey, user, "first");
    const [first, second] = await Promise.all([submit(), create(apiKey, user, "second")]);
    const receipt = status(first, 201, "Receipt");
    const { id } = receipt;
    const sibling = status(second, 201, "Receipt").id;
    assert.notEqual(id, sibling);
    error(await create(apiKey, user, "first", "Synthetic change"), 409, "idempotency_conflict");
    error(await create(reader, user, "first"), 403, "forbidden");

    const read = async (target) => status(await byId(base, reader, user, target), 200, "Memory");
    const initial = await read(id);
    assert.deepEqual(initial.metadata, metadata);
    assert.deepEqual((await read(sibling)).metadata, metadata);
    const correction = { if_revision: initial.revision, text: "Synthetic correction" };
    const patch = (key, body) => byId(base, key, user, id, "PATCH", body);
    error(await patch(reader, correction), 403, "forbidden");
    // Discard the success body. Only the next read can supply a fresh review guard.
    status(await patch(apiKey, correction), 200, "Memory");
    error(await patch(apiKey, correction), 409, "revision_conflict");
    const reviewed = await read(id);
    assert.notEqual(reviewed.revision, initial.revision);
    assert.ok(reviewed.text === correction.text);

    const newer = status(await patch(editor, {
      if_revision: reviewed.revision, text: "Synthetic intervening edit",
    }), 200, "Memory");
    assert.notEqual(newer.revision, reviewed.revision);
    const remove = (key, subject) => byId(base, key, subject, id, "DELETE");
    error(await remove(reader, user), 403, "forbidden");
    error(await remove(apiKey, "peer-user"), 404, "not_found");
    error(await remove(workspaceBKey, user), 404, "not_found");
    assert.equal((await read(id)).revision, newer.revision);
    status(await remove(apiKey, user), 204);
    status(await remove(apiKey, user), 204);
    assert.deepEqual(status(await submit(), 201, "Receipt"), receipt);
    error(await byId(base, reader, user, id), 404, "not_found");
    assert.equal((await read(sibling)).revision, sibling);

    const { rows } = await database.query(`
      SELECT operation, principal_id, effects FROM lucid_memory.withdrawal_audit_events
      WHERE workspace_id = $1 AND user_id = $2 ORDER BY sequence
    `, [workspace, user]);
    // Either create can commit first. All subsequent transitions have a fixed order.
    const created = (target) => ({ operation: "memory.created", principal_id: "dashboard-writer", effects: [[target, target]] });
    assert.deepEqual(new Set(rows.slice(0, 2)), new Set([created(id), created(sibling)]));
    assert.deepEqual(rows.slice(2), [
      { operation: "memory.patched", principal_id: "dashboard-writer", effects: [[id, initial.revision, reviewed.revision]] },
      { operation: "memory.patched", principal_id: "other-editor", effects: [[id, reviewed.revision, newer.revision]] },
      { operation: "memory.deleted", principal_id: "dashboard-writer", effects: [[id, newer.revision]] },
    ]);
  } finally {
    await closeServer(server);
  }
}
