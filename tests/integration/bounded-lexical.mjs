import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { add, byId, createServiceFixture, historyOf, search, status } from "./service-fixture.mjs";

// One snapshot covers both the capacity decision and ranking. Never rank a truncated scope.
export function boundedEnglishSql({ skipEmpty = false, filteredRevisions = false, anyTerm = false } = {}) {
  // Serialize each normalized lexeme as a quoted operand. Never parse the raw input as tsquery syntax.
  const terms = anyTerm ? `
           CROSS JOIN (
             SELECT coalesce(string_agg(array_to_tsvector(ARRAY[term])::text, ' | '), '')::tsquery AS disjunction
             FROM unnest(tsvector_to_array(to_tsvector('english', $5))) AS terms(term)
           ) AS match_query` : "";
  const match = anyTerm ? "disjunction" : "plainto_tsquery('english', $5)";
  const guard = skipEmpty ? " AND numnode(plainto_tsquery('english', $5)) > 0" : "";
  const metadata = filteredRevisions ? `
      AND ($7::text IS NULL OR (
        jsonb_typeof(metadata -> $7::text) = 'string' AND (metadata ->> $7::text) COLLATE "C" = $8::text
      ))` : "";
  return `
  WITH probe AS MATERIALIZED (
    SELECT id, created_at, text${filteredRevisions ? ", coalesce(edit_revision, id) AS revision" : ""} FROM lucid_memory.memories
    WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL
      AND ($3::text IS NULL OR source_ref COLLATE "C" = $3)
      AND ($4::timestamptz IS NULL OR created_at >= $4)${metadata}
    LIMIT 65
  ), documents AS MATERIALIZED (
    SELECT id, created_at, ${filteredRevisions ? "revision, " : ""}to_tsvector('english', text) AS vector FROM probe
    WHERE (SELECT count(*) FROM probe) <= 64${guard}
  )
  SELECT (SELECT count(*)::int FROM probe) AS inspected,
         (SELECT count(*)::int FROM documents) AS vectorized,
         ARRAY(
           SELECT ${filteredRevisions ? "revision" : "id"} FROM documents${terms}
           WHERE vector @@ ${match}
           ORDER BY ts_rank_cd(vector, ${match}) DESC, created_at DESC, id DESC
           LIMIT $6
         ) AS ${filteredRevisions ? "revisions" : "ids"}`;
}

const englishSql = boundedEnglishSql();
const anySql = boundedEnglishSql({ anyTerm: true });

function metrics(results) {
  let recall = 0;
  let reciprocal = 0;
  let offTarget = 0;
  for (const { gold, labels } of results) {
    const hits = labels.filter((label) => gold.includes(label));
    recall += hits.length / gold.length;
    if (hits.length) reciprocal += 1 / (labels.indexOf(hits[0]) + 1);
    offTarget += labels.length - hits.length;
  }
  return { recallAt5: recall / results.length, mrrAt5: reciprocal / results.length, offTarget };
}

export async function proveBoundedLexical(t) {
  const bytes = await readFile(new URL("../fixtures/retrieval/lexical-challenge-v1.json", import.meta.url));
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal(digest, "7a6f53b64f7595fa80eea500419961302e544270049a843768829399bd169ec2");
  const { records, cases, k } = JSON.parse(bytes);
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, apiKey, workspace, workspaceBKey } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const base = await fixture.startScoped();
  const scopes = {
    owner: { key: apiKey, workspace, user: "challenge-owner" },
    other_user: { key: apiKey, workspace, user: "challenge-other" },
    other_workspace: { key: workspaceBKey, workspace: "fixture-workspace-b", user: "challenge-owner" },
  };
  const labels = new Map();
  for (const [index, record] of records.entries()) {
    const { key, user, workspace } = scopes[record.scope ?? "owner"];
    const { id } = status(await add(base, key, user, `challenge-${record.label}`, record.text,
      undefined, record.source_ref), 201, "Receipt");
    labels.set(id, record.label);
    if (record.replacement) {
      status(await byId(base, key, user, id, "PATCH", {
        if_revision: id, text: record.replacement, retain_previous: true,
      }), 200, "Memory");
      const prior = status(await historyOf(base, key, user, id), 200, "PreviousResult");
      assert.ok(prior.previous?.text === record.text, "Expected a retained predecessor");
    }
    if (record.deleted) status(await byId(base, key, user, id, "DELETE"), 204);
    // Pin the inclusive cutoff and the tie-breaker independently of the host clock.
    const created = record.old ? new Date("2026-01-01T00:00:00Z") : new Date(Date.UTC(2026, 0, 2, 0, 0, 0, index));
    const result = await database.query(`UPDATE lucid_memory.memories SET created_at = $4
      WHERE workspace_id = $1 AND user_id = $2 AND id = $3`, [workspace, user, id, created]);
    assert.equal(result.rowCount, 1);
  }
  assert.equal(labels.size, records.length);

  function identify(ids) {
    assert.ok(ids.length <= k && new Set(ids).size === ids.length && ids.every((id) => labels.has(id)));
    return ids.map((id) => labels.get(id));
  }
  async function simple({ scope = "owner", query, source_ref, created_from }) {
    const { key, user } = scopes[scope];
    const result = await search(base, key, user, query, k, source_ref, undefined, created_from);
    return identify(status(result, 200, "SearchResult").items.map(({ id }) => id));
  }
  async function english({ scope = "owner", query, source_ref, created_from }, sql = englishSql) {
    const { workspace, user } = scopes[scope];
    const { rows: [row] } = await database.query(sql, [workspace, user, source_ref, created_from, query, k]);
    const capacity = row.inspected > 64;
    assert.equal(row.vectorized, capacity ? 0 : row.inspected);
    return { status: capacity ? "capacity" : "ok", vectorized: row.vectorized, labels: identify(row.ids) };
  }

  async function admittedEnglish(entry, sql) {
    const result = await english(entry, sql);
    assert.equal(result.status, "ok", entry.label);
    return result.labels;
  }
  // Partial matches change some control results, never the fixture's relevance judgments.
  const anyOrders = new Map([
    ["exact-coffee-machine", ["coffee-machine", "empty-precision", "coffee-expenses", "travel-coffee"]],
    ["exact-non-english", ["french-preference", "cafe-location"]],
    ["empty-off-topic-overlap", ["empty-precision", "coffee-machine"]],
    ["no-overlap-paraphrase", ["pedal-repair", "work-hours"]],
  ]);
  const modes = { simple, english: admittedEnglish, any: (entry) => admittedEnglish(entry, anySql) };
  const anyRanks = [2, 4, 3, 1, 3, 2, 2, 1];
  const scores = {};
  for (const [name, evaluate] of Object.entries(modes)) {
    const ranked = [];
    for (const entry of cases) {
      const found = await evaluate(entry);
      if (entry.cohort === "natural" || entry.cohort === "inflection") {
        ranked.push({ gold: entry.gold, labels: found });
      } else {
        const allTerms = entry.cohort === "paraphrase" ? [] : entry.expected_order ?? entry.gold;
        const expected = name === "any" ? anyOrders.get(entry.label) ?? allTerms : allTerms;
        assert.deepEqual(found, expected, `${name} ${entry.label}`);
      }
    }
    assert.equal(ranked.length, 8);
    if (name === "any") {
      assert.deepEqual(ranked.map(({ gold, labels }) => labels.indexOf(gold[0]) + 1), anyRanks);
    }
    scores[name] = metrics(ranked);
  }
  assert.deepEqual(scores.simple, { recallAt5: 0.125, mrrAt5: 0.125, offTarget: 0 });
  assert.deepEqual(scores.english, { recallAt5: 0.625, mrrAt5: 0.625, offTarget: 0 });
  assert.equal(scores.any.recallAt5, 1);
  assert.equal(scores.any.mrrAt5, anyRanks.reduce((sum, rank) => sum + 1 / rank, 0) / anyRanks.length);
  assert.equal(scores.any.offTarget, 19);
  assert.deepEqual(await modes.any({ query: "glacierledger bearings" }), ["pedal-repair"]);

  const live = records.filter((record) => !record.scope && !record.deleted).length;
  const pad = async (index) => status(await add(base, apiKey, scopes.owner.user,
    `challenge-padding-${index}`, "Synthetic padding"), 201, "Receipt");
  for (let i = live; i < 64; i++) await pad(i);
  const match = { query: "pedal bearings" };
  const stopWords = { query: "the and of" };
  for (const sql of [englishSql, anySql]) {
    assert.deepEqual(await english(match, sql), { status: "ok", vectorized: 64, labels: ["pedal-repair"] });
    assert.deepEqual(await english(stopWords, sql), { status: "ok", vectorized: 64, labels: [] });
  }
  await pad(64);
  assert.deepEqual(await simple(match), ["pedal-repair"]);
  const filtered = cases.find(({ label }) => label === "inclusive-creation-cutoff");
  for (const sql of [englishSql, anySql]) {
    assert.deepEqual(await english(match, sql), { status: "capacity", vectorized: 0, labels: [] });
    assert.deepEqual(await english(stopWords, sql), { status: "capacity", vectorized: 0, labels: [] });
    assert.deepEqual(await english(filtered, sql), { status: "ok", vectorized: 1, labels: filtered.gold });
  }
  console.log(`Bounded lexical evaluation: ${JSON.stringify({ digest, k, rankedCases: 8, controls: cases.length - 8, scores })}`);
}
