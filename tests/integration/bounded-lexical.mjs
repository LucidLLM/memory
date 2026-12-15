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

// These orders describe observed matches, separate from the holdout's answer keys.
async function checkHoldout({ cases }, digest, compare) {
  // Each row lists the default, English all-term and English any-term results.
  const orders = {
    "glove-location": [["kiln-question"], ["kiln-question"], ["kiln-question", "kiln-cabinet", "kiln-heat"]],
    "door-duty": [["choir-question"], ["choir-question"], ["choir-question", "choir-caretaker", "choir-score"]],
    "watering-time": [[], ["seed-tray"], ["seed-tray", "seed-lamp"]],
    "shuttle-material": [[], ["loom-shuttle"], ["loom-shuttle", "loom-pedal"]],
    "cleaning-tool": [[], [], ["lens-cloth", "stamp-ink", "lens-cover", "choir-score"]],
    "stamp-storage": [[], [], ["stamp-drawer", "stamp-ink"]],
    "noon-rings": [["bell-count"], ["bell-count"], ["bell-count"]],
    "race-colour": [["flag-colour"], ["flag-colour"], ["flag-colour"]],
    "kiln-voltage": [[], [], ["kiln-heat", "kiln-cabinet", "kiln-question"]],
    "choir-fee": [[], [], ["choir-score", "choir-caretaker", "choir-question"]],
    "lamp-brand": [[], [], ["seed-lamp", "seed-tray"]],
    "telescope-price": [[], [], ["lens-cover", "lens-cloth"]],
  };
  const ranked = { simple: [], english: [], any: [], fallback: [] };
  const negativeHits = { simple: 0, english: 0, any: 0, fallback: 0 };
  const switches = { ranked: 0, negatives: 0 };
  const blocked = [];
  for (const entry of cases) {
    const { label, gold } = entry;
    const { fallback, results } = await compare({ ...entry, scope: "holdout" });
    const [simple, english, any] = orders[label];
    assert.deepEqual(results, { simple, english, any, fallback: english.length ? english : any }, label);
    assert.equal(fallback, english.length === 0, label);
    if (!gold.length) {
      if (fallback) switches.negatives++;
      for (const [name, labels] of Object.entries(results)) negativeHits[name] += labels.length;
      continue;
    }
    if (fallback) switches.ranked++;
    if (!fallback && !results.english.includes(gold[0]) && results.any.includes(gold[0])) blocked.push(label);
    for (const [name, labels] of Object.entries(results)) ranked[name].push({ gold, labels });
  }
  const scores = Object.fromEntries(Object.entries(ranked).map(([name, rows]) => [name, metrics(rows)]));
  assert.deepEqual(scores, {
    simple: { recallAt5: 0.25, mrrAt5: 0.25, offTarget: 2 },
    english: { recallAt5: 0.5, mrrAt5: 0.5, offTarget: 2 },
    any: { recallAt5: 1, mrrAt5: 0.875, offTarget: 10 },
    fallback: { recallAt5: 0.75, mrrAt5: 0.75, offTarget: 6 },
  });
  assert.deepEqual(negativeHits, { simple: 0, english: 0, any: 10, fallback: 10 });
  assert.deepEqual(switches, { ranked: 2, negatives: 4 });
  assert.deepEqual(blocked, ["glove-location", "door-duty"]);
  console.log(`Bounded lexical holdout: ${JSON.stringify({ digest, scores, negativeHits, switches, blocked })}`);
}

export async function proveBoundedLexical(t) {
  const bytes = await readFile(new URL("../fixtures/retrieval/lexical-challenge-v1.json", import.meta.url));
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal(digest, "7a6f53b64f7595fa80eea500419961302e544270049a843768829399bd169ec2");
  const { records, cases, k } = JSON.parse(bytes);
  const holdoutBytes = await readFile(new URL("../fixtures/retrieval/lexical-holdout-v1.json", import.meta.url));
  const holdoutDigest = createHash("sha256").update(holdoutBytes).digest("hex");
  assert.equal(holdoutDigest, "d9e44467c3c8f8d578a4495049e3fd06d95b3d6d50f86f079c1018a301032bce");
  const holdout = JSON.parse(holdoutBytes);
  assert.equal(holdout.k, k);
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, apiKey, workspace, workspaceBKey } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const base = await fixture.startScoped();
  const scopes = {
    holdout: { key: apiKey, workspace, user: "holdout-owner" },
    owner: { key: apiKey, workspace, user: "challenge-owner" },
    other_user: { key: apiKey, workspace, user: "challenge-other" },
    other_workspace: { key: workspaceBKey, workspace: "fixture-workspace-b", user: "challenge-owner" },
  };
  const labels = new Map();
  const seed = [...records, ...holdout.records.map((record) => ({ ...record, scope: "holdout" }))];
  for (const [index, record] of seed.entries()) {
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
  assert.equal(labels.size, seed.length);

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

  function shouldFallback(result) {
    return result.status === "ok" && result.labels.length === 0;
  }
  async function compare(entry) {
    const all = await english(entry);
    const any = await english(entry, anySql);
    assert.equal(all.status, "ok", entry.label);
    assert.equal(any.status, "ok", entry.label);
    if (entry.scope === "holdout") {
      assert.equal(all.vectorized, holdout.records.length);
      assert.equal(any.vectorized, holdout.records.length);
    }
    // Reuse the two measured lists. Never fill a short all-term list with partial matches.
    const fallback = shouldFallback(all);
    const results = {
      simple: await simple(entry), english: all.labels, any: any.labels,
      fallback: fallback ? any.labels : all.labels,
    };
    return { fallback, results };
  }
  // Partial matches change some control results, never the fixture's relevance judgments.
  const anyOrders = new Map([
    ["exact-coffee-machine", ["coffee-machine", "empty-precision", "coffee-expenses", "travel-coffee"]],
    ["exact-non-english", ["french-preference", "cafe-location"]],
    ["empty-off-topic-overlap", ["empty-precision", "coffee-machine"]],
    ["no-overlap-paraphrase", ["pedal-repair", "work-hours"]],
  ]);
  const ranked = { simple: [], english: [], any: [], fallback: [] };
  const switches = { ranked: 0, controls: 0 };
  for (const entry of cases) {
    const { fallback, results } = await compare(entry);
    if (entry.cohort === "natural" || entry.cohort === "inflection") {
      if (fallback) switches.ranked++;
      for (const [name, labels] of Object.entries(results)) ranked[name].push({ gold: entry.gold, labels });
    } else {
      if (fallback) switches.controls++;
      const strict = entry.cohort === "paraphrase" ? [] : entry.expected_order ?? entry.gold;
      const partial = anyOrders.get(entry.label) ?? strict;
      assert.deepEqual(results, {
        simple: strict, english: strict, any: partial, fallback: strict.length ? strict : partial,
      }, entry.label);
    }
  }
  assert.deepEqual(switches, { ranked: 3, controls: 7 });
  const scores = {};
  const expectedRanks = {
    simple: [0, 0, 0, 0, 1, 0, 0, 0],
    english: [0, 0, 0, 1, 1, 1, 1, 1],
    any: [2, 4, 3, 1, 3, 2, 2, 1],
    fallback: [2, 4, 3, 1, 1, 1, 1, 1],
  };
  for (const [name, rows] of Object.entries(ranked)) {
    const ranks = expectedRanks[name];
    assert.deepEqual(rows.map(({ gold, labels }) => labels.indexOf(gold[0]) + 1), ranks, name);
    scores[name] = metrics(rows);
    assert.deepEqual(scores[name], {
      recallAt5: ranks.filter(Boolean).length / ranks.length,
      mrrAt5: ranks.reduce((sum, rank) => rank ? sum + 1 / rank : sum, 0) / ranks.length,
      offTarget: { simple: 0, english: 0, any: 19, fallback: 10 }[name],
    }, name);
  }
  await checkHoldout(holdout, holdoutDigest, compare);
  const scoped = await english({ query: "glacierledger bearings" }, anySql);
  assert.equal(scoped.status, "ok");
  assert.deepEqual(scoped.labels, ["pedal-repair"]);

  const live = records.filter((record) => !record.scope && !record.deleted).length;
  const pad = async (index) => status(await add(base, apiKey, scopes.owner.user,
    `challenge-padding-${index}`, "Synthetic padding"), 201, "Receipt");
  for (let i = live; i < 64; i++) await pad(i);
  const match = { query: "pedal bearings" };
  const stopWords = { query: "the and of" };
  for (const sql of [englishSql, anySql]) {
    assert.deepEqual(await english(match, sql), { status: "ok", vectorized: 64, labels: ["pedal-repair"] });
    const empty = await english(stopWords, sql);
    assert.deepEqual(empty, { status: "ok", vectorized: 64, labels: [] });
    assert.equal(shouldFallback(empty), true);
  }
  await pad(64);
  assert.deepEqual(await simple(match), ["pedal-repair"]);
  const filtered = cases.find(({ label }) => label === "inclusive-creation-cutoff");
  for (const sql of [englishSql, anySql]) {
    for (const entry of [match, stopWords]) {
      const full = await english(entry, sql);
      assert.deepEqual(full, { status: "capacity", vectorized: 0, labels: [] });
      assert.equal(shouldFallback(full), false);
    }
    assert.deepEqual(await english(filtered, sql), { status: "ok", vectorized: 1, labels: filtered.gold });
  }
  console.log(`Bounded lexical evaluation: ${JSON.stringify({ digest, k, rankedCases: 8, controls: cases.length - 8, switches, scores })}`);
}
