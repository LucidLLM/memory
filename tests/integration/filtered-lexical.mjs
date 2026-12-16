import assert from "node:assert/strict";
import { boundedEnglishSql } from "./bounded-lexical.mjs";
import { add, byId, createServiceFixture, endpoint, status } from "./service-fixture.mjs";

export async function proveFilteredLexical(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, service, workspace, apiKey, workspaceBKey, adminEnv } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const base = await fixture.startScoped();
  await fixture.start({ ...adminEnv, MEMORY_LEXICAL_RECALL_RECEIPTS: "true" });

  const user = "filtered-owner";
  const other = "filtered-other";
  const source = "Selected";
  const cutoff = "2026-01-02T00:00:00.000Z";
  const filter = { key: "Batch.Code", value: "true" };
  const query = "signal";
  const limit = 5;
  const vocabulary = Array.from({ length: 3277 }, (_, n) => `token${String(n).padStart(4, "0")} `).join("");
  const document = (weight) => ("signal ".repeat(weight) + vocabulary).slice(0, 32_768);
  async function seed(label, { key = apiKey, owner = user, ref = source, value = filter.value,
    text = "signal signal signal signal", offset = 0 } = {}) {
    const { id } = status(await add(base, key, owner, label, text, { [filter.key]: value }, ref), 201, "Receipt");
    // Pin the cutoff and equal-rank order independently of the host clock.
    const created = new Date(Date.parse(cutoff) + offset);
    const result = await database.query(`UPDATE lucid_memory.memories SET created_at = $4
      WHERE workspace_id = $1 AND user_id = $2 AND id = $3`,
    [key === apiKey ? workspace : "fixture-workspace-b", owner, id, created]);
    assert.equal(result.rowCount, 1);
    return id;
  }

  await seed("wrong-source", { ref: source.toLowerCase() });
  await seed("wrong-type", { value: true });
  await seed("wrong-value", { value: "TRUE" });
  await seed("too-old", { offset: -1 });
  await seed("other-workspace", { key: workspaceBKey });
  const neighbor = await seed("other-user", { owner: other });
  const deleted = await seed("deleted", { owner: other });
  status(await byId(base, apiKey, other, deleted, "DELETE"), 204);

  const original = await seed("original", { text: "predecessor" });
  const edited = status(await byId(base, apiKey, user, original, "PATCH", {
    if_revision: original, text: document(3), retain_previous: true,
  }), 200, "Memory");
  assert.notEqual(edited.revision, original);
  const ids = [];
  for (let i = 1; i < 64; i++) {
    ids.push(await seed(`eligible-${i}`, { text: document(i === 1 ? 2 : 1), offset: Math.min(i, 62) }));
  }
  // Three occurrences outrank two, then one. Break ties by newest creation and descending ID.
  const expected = [edited.revision, ids[0], ...ids.slice(-2).sort().reverse(), ids.at(-3)];
  const sql = boundedEnglishSql({ skipEmpty: true, filteredRevisions: true });
  async function english(params, inspected, vectorized, revisions) {
    const { rows } = await database.query(sql, params);
    assert.deepEqual(rows, [{ inspected, vectorized, revisions }]);
  }
  const params = (term) => [workspace, user, source, cutoff, term, limit, filter.key, filter.value];
  async function auditedDefault() {
    const response = await fetch(service + endpoint + "/search", {
      method: "POST", signal: AbortSignal.timeout(7_000),
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      body: JSON.stringify({ user_id: user, query, limit, source_ref: source, created_from: cutoff,
        metadata_equals: filter }),
    });
    const result = status({ status: response.status, body: await response.json() }, 200, "SearchResult");
    assert.deepEqual(result.items.map(({ revision }) => revision), expected);
    const { rows } = await database.query(`SELECT revision_ids FROM lucid_memory.lexical_recall_receipts
      WHERE request_id = $1 AND workspace_id = $2 AND user_id = $3 AND principal_id = 'legacy'`,
    [response.headers.get("x-request-id"), workspace, user]);
    assert.deepEqual(rows, [{ revision_ids: expected }]);
  }

  await english([workspace, other, null, null, query, limit, null, null], 1, 1, [neighbor]);
  await english(params(query), 64, 64, expected);
  await english(params("the and of"), 64, 0, []);
  await auditedDefault();
  await seed("nonmatch", { text: "unrelated" });
  await english(params(query), 65, 0, []);
  await english(params("the and of"), 65, 0, []);
  await auditedDefault();
}
