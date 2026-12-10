import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createMemoryClient } from "@lucidllm/memory";
import { createHostMemoryClient } from "@lucidllm/memory/browser";
import { createMemoryApp } from "@lucidllm/memory-server";
import { createDemoApp } from "../../demo/server/dist/index.js";
import { ollamaEmbedding } from "../../services/memory/dist/embedding.js";
import { exerciseInstalledSemantic, verifyInstalledSemanticSearch } from "./installed-sdks.mjs";
import { closeServer, endpoint, error, listen, request } from "./service-fixture.mjs";

const evaluation = JSON.parse(await readFile("tests/fixtures/retrieval/semantic-v1.json", "utf8"));
const ids = ({ items }) => items.map(({ id }) => id);
const postgresIdentity = "SELECT embedding_identity FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2 AND id=$3";
const coveragePath = endpoint + "/semantic-index/coverage";
const coverage = (scannedCount, indexedCount, truncated = false) => ({ scannedCount, indexedCount, truncated });
const filteredCoverage = (scannedCount, matchingCount, indexedCount, truncated = false) => ({
  ...coverage(scannedCount, indexedCount, truncated), matchingCount,
});
const unavailable = { status: 503, code: "semantic_unavailable", retryable: false };
const missing = { status: 404, code: "not_found" };
const stale = { status: 409, code: "revision_conflict" };
const anyRevision = "f5d16d2b-b99e-4871-ba0f-74885843ddcf";

function deferred() {
  let complete;
  const promise = new Promise((resolve) => { complete = resolve; });
  return { promise, complete };
}

async function exerciseDemoHost(client) {
  const bff = createServer();
  try {
    const origin = `http://127.0.0.1:${await listen(bff)}`;
    bff.on("request", createDemoApp({ origin, client }));
    const sessionResponse = await fetch(origin + "/api/demo/session", {
      method: "POST", signal: AbortSignal.timeout(5_000),
      headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ alias: "Riley" }),
    });
    assert.equal(sessionResponse.status, 200);
    const cookie = sessionResponse.headers.get("set-cookie").split(";")[0];
    const { session } = await sessionResponse.json();
    const browser = createHostMemoryClient({
      basePath: "/api/memory", csrfToken: () => session.csrf,
      async fetch(path, options) {
        assert.equal(options.headers.has("authorization"), false);
        options.headers.set("Origin", origin);
        options.headers.set("Cookie", cookie);
        return fetch(origin + path, options);
      },
    });
    const userId = session.userId;
    const { id } = await browser.add({ userId, text: evaluation.target.text, sourceRef: "Fixture.Browser" });
    try {
      await assert.rejects(browser.indexMemory({ userId: "fixture-private-other", id, ifRevision: id }),
        { status: 403, code: "scope_mismatch" });
      await assert.rejects(browser.semanticIndexCoverage({ userId: "fixture-private-other" }),
        { status: 403, code: "scope_mismatch" });
      const selector = { userId, sourceRef: "Fixture.Browser" };
      await assert.rejects(browser.filteredSemanticIndexCoverage({ ...selector, userId: "fixture-private-other" }),
        { status: 403, code: "scope_mismatch" });
      assert.deepEqual(await browser.filteredSemanticIndexCoverage(selector), filteredCoverage(1, 1, 0));
      assert.deepEqual(await browser.semanticIndexCoverage({ userId }), coverage(1, 0));
      assert.deepEqual(await browser.indexMemory({ userId, id, ifRevision: id }), { id, revision: id });
      assert.deepEqual(await browser.semanticIndexCoverage({ userId }), coverage(1, 1));
      assert.deepEqual(await browser.filteredSemanticIndexCoverage({
        ...selector, createdFrom: "0001-01-01T00:00:00.000Z", metadataEquals: { key: "Fixture.Missing", value: "" },
      }), filteredCoverage(1, 0, 0));
      assert.deepEqual(await browser.filteredSemanticIndexCoverage(selector), filteredCoverage(1, 1, 1));
      const result = await browser.search({ userId, mode: "semantic", query: evaluation.query, explain: true });
      assert.deepEqual(ids(result), [id]);
      assert.deepEqual(result.explanation, { mode: "semantic", matchedOn: "live_embedding", sourceFilterApplied: false });
    } finally {
      await browser.delete({ userId, id });
    }
  } finally {
    if (bff.listening) await closeServer(bff);
  }
}

export async function exerciseSemanticEvaluation({ fixture, service, adminEnv, database, apiKey, workspace, workspaceBKey, installed, logs }) {
  const userId = "fixture-semantic-evaluation";
  const otherUser = "fixture-semantic-other";
  const capacityUser = "fixture-semantic-capacity";
  const sourceRef = "Fixture.Semantic.Target";
  const query = evaluation.query;
  const vectors = new Map([[query, evaluation.query_vector],
    ...[evaluation.target, evaluation.tie, evaluation.distractor, evaluation.edited].map(({ text, vector }) => [text, vector])]);
  vectors.set("Synthetic rebuild note", evaluation.target.vector);
  vectors.set("Synthetic revised rebuild note", evaluation.edited.vector);
  vectors.set("synthetic rebuild", evaluation.query_vector);
  const calls = [];
  let failure;
  let gate;
  const ollama = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    try {
      assert.equal(incoming.url, "/api/embed");
      assert.equal(incoming.method, "POST");
      assert.equal(incoming.headers.authorization, undefined);
      const { model, input, truncate, ...extra } = JSON.parse(Buffer.concat(chunks));
      assert.ok(["fixture-embed", "fixture-embed-v2"].includes(model));
      assert.equal(truncate, false);
      assert.deepEqual(extra, {});
      assert.ok(vectors.has(input), "Only the declared synthetic texts may be embedded.");
      calls.push(input);
      if (gate && input === gate.text) {
        gate.started.complete();
        await gate.resume.promise;
      }
      const original = vectors.get(input);
      const vector = model === "fixture-embed" ? original : [original[2], original[0], original[1]];
      const response = failure?.(input) ?? { embeddings: [vector] };
      outgoing.writeHead(response.status ?? 200, { "content-type": "application/json" });
      outgoing.end(response.raw ?? JSON.stringify(response));
    } catch {
      outgoing.writeHead(500).end();
    }
  });
  const api = createServer();
  const defaultClient = createMemoryClient({ baseUrl: service, apiKey });
  let primary;
  let secondary;
  let settings;
  let baseUrl;
  let client;
  const owned = [];
  const names = ["target", "tie", "distractor"];
  const nextModel = { MEMORY_OLLAMA_MODEL: "fixture-embed-v2", MEMORY_OLLAMA_GENERATION: "2" };
  const own = async (owner, extra, sdk = client) => {
    const { id } = await sdk.add({ userId: owner, ...extra });
    owned.push([sdk, owner, id]);
    return id;
  };
  async function startConfigured(overrides = {}) {
    return fixture.start({ ...settings, MEMORY_OLLAMA_GENERATION: "1", ...overrides });
  }
  async function stop(child) {
    if (child?.exitCode === null && child.signalCode === null) {
      const exited = once(child, "close");
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null]);
    }
  }
  const candidateProjection = "embedding_revision, embedding_identity, embedding";
  const cleared = { embedding_revision: null, embedding_identity: null, embedding: null };
  const projectionFor = async (id) => {
    const { rows: [row] } = await database.query(
      `SELECT ${candidateProjection} FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2 AND id=$3`,
      [workspace, userId, id]);
    return row;
  };
  const indexEvents = async (id) => (await database.query(`
    SELECT sequence::text, format_version, operation, occurred_at, principal_id, approval_digest, effects
    FROM lucid_memory.withdrawal_audit_events AS event
    WHERE workspace_id = $1 AND user_id = $2 AND operation = 'memory.indexed' AND effects -> 0 ->> 0 = $3
    ORDER BY event.sequence
  `, [workspace, userId, id])).rows;
  const storedTuple = async (id) => (await database.query(`
    SELECT ctid::text AS location FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2 AND id = $3
  `, [workspace, userId, id])).rows[0].location;
  try {
    const providerOrigin = `http://127.0.0.1:${await listen(ollama)}`;
    const reservation = createServer();
    const port = await listen(reservation);
    await closeServer(reservation);
    baseUrl = `http://127.0.0.1:${port}`;
    settings = {
      ...adminEnv, MEMORY_PORT: String(port), MEMORY_OLLAMA_URL: providerOrigin,
      MEMORY_OLLAMA_MODEL: "fixture-embed", MEMORY_OLLAMA_DIMENSIONS: "3",
    };
    const embedding = ollamaEmbedding(settings);
    const principals = [{ key: apiKey, workspace }, { key: workspaceBKey, workspace: "fixture-workspace-b" }];
    api.on("request", createMemoryApp({ pool: database, cursorSecret: adminEnv.MEMORY_CURSOR_SECRET, principals, embedding }));
    const scoped = `http://127.0.0.1:${await listen(api)}`;
    assert.throws(() => createMemoryApp({ pool: database, principals, cursorSecret: adminEnv.MEMORY_CURSOR_SECRET,
      embedding: { ...embedding, identity: "invalid" } }), /Invalid embedding configuration/);
    assert.throws(() => createMemoryApp({ pool: database, principals, cursorSecret: adminEnv.MEMORY_CURSOR_SECRET,
      embedding: { ...embedding, dimensions: 3.5 } }), /Invalid embedding configuration/);
    assert.throws(() => createMemoryApp({ pool: database, principals, cursorSecret: adminEnv.MEMORY_CURSOR_SECRET,
      embedding: { ...embedding, dimensions: 1 } }), /Invalid embedding configuration/);
    assert.throws(() => createMemoryApp({ pool: database, principals, cursorSecret: adminEnv.MEMORY_CURSOR_SECRET,
      embedding: { ...embedding, dimensions: 4097 } }), /Invalid embedding configuration/);
    const clientB = createMemoryClient({ baseUrl: scoped, apiKey: workspaceBKey });
    primary = await startConfigured();
    client = createMemoryClient({ baseUrl, apiKey });
    const mode = { userId, query, mode: "semantic", explain: true };
    const matches = (filters = {}) => client.search({ ...mode, ...filters });
    const [target, tie, distractor] = await Promise.all(names.map((name) =>
      own(userId, { text: evaluation[name].text, ...(name === "target" ? { sourceRef, metadata: { Case: "trail" } } : {}) })));
    const tiedTime = "2026-06-08T01:02:03.456Z";
    await database.query("UPDATE lucid_memory.memories SET created_at=$1, updated_at=$1 WHERE id=ANY($2::uuid[])",
      [tiedTime, [target, tie, distractor]]);
    const input = { userId, id: target, ifRevision: target };
    const disabled = () => defaultClient.search(mode);
    await assert.rejects(disabled(), unavailable);
    await assert.rejects(defaultClient.indexMemory(input), unavailable);
    await assert.rejects(defaultClient.semanticIndexCoverage({ userId }), unavailable);
    const readCoverage = (scope = userId) => client.semanticIndexCoverage({ userId: scope });
    const selected = { userId, sourceRef, createdFrom: tiedTime, metadataEquals: { key: "Case", value: "trail" } };
    const filtered = (filters = {}) => client.filteredSemanticIndexCoverage({ ...selected, ...filters });
    await assert.rejects(defaultClient.filteredSemanticIndexCoverage(selected), unavailable);
    assert.deepEqual(await filtered(), filteredCoverage(3, 1, 0));
    assert.deepEqual(await filtered({ sourceRef: sourceRef.toLowerCase() }), filteredCoverage(3, 0, 0));
    assert.deepEqual(await filtered({ createdFrom: "2026-06-08T01:02:03.457Z" }), filteredCoverage(3, 0, 0));
    assert.deepEqual(await filtered({ metadataEquals: { key: "case", value: "trail" } }), filteredCoverage(3, 0, 0));
    assert.deepEqual(await filtered({ userId: otherUser }), filteredCoverage(0, 0, 0));
    assert.deepEqual(await clientB.filteredSemanticIndexCoverage(selected), filteredCoverage(0, 0, 0));
    error(await request(baseUrl, coveragePath, { method: "POST", body: { user_id: userId } }), 401, "unauthenticated");
    error(await request(baseUrl, coveragePath, { method: "POST", key: apiKey,
      body: { user_id: userId, workspace_id: "fixture-other" } }), 400, "validation_error");
    assert.deepEqual(await readCoverage(), coverage(3, 0));
    assert.deepEqual(await readCoverage(otherUser), coverage(0, 0));
    assert.deepEqual(await clientB.semanticIndexCoverage({ userId }), coverage(0, 0));
    error(await request(baseUrl, coveragePath + "?user_id=" + userId), 401, "unauthenticated");
    error(await request(baseUrl, coveragePath, { key: apiKey }), 400, "validation_error");
    error(await request(baseUrl, coveragePath + "?user_id=" + userId + "&workspace_id=other", { key: apiKey }),
      400, "validation_error");
    assert.deepEqual(ids(await client.search({ userId, query, explain: true })), []);
    assert.deepEqual(ids(await client.search({ userId, query, mode: "lexical" })), []);
    assert.equal(calls.length, 0);
    await assert.rejects(client.indexMemory({ ...input, userId: otherUser }), missing);
    await assert.rejects(clientB.indexMemory(input), missing);
    await assert.rejects(client.indexMemory({ ...input, ifRevision: anyRevision }), stale);
    assert.equal(calls.length, 0);
    error(await request(baseUrl, `${endpoint}/${target}/semantic-index`, {
      method: "POST", key: apiKey, body: { user_id: userId, if_revision: target, embedding: [1, 0, 0] },
    }), 400, "validation_error");

    assert.deepEqual(ids(await matches()), [], "A saved record must wait for explicit indexing.");
    const expected = { id: target, revision: target };
    assert.deepEqual(await indexEvents(target), [], "Denied, wrong-scope and disabled indexing left no audit event.");
    for (const [table, event, match] of [
      ["memories", "UPDATE", "NEW.embedding_revision IS NOT NULL"],
      ["withdrawal_audit_events", "INSERT", "NEW.operation = 'memory.indexed'"],
    ]) {
      await database.query(`
        CREATE FUNCTION lucid_memory.suppress_fixture_semantic_index() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RETURN NULL; END;
        $$;
        CREATE TRIGGER suppress_fixture_semantic_index BEFORE ${event} ON lucid_memory.${table}
          FOR EACH ROW WHEN (NEW.user_id = 'fixture-semantic-evaluation' AND ${match})
          EXECUTE FUNCTION lucid_memory.suppress_fixture_semantic_index();
      `);
      try {
        await assert.rejects(client.indexMemory(input), { status: 500, code: "internal_error" });
        assert.deepEqual(await projectionFor(target), cleared);
        assert.deepEqual(await indexEvents(target), []);
      } finally {
        await database.query(`
          DROP TRIGGER suppress_fixture_semantic_index ON lucid_memory.${table};
          DROP FUNCTION lucid_memory.suppress_fixture_semantic_index();
        `);
      }
    }
    console.log("Semantic audit rollback verified: suppressed projection UPDATE or audit INSERT committed neither write.");
    assert.deepEqual(await Promise.all(Array.from({ length: 6 }, () => client.indexMemory(input))), Array(6).fill(expected));
    const firstIndexEvents = await indexEvents(target);
    const [{ sequence, occurred_at, ...firstIndexEvent }] = firstIndexEvents;
    assert.match(sequence, /^[1-9][0-9]*$/);
    assert.match(occurred_at.toISOString(), /\.\d{3}Z$/);
    assert.deepEqual(firstIndexEvent, {
      format_version: 2, operation: "memory.indexed", principal_id: "legacy", approval_digest: null, effects: [[target, target]],
    });
    assert.equal(firstIndexEvents.length, 1);
    const firstIndexTuple = await storedTuple(target);
    failure = () => ({ embeddings: [[2, 0, 0]] });
    assert.deepEqual(await client.indexMemory({ ...input, ifRevision: target.toUpperCase() }), expected);
    failure = undefined;
    assert.equal(await storedTuple(target), firstIndexTuple, "A matching normalized projection must not update the row.");
    assert.deepEqual(await indexEvents(target), firstIndexEvents);
    console.log("Semantic audit retries verified: six concurrent requests commit one event and an equal normalized vector leaves the tuple unchanged.");
    assert.deepEqual(await projectionFor(target), { embedding_revision: target, embedding_identity: embedding.identity, embedding: [1, 0, 0] });
    assert.deepEqual((await client.get(inputFor(input))).revision, target, "Indexing preserves the live revision.");
    assert.deepEqual(ids(await matches({ limit: 1 })), [target], "Lexical miss becomes semantic hit.");
    await Promise.all([tie, distractor].map((id) => client.indexMemory({ userId, id, ifRevision: id })));
    assert.deepEqual(ids(await matches()), [...[target, tie].sort().reverse(), distractor], "Exact rankings and stable tied IDs.");
    const narrowed = await matches({ sourceRef, createdFrom: tiedTime, metadataEquals: { key: "Case", value: "trail" } });
    assert.deepEqual(ids(narrowed), [target]);
    assert.deepEqual(narrowed.explanation, { mode: "semantic", matchedOn: "live_embedding", sourceFilterApplied: true });
    assert.ok(narrowed.items.every((item) => !Object.hasOwn(item, "embedding")));
    assert.deepEqual(ids(await matches({ sourceRef: sourceRef.toLowerCase() })), []);
    assert.deepEqual(ids(await matches({ createdFrom: "2026-06-08T01:02:03.457Z" })), []);
    assert.deepEqual(ids(await matches({ metadataEquals: { key: "case", value: "trail" } })), []);
    assert.deepEqual(ids(await matches({ userId: otherUser })), []);
    const foreign = await own(userId, { text: evaluation.target.text, sourceRef, metadata: { Case: "trail" } }, clientB);
    await clientB.indexMemory({ userId, id: foreign, ifRevision: foreign });
    assert.deepEqual(ids(await clientB.search(mode)), [foreign]);
    assert.deepEqual(await clientB.semanticIndexCoverage({ userId }), coverage(1, 1));
    assert.deepEqual(await readCoverage(), coverage(3, 3));
    assert.deepEqual(await filtered(), filteredCoverage(3, 1, 1));
    assert.deepEqual(await clientB.filteredSemanticIndexCoverage({ userId, sourceRef, metadataEquals: selected.metadataEquals }),
      filteredCoverage(1, 1, 1));
    assert.equal(ids(await matches()).includes(foreign), false);

    const { rows: [identity] } = await database.query(postgresIdentity, [workspace, userId, target]);
    await database.query(`
      WITH candidates AS (SELECT gen_random_uuid() AS id FROM generate_series(1, 257))
      INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at,
        embedding, embedding_identity, embedding_revision, source_ref)
      SELECT $1,$2,id,'Synthetic capacity fixture','{}'::jsonb,now(),now(),ARRAY[1,0,0]::double precision[],$3,id,
        CASE WHEN id = (SELECT min(id::text)::uuid FROM candidates) THEN 'Fixture.Capacity' END FROM candidates
    `, [workspace, capacityUser, identity.embedding_identity]);
    await assert.rejects(matches({ userId: capacityUser, limit: 1 }), { status: 409, code: "semantic_scope_too_large" });
    assert.equal(ids(await matches({ userId: capacityUser, sourceRef: "Fixture.Capacity" })).length, 1);
    assert.deepEqual(await readCoverage(capacityUser), coverage(257, 257));
    await database.query(`
      INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
      SELECT $1,$2,gen_random_uuid(),'Synthetic coverage fixture','{}'::jsonb,'2025-01-01','2025-01-01'
      FROM generate_series(1,3839)
    `, [workspace, capacityUser]);
    assert.deepEqual(await readCoverage(capacityUser), coverage(4096, 257));
    assert.deepEqual(await client.filteredSemanticIndexCoverage({ userId: capacityUser, sourceRef: "Fixture.Capacity" }),
      filteredCoverage(4096, 1, 1));
    await database.query(`
      WITH older AS (SELECT gen_random_uuid() AS id)
      INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at,
        embedding, embedding_identity, embedding_revision, source_ref)
      SELECT $1,$2,id,'Synthetic coverage overflow fixture','{}'::jsonb,'2024-01-01','2024-01-01',
        ARRAY[1,0,0]::double precision[],$3,id,'Fixture.Overflow' FROM older
    `, [workspace, capacityUser, identity.embedding_identity]);
    assert.deepEqual(await readCoverage(capacityUser), coverage(4096, 257, true), "The overflow row is outside the counts.");
    assert.deepEqual(await client.filteredSemanticIndexCoverage({ userId: capacityUser, sourceRef: "Fixture.Overflow" }),
      filteredCoverage(4096, 0, 0, true), "Filtering must not pull in matches beyond the scoped window.");
    assert.deepEqual(await client.filteredSemanticIndexCoverage({ userId: capacityUser, sourceRef: "Fixture.Capacity" }),
      filteredCoverage(4096, 1, 1, true));
    await assert.rejects(database.query("UPDATE lucid_memory.memories SET embedding_revision=$1 WHERE id=$2",
      [anyRevision, target]), { code: "23514", constraint: "memory_embedding_is_current" });
    await database.query("UPDATE lucid_memory.memories SET embedding = ARRAY[1,0]::double precision[] WHERE id=$1", [target]);
    await assert.rejects(matches({ sourceRef }), unavailable);
    await client.indexMemory(input);
    const beforeProviderFailure = await indexEvents(target);
    assert.equal(beforeProviderFailure.length, 2, "Restoring the same revision after a different stored vector is a new projection.");

    for (const invalid of [[0, 0, 0], [1, 0], ["1", 0, 0], [null, 0, 0], [1, 0, 0, 0]]) {
      failure = () => ({ embeddings: [invalid] });
      await assert.rejects(matches(), unavailable);
    }
    const privateMarker = "sensitive-provider-body-synthetic";
    failure = () => ({ status: 502, raw: privateMarker });
    const unsuccessful = await request(baseUrl, endpoint + "/search", {
      method: "POST", key: apiKey, body: { user_id: userId, query, mode: "semantic" },
    });
    error(unsuccessful, 503, "semantic_unavailable");
    assert.equal(unsuccessful.raw.includes(privateMarker), false);
    assert.equal(logs.some((line) => line.includes(privateMarker)), false);
    assert.deepEqual(ids(await client.search({ userId, query })), []);
    await assert.rejects(client.indexMemory(input), unavailable);
    assert.equal((await projectionFor(target)).embedding_revision, target);
    assert.deepEqual(await indexEvents(target), beforeProviderFailure);
    failure = undefined;

    async function interruptedIndex(requestInput, makeChange, expectedFailure) {
      gate = { text: evaluation.target.text, started: deferred(), resume: deferred() };
      const rejects = assert.rejects(client.indexMemory(requestInput), expectedFailure);
      try {
        await Promise.race([gate.started.promise, rejects.then(() => assert.fail("Attempt finished before embedding began."))]);
        return await makeChange();
      } finally {
        gate.resume.complete();
        await rejects;
        gate = undefined;
      }
    }
    const amended = await interruptedIndex(input, () => client.update({
      userId, id: target, patch: { ifRevision: target, text: evaluation.edited.text, retainHistory: true },
    }), stale);
    assert.deepEqual(await projectionFor(target), cleared);
    assert.deepEqual(await indexEvents(target), beforeProviderFailure);
    assert.deepEqual(await filtered(), filteredCoverage(3, 1, 0));
    assert.deepEqual(ids(await matches({ sourceRef })), []);
    assert.deepEqual(await client.indexMemory({ ...input, ifRevision: amended.revision }), { id: target, revision: amended.revision });
    assert.deepEqual(ids(await matches({ sourceRef })), [target]);
    const deleteRace = await own(userId, { text: evaluation.target.text });
    await interruptedIndex({ userId, id: deleteRace, ifRevision: deleteRace },
      () => client.delete({ userId, id: deleteRace }), missing);
    assert.deepEqual(await projectionFor(deleteRace), cleared);
    assert.deepEqual(await indexEvents(deleteRace), []);
    console.log("Semantic audit guards verified: edits and deletes during inference leave no index event.");

    const exactText = evaluation.target.text;
    const keepId = await own(otherUser, { text: exactText });
    const removeId = await own(otherUser, { text: exactText });
    for (const id of [keepId, removeId]) await client.indexMemory({ userId: otherUser, id, ifRevision: id });
    await client.decideConsolidation({
      userId: otherUser, keepId, removeId, decision: "approve", keepRevision: keepId, removeRevision: removeId,
    });
    assert.deepEqual(ids(await matches({ userId: otherUser })), []);

    await exerciseDemoHost(client);
    if (installed) await exerciseInstalledSemantic({ artifacts: installed, baseUrl, apiKey, evaluation });
    await stop(primary);
    primary = await startConfigured();
    assert.deepEqual(ids(await matches({ sourceRef })), [target], "The live vector survives restart.");
    await stop(primary);
    primary = undefined;
    secondary = await startConfigured(nextModel);
    const callsBeforeRolloverCoverage = calls.length;
    assert.deepEqual(await readCoverage(), coverage(3, 0));
    assert.deepEqual(await filtered(), filteredCoverage(3, 1, 0));
    assert.deepEqual(await readCoverage("fixture-semantic-empty"), coverage(0, 0));
    assert.equal(calls.length, callsBeforeRolloverCoverage);
    assert.deepEqual(ids(await matches()), [], "The replacement model starts with no eligible embeddings.");
    assert.deepEqual(ids(await client.search({ userId, query: "yellow" })), [target], "Lexical search remains available.");

    const plan = new Map();
    let cursor;
    do {
      const page = await client.list({ userId, limit: 1, cursor });
      assert.equal(page.items.length, 1);
      const [item] = page.items;
      assert.equal(plan.has(item.id), false);
      plan.set(item.id, item.revision);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.deepEqual(plan, new Map([[target, amended.revision], [tie, tie], [distractor, distractor]]));

    const firstIndex = { userId, id: target, ifRevision: plan.get(target) };
    const firstReceipt = { id: target, revision: amended.revision };
    const previousProjection = await projectionFor(target);
    const replacementIdentity = ollamaEmbedding({ ...settings, ...nextModel }).identity;
    const beforeModelChange = await indexEvents(target);
    failure = () => ({ embeddings: [previousProjection.embedding] });
    try {
      assert.deepEqual(await client.indexMemory(firstIndex), firstReceipt);
    } finally {
      failure = undefined;
    }
    assert.deepEqual(await projectionFor(target), { ...previousProjection, embedding_identity: replacementIdentity });
    const afterIdentityChange = await indexEvents(target);
    assert.equal(afterIdentityChange.length, beforeModelChange.length + 1, "Changing only the identity adds one event.");
    assert.deepEqual(afterIdentityChange.slice(0, -1), beforeModelChange);
    assert.deepEqual(afterIdentityChange.at(-1).effects, [[target, firstReceipt.revision]]);

    assert.deepEqual(await client.indexMemory(firstIndex), firstReceipt);
    const afterModelChange = await indexEvents(target);
    assert.equal(afterModelChange.length, afterIdentityChange.length + 1, "Changing only the vector adds one event.");
    assert.deepEqual(afterModelChange.slice(0, -1), afterIdentityChange);
    assert.deepEqual(afterModelChange.at(-1).effects, [[target, firstReceipt.revision]]);
    console.log("Semantic audit replacement verified: changing only identity or only vector adds one event.");
    const partial = await matches();
    assert.deepEqual(ids(partial), [target], "A successful search can reflect a partial rebuild.");
    assert.deepEqual(await readCoverage(), coverage(3, 1));
    assert.deepEqual(partial.explanation, { mode: "semantic", matchedOn: "live_embedding", sourceFilterApplied: false });
    assert.deepEqual(await projectionFor(target), {
      embedding_revision: amended.revision,
      embedding_identity: replacementIdentity,
      embedding: [0, 0, 1],
    });
    assert.equal((await projectionFor(tie)).embedding_identity, embedding.identity);
    assert.equal((await client.get({ userId, id: target })).revision, firstReceipt.revision);
    if (installed) {
      await verifyInstalledSemanticSearch({
        artifacts: installed, baseUrl, apiKey,
        input: { user_id: userId, query }, expectedIds: [target],
        coverage: { scanned_count: 3, indexed_count: 1, truncated: false },
      });
    }

    await stop(secondary);
    secondary = await startConfigured(nextModel);
    assert.deepEqual(ids(await matches()), [target], "Rebuild progress survives interruption.");
    assert.deepEqual(await readCoverage(), coverage(3, 1));
    assert.deepEqual(await client.indexMemory(firstIndex), firstReceipt, "Repeating the request returns the same response.");
    assert.deepEqual(await indexEvents(target), afterModelChange, "An unchanged projection after restart adds no event.");

    const editedTie = await client.update({
      userId, id: tie, patch: { ifRevision: plan.get(tie), text: evaluation.edited.text },
    });
    await client.delete({ userId, id: distractor });
    await assert.rejects(client.indexMemory({ userId, id: tie, ifRevision: plan.get(tie) }), stale);
    await assert.rejects(client.indexMemory({ userId, id: distractor, ifRevision: plan.get(distractor) }), missing);
    assert.deepEqual(await projectionFor(tie), cleared);
    assert.deepEqual(await projectionFor(distractor), cleared);
    assert.deepEqual(ids(await matches()), [target]);

    assert.deepEqual(await readCoverage(), coverage(2, 1));
    const currentTie = await client.get({ userId, id: tie });
    assert.equal(currentTie.revision, editedTie.revision);
    const remainingIndex = { userId, id: tie, ifRevision: currentTie.revision };
    failure = () => ({ status: 503 });
    await assert.rejects(client.indexMemory(remainingIndex), unavailable);
    const callsBeforeUnavailableCoverage = calls.length;
    assert.deepEqual(await readCoverage(), coverage(2, 1));
    assert.deepEqual(await filtered(), filteredCoverage(2, 1, 1));
    assert.equal(calls.length, callsBeforeUnavailableCoverage);
    failure = undefined;
    assert.deepEqual(ids(await matches()), [target]);
    assert.deepEqual(await client.indexMemory(remainingIndex), { id: tie, revision: currentTie.revision });
    const live = await client.list({ userId });
    assert.deepEqual(ids(live), [target, tie].sort().reverse());
    assert.deepEqual(ids(await matches()), ids(live), "Only the reconciled live revisions are now eligible.");
    assert.deepEqual(ids(await matches({ userId: otherUser })), []);
    assert.deepEqual(await readCoverage(), coverage(2, 2));
    const oldModelClient = createMemoryClient({ baseUrl: scoped, apiKey });
    assert.deepEqual(await oldModelClient.semanticIndexCoverage({ userId }), coverage(2, 0));
    assert.deepEqual(await oldModelClient.filteredSemanticIndexCoverage(selected), filteredCoverage(2, 1, 0));
    assert.deepEqual(ids(await oldModelClient.search(mode)), [], "The old identity cannot serve vectors already replaced.");
    console.log("Semantic coverage verified: empty, incomplete, rebuilt and truncated scopes, model identity, restart and provider outage.");
    await client.delete(inputFor(input));
    assert.deepEqual(await projectionFor(target), cleared);
    assert.deepEqual(ids(await matches()), [tie]);
    assert.deepEqual(await readCoverage(), coverage(1, 1));
    assert.deepEqual(await filtered(), filteredCoverage(1, 0, 0));
    assert.ok(calls.length > 0);
    console.log("Semantic retrieval verified: synthetic lexical miss and exact similarity hit, scope isolation, bounds and revision lifecycle.");
  } finally {
    gate?.resume.complete();
    try {
      await Promise.all(owned.map(([sdk, owner, id]) =>
        (sdk === client ? defaultClient : sdk).delete({ userId: owner, id })));
      await database.query("DELETE FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2", [workspace, capacityUser]);
    } finally {
      await stop(primary);
      await stop(secondary);
      if (api.listening) await closeServer(api);
      if (ollama.listening) await closeServer(ollama);
    }
  }
}

function inputFor({ userId, id }) {
  return { userId, id };
}
