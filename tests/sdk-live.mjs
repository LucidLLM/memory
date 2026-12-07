import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMemoryClient, MemoryApiError } from "@lucidllm/memory";

const origin = process.env.SDK_BASE_URL;
const key = process.env.SDK_API_KEY;
const userId = "fixture-sdk-shared";
const nodeText = "synthetictypescript café";
const pythonText = "syntheticpython";
const pythonEvidenceRefs = ["From.Python-Evidence"];
const sourceRef = "From.TypeScript-1";
const evidenceRefs = ["From.TypeScript-Evidence-1", "From.TypeScript-Evidence-2"];
const idempotencyKey = "sdk-fixture-typescript";
const metadata = { MixedCase: { tags: [1, true, null] }, "Live.Category": "1", BooleanTag: false };
const memory = createMemoryClient({ baseUrl: origin, apiKey: key });
assert.match(import.meta.resolve("@lucidllm/memory"), /\/npm-plain-consumer\/node_modules\/@lucidllm\/memory\/dist\/index\.js$/);
const confirm = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const isHttp = (status, code) => (error) =>
  error instanceof MemoryApiError && error.kind === "http" && error.status === status &&
  error.code === code && typeof error.requestId === "string" && !String(error).includes(key);

if (process.argv[2] === "semantic-search") {
  const { user_id: userId, id, if_revision: ifRevision, query } = JSON.parse(readFileSync(0, "utf8"));
  if (id !== undefined) {
    assert.deepEqual(await memory.indexMemory({ userId, id, ifRevision }), { id, revision: ifRevision });
  }
  assert.deepEqual((await memory.search({ userId, query })).items, []);
  const semantic = await memory.search({ userId, query, mode: "semantic", explain: true });
  assert.deepEqual(semantic.explanation, { mode: "semantic", matchedOn: "live_embedding", sourceFilterApplied: false });
  const { scannedCount, indexedCount, truncated } = await memory.semanticIndexCoverage({ userId });
  confirm({ ids: semantic.items.map(({ id }) => id), coverage: { scanned_count: scannedCount, indexed_count: indexedCount, truncated } });
} else if (process.argv[2] === "filtered-semantic-coverage") {
  const { user_id: userId, source_ref: sourceRef, created_from: createdFrom, metadata_equals: metadataEquals } =
    JSON.parse(readFileSync(0, "utf8"));
  const { scannedCount, matchingCount, indexedCount, truncated } =
    await memory.filteredSemanticIndexCoverage({ userId, sourceRef, createdFrom, metadataEquals });
  confirm({ scanned_count: scannedCount, matching_count: matchingCount, indexed_count: indexedCount, truncated });
} else if (process.argv[2] === "create") {
  assert.equal((await memory.health()).status, "ok");
  assert.equal((await memory.ready()).status, "ok");
  const receipt = await memory.add({ userId, text: nodeText, metadata, sourceRef, evidenceRefs }, { idempotencyKey });
  await assert.rejects(memory.add({ userId, text: "synthetic changed", metadata }, { idempotencyKey }), isHttp(409, "idempotency_conflict"));
  confirm({ node_id: receipt.id });
} else if (process.argv[2] === "read-delete") {
  const nodeId = process.env.SDK_NODE_ID;
  const pythonId = process.env.SDK_PYTHON_ID;
  const fromPython = await memory.get({ userId, id: pythonId });
  assert.equal(fromPython.text, pythonText);
  assert.equal(fromPython.sourceRef, "From.Python-1");
  assert.deepEqual(fromPython.evidenceRefs, pythonEvidenceRefs);
  assert.deepEqual(fromPython.metadata, { PythonKey: ["one", 2], "Live.Python": "", profile: { digest: false } });
  const patched = await memory.get({ userId, id: nodeId });
  assert.equal(patched.text, "syntheticpatchedbyPython");
  assert.equal(patched.sourceRef, sourceRef);
  const history = await memory.previous({ userId, id: nodeId });
  assert.equal(history.currentRevision, patched.revision);
  assert.equal(history.previous.text, patched.text);
  const versions = await memory.history({ userId, id: nodeId });
  assert.equal(versions.currentRevision, patched.revision);
  assert.deepEqual(versions.items.map(({ text }) => text), [patched.text, nodeText]);
  assert.deepEqual(versions.items.map(({ changeReason }) => changeReason), ["Synthetic Python correction", undefined]);
  assert.deepEqual(versions.items.map((version) => version.evidenceRefs), [["From.Python-Correction"], evidenceRefs]);
  const recoveryHistory = await memory.history({ userId, id: pythonId });
  assert.equal(recoveryHistory.currentRevision, fromPython.revision);
  assert.equal(recoveryHistory.items[0].changeReason, "Restored the reviewed Python profile");
  assert.deepEqual(recoveryHistory.items.map((version) => version.evidenceRefs),
    [undefined, ["From.Python-Revised"], pythonEvidenceRefs]);
  await assert.rejects(memory.history({ userId: "fixture-sdk-other", id: nodeId }), isHttp(404, "not_found"));
  assert.deepEqual(history.previous.metadata, metadata);
  await assert.rejects(memory.previous({ userId: "fixture-sdk-other", id: nodeId }), isHttp(404, "not_found"));
  assert.deepEqual(patched.metadata, metadata);
  const first = await memory.list({ userId, limit: 1 });
  assert.ok(first.nextCursor);
  const second = await memory.list({ userId, limit: 2, cursor: first.nextCursor });
  assert.deepEqual(new Set([...first.items, ...second.items].map((record) => record.id)), new Set([nodeId, pythonId]));
  assert.equal((await memory.search({ userId, query: pythonText })).items[0].id, pythonId);
  assert.deepEqual((await memory.search({ userId, query: pythonText, sourceRef: "From.Python-1" })).items.map((item) => item.id), [pythonId]);
  assert.deepEqual((await memory.search({ userId, query: pythonText, sourceRef })).items, []);
  const profileInput = { userId, keys: ["digest"] };
  assert.deepEqual(await memory.refreshProfile(profileInput), { attributes: [
    { key: "digest", value: false, evidence: {
      id: pythonId, revision: fromPython.revision, sourceRef: "From.Python-1", evidenceRefs: pythonEvidenceRefs,
    } },
  ] });
  const createdFrom = fromPython.createdAt;
  const candidate = { id: pythonId, revision: fromPython.revision, createdAt: createdFrom };
  assert.deepEqual(await memory.previewRetention({ userId, createdThrough: createdFrom, sourceRef: "From.Python-1" }),
    { items: [candidate], hasMore: false });
  const nextMillisecond = new Date(Date.parse(createdFrom) + 1).toISOString();
  assert.deepEqual((await memory.search({ userId, query: pythonText, createdFrom })).items.map((item) => item.id), [pythonId]);
  assert.deepEqual((await memory.search({ userId, query: pythonText, createdFrom: nextMillisecond })).items, []);
  assert.deepEqual((await memory.search({ userId, query: pythonText, metadataEquals: { key: "Live.Python", value: "" } }))
    .items.map(({ id }) => id), [pythonId]);
  assert.deepEqual((await memory.search({ userId, query: pythonText, metadataEquals: { key: "PythonKey", value: "one" } })).items, []);
  const explained = await memory.search({ userId, query: pythonText, sourceRef: "From.Python-1", explain: true });
  assert.equal(explained.items[0].id, pythonId);
  assert.deepEqual(explained.explanation, { mode: "lexical", matchedOn: "live_text", sourceFilterApplied: true });
  await assert.rejects(memory.get({ userId: "fixture-sdk-other", id: pythonId }), isHttp(404, "not_found"));
  assert.ok(fromPython.revision);
  const updated = await memory.update({ userId, id: pythonId, patch: { metadata: { Updated: true }, ifRevision: fromPython.revision, retainPrevious: true } });
  assert.equal(updated.id, pythonId);
  assert.deepEqual(await memory.refreshProfile(profileInput), { attributes: [] });
  assert.ok(updated.revision && updated.revision !== fromPython.revision);
  assert.deepEqual((await memory.previous({ userId, id: pythonId })).previous.metadata, fromPython.metadata);
  await assert.rejects(memory.update({ userId, id: pythonId, patch: { text: "stale Node draft", ifRevision: fromPython.revision } }),
    (failure) => isHttp(409, "revision_conflict")(failure) && !failure.retryable);
  const approved = { userId, createdThrough: createdFrom, sourceRef: "From.Python-1",
    items: [{ id: pythonId, revision: updated.revision }] };
  assert.deepEqual(await memory.applyRetention(approved), { deletedIds: [pythonId] });
  assert.deepEqual(await memory.applyRetention(approved), { deletedIds: [pythonId] });
  await memory.delete({ userId, id: nodeId });
  assert.deepEqual(await memory.previewRetention({ userId, createdThrough: nextMillisecond }), { items: [], hasMore: false });
  assert.equal((await memory.add({ userId, text: nodeText, metadata, sourceRef, evidenceRefs }, { idempotencyKey })).id, nodeId);
  await assert.rejects(memory.get({ userId, id: nodeId }), isHttp(404, "not_found"));
  await assert.rejects(memory.previous({ userId, id: nodeId }), isHttp(404, "not_found"));
  await assert.rejects(memory.history({ userId, id: nodeId }), isHttp(404, "not_found"));
  confirm({ node_id: nodeId, python_id: pythonId });
} else if (process.argv[2] === "preview-consolidation") {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const candidates = await memory.discoverConsolidationCandidates({ userId: input.userId });
  assert.deepEqual(candidates, { groups: [[input.keepId, input.removeId].sort()], scannedCount: 2, truncated: false });
  const preview = await memory.previewConsolidation(input);
  assert.deepEqual(preview.keep.evidenceRefs, ["Fixture.Keep", "Fixture.Shared"]);
  assert.deepEqual(preview.remove.evidenceRefs, ["Fixture.Remove", "Fixture.Shared"]);
  assert.equal(preview.keep.sourceRef, undefined);
  assert.equal(preview.remove.sourceRef, "Fixture.Import");
  assert.equal(preview.replacement.sourceRef, "Fixture.Import");
  assert.deepEqual(preview.replacement.evidenceRefs, ["Fixture.Keep", "Fixture.Shared", "Fixture.Remove"]);
  confirm({ keep: preview.keep.id, remove: preview.remove.id, revisions: [preview.keep.revision, preview.remove.revision] });
} else if (process.argv[2] === "decide-consolidation") {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const decision = await memory.decideConsolidation(input);
  const history = await memory.history({ userId: input.userId, id: input.keepId });
  assert.equal(history.currentRevision, decision.keepRevision);
  assert.deepEqual(history.items[0].consolidatedFrom, { id: input.removeId, revision: input.removeRevision });
  assert.deepEqual(history.items[0].evidenceRefs, ["Fixture.Keep", "Fixture.Shared"]);
  await assert.rejects(memory.get({ userId: input.userId, id: input.removeId }), isHttp(404, "not_found"));
  confirm(decision);
} else if (process.argv[2] === "page") {
  const { items, nextCursor } = await memory.list(JSON.parse(readFileSync(0, "utf8")));
  confirm({ items: items.map(({ id, createdAt }) => [id, createdAt]), next_cursor: nextCursor });
} else {
  throw new Error("Unknown installed SDK exercise.");
}
