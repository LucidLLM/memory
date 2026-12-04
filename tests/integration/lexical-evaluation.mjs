import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { availableParallelism, cpus, totalmem } from "node:os";

const endpoint = "/v1/memories";
const warmupRounds = 1;
const measuredRounds = 5;
const asNumber = (number) => Number(number.toFixed(6));

function average(values) {
  return asNumber(values.reduce((total, value) => total + value, 0) / values.length);
}

function percentile(samples, fraction) {
  return asNumber(samples[Math.ceil(samples.length * fraction) - 1]);
}

export async function exerciseLexicalEvaluation({ call, ownerCall, setCreated, corpusSize, key, otherWorkspaceKey, postgres }) {
  const bytes = await readFile(new URL("../fixtures/retrieval/lexical-v1.json", import.meta.url));
  const fixture = JSON.parse(bytes);
  assert.equal(fixture.format, "lucid-memory-lexical");
  assert.equal(fixture.version, 1);
  assert.equal(fixture.k, 3);
  const scopes = {
    owner: { key, user: "fixture-e08-owner" },
    other_user: { key, user: "fixture-e08-other-user" },
    other_workspace: { key: otherWorkspaceKey, user: "fixture-e08-owner" },
  };
  const records = new Map(fixture.records.map((record) => [record.label, record]));
  const eligible = (label) => records.get(label)?.scope === "owner" && !records.get(label).delete_query;
  assert.equal(records.size, fixture.records.length, "Fixture labels are unique");
  assert.equal(new Set(fixture.cases.map((entry) => entry.label)).size, fixture.cases.length);
  for (const entry of fixture.cases) {
    assert.ok(["lexical", "empty", "semantic_only"].includes(entry.cohort));
    assert.equal(entry.gold.length > 0, entry.cohort !== "empty");
    assert.ok(entry.gold.every(eligible) && entry.expected_order.every(eligible), entry.label);
    assert.ok(entry.expected_order.length <= fixture.k, entry.label);
    assert.equal(new Set(entry.gold).size, entry.gold.length, entry.label);
    assert.equal(new Set(entry.expected_order).size, entry.expected_order.length, entry.label);
  }

  const ids = new Map();
  async function find({ query, source_ref }, scope = "owner") {
    const { key, user } = scopes[scope];
    const request = scope === "owner" ? ownerCall : call;
    const reply = await request(endpoint + "/search", {
      method: "POST", key, body: { user_id: user, query, limit: fixture.k, source_ref },
    }, 200, "SearchResult");
    assert.deepEqual(Object.keys(reply), ["items"], "Unexpected search envelope");
    return reply.items;
  }
  const add = (record) => {
    const { key, user } = scopes[record.scope];
    return call(endpoint, { method: "POST", key, replay: `lexical-v1-${record.label}`,
      body: { user_id: user, text: record.text, source_ref: record.source_ref } }, 201, "Receipt");
  };
  function fixtureIds(items, scope) {
    return items.map((item) => {
      const label = ids.get(item.id);
      assert.ok(label && records.get(label).scope === scope, "Unexpected record in evaluation scope");
      assert.equal(item.user_id, scopes[scope].user);
      return label;
    });
  }
  for (const [index, record] of fixture.records.entries()) {
    assert.ok(Object.hasOwn(scopes, record.scope), "Unknown fixture scope");
    const { id } = await add(record);
    assert.ok(!ids.has(id), "Fixture adds must have distinct identities");
    ids.set(id, record.label);
    if (record.scope === "owner") {
      // Pin only fixture timestamps, so equal ranks are reproducible even during fast or slow seeding.
      await setCreated(id, scopes.owner.user, new Date(Date.UTC(2026, 0, 2, 0, 0, index)));
    }
    const path = `${endpoint}/${id}?${new URLSearchParams({ user_id: scopes[record.scope].user })}`;
    if (record.update) {
      assert.deepEqual(fixtureIds(await find({ query: record.update.before_query }), "owner"), [record.label]);
      const current = await call(path, { key }, 200, "Memory");
      await call(path, { method: "PATCH", key, body: {
        text: record.update.text, if_revision: current.revision, retain_previous: true,
      } }, 200, "Memory");
      assert.equal((await find({ query: record.update.before_query })).length, 0, "Retired text remained searchable");
      assert.deepEqual(fixtureIds(await find({ query: record.update.after_query }), "owner"), [record.label]);
      const previous = await call(`${endpoint}/${id}/previous?${new URLSearchParams({ user_id: scopes.owner.user })}`,
        { key }, 200, "PreviousResult");
      assert.ok(previous.previous?.text === record.text, "Expected retained predecessor before evaluation");
    }
    if (record.delete_query) {
      assert.deepEqual(fixtureIds(await find({ query: record.delete_query }), "owner"), [record.label]);
      await call(path, { method: "DELETE", key }, 204);
      assert.equal((await find({ query: record.delete_query })).length, 0, "Deleted text remained searchable");
      assert.ok((await add(record)).id === id, "Original idempotency receipt changed");
      assert.equal((await find({ query: record.delete_query })).length, 0, "Receipt replay restored a deleted memory");
    }
  }
  for (const entry of fixture.cases.filter((item) => item.control)) {
    const { scope, expected_order } = entry.control;
    assert.deepEqual(fixtureIds(await find(entry, scope), scope), expected_order, entry.label);
  }

  const corpus = await corpusSize();
  assert.ok(Number.isInteger(corpus.rows) && corpus.rows >= fixture.records.length);
  assert.ok(Number.isInteger(corpus.live_rows) && corpus.live_rows <= corpus.rows);

  const samples = [];
  const firstOrder = new Map();
  for (let round = 0; round < warmupRounds + measuredRounds; round += 1) {
    for (const entry of fixture.cases) {
      const start = performance.now();
      const items = await find(entry);
      const millis = performance.now() - start;
      const labels = fixtureIds(items, "owner");
      assert.deepEqual(labels, entry.expected_order, entry.label);
      if (round === 0) firstOrder.set(entry.label, labels);
      if (round >= warmupRounds) samples.push(millis);
    }
  }
  assert.equal(samples.length, fixture.cases.length * measuredRounds);
  assert.ok(samples.every((value) => Number.isFinite(value) && value >= 0));
  samples.sort((left, right) => left - right);
  const lexical = fixture.cases.filter((entry) => entry.cohort === "lexical");
  const empty = fixture.cases.filter((entry) => entry.cohort === "empty");
  const semantic = fixture.cases.filter((entry) => entry.cohort === "semantic_only");
  assert.ok(lexical.length > 0 && empty.length > 0 && semantic.length > 0);
  const recall = (entry) => firstOrder.get(entry.label).filter((label) => entry.gold.includes(label)).length / entry.gold.length;
  const reciprocalRank = (entry) => {
    const position = firstOrder.get(entry.label).findIndex((label) => entry.gold.includes(label));
    return position === -1 ? 0 : 1 / (position + 1);
  };
  console.log(`E08 evaluation: ${JSON.stringify({
    format: fixture.format,
    version: fixture.version,
    fixture_sha256: createHash("sha256").update(bytes).digest("hex"),
    backend: "postgresql-simple",
    k: fixture.k,
    seeded_rows: fixture.records.length,
    owner_live_rows: fixture.records.filter((record) => eligible(record.label)).length,
    cases: fixture.cases.length,
    database: corpus,
    lexical: { cases: lexical.length, recall_at_3: average(lexical.map(recall)), mrr_at_3: average(lexical.map(reciprocalRank)) },
    empty: { cases: empty.length, matched_expectation: empty.filter((entry) => !firstOrder.get(entry.label).length).length },
    semantic_only: { cases: semantic.length, hits: semantic.filter((entry) => recall(entry) > 0).length },
    latency: { method: "warm-sequential-loopback-http", warmup_rounds: warmupRounds, measured_rounds: measuredRounds,
      samples: samples.length, p50_ms: percentile(samples, 0.5), p95_ms: percentile(samples, 0.95) },
    environment: { postgres, node: process.versions.node, platform: process.platform, arch: process.arch,
      available_cpus: availableParallelism(), cpu_model: cpus()[0]?.model ?? "unavailable", memory_mib: Math.round(totalmem() / 2 ** 20) },
  })}`);
  console.log("E08 verified: versioned lexical fixture matched ordered labels, scope controls and committed freshness.");
  return [
    ...fixture.records.flatMap(({ text, update, source_ref }) => [text, update?.text, source_ref]),
    ...fixture.cases.flatMap(({ query, source_ref }) => [query, source_ref]),
  ].filter(Boolean);
}
