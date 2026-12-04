import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMemoryClient, MemoryApiError } from "@lucidnodes/memory";

const origin = process.env.SDK_BASE_URL;
const key = process.env.SDK_API_KEY;
const userId = "fixture-sdk-shared";
const nodeText = "synthetictypescript café";
const pythonText = "syntheticpython";
const sourceRef = "From.TypeScript-1";
const idempotencyKey = "sdk-fixture-typescript";
const metadata = { MixedCase: { tags: [1, true, null] }, "Live.Category": "1", BooleanTag: false };
const memory = createMemoryClient({ baseUrl: origin, apiKey: key });
assert.match(import.meta.resolve("@lucidnodes/memory"), /\/npm-plain-consumer\/node_modules\/@lucidnodes\/memory\/dist\/index\.js$/);
const confirm = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const isHttp = (status, code) => (error) =>
  error instanceof MemoryApiError && error.kind === "http" && error.status === status &&
  error.code === code && typeof error.requestId === "string" && !String(error).includes(key);

if (process.argv[2] === "create") {
  assert.equal((await memory.health()).status, "ok");
  assert.equal((await memory.ready()).status, "ok");
  const receipt = await memory.add({ userId, text: nodeText, metadata, sourceRef }, { idempotencyKey });
  await assert.rejects(memory.add({ userId, text: "synthetic changed", metadata }, { idempotencyKey }), isHttp(409, "idempotency_conflict"));
  confirm({ node_id: receipt.id });
} else if (process.argv[2] === "read-delete") {
  const nodeId = process.env.SDK_NODE_ID;
  const pythonId = process.env.SDK_PYTHON_ID;
  const fromPython = await memory.get({ userId, id: pythonId });
  assert.equal(fromPython.text, pythonText);
  assert.equal(fromPython.sourceRef, "From.Python-1");
  assert.deepEqual(fromPython.metadata, { PythonKey: ["one", 2], "Live.Python": "" });
  const patched = await memory.get({ userId, id: nodeId });
  assert.equal(patched.text, "syntheticpatchedbyPython");
  assert.equal(patched.sourceRef, sourceRef);
  const history = await memory.previous({ userId, id: nodeId });
  assert.equal(history.currentRevision, patched.revision);
  assert.equal(history.previous.text, nodeText);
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
  const createdFrom = fromPython.createdAt;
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
  assert.ok(updated.revision && updated.revision !== fromPython.revision);
  assert.deepEqual((await memory.previous({ userId, id: pythonId })).previous.metadata, fromPython.metadata);
  await assert.rejects(memory.update({ userId, id: pythonId, patch: { text: "stale Node draft", ifRevision: fromPython.revision } }),
    (failure) => isHttp(409, "revision_conflict")(failure) && !failure.retryable);
  await memory.delete({ userId, id: pythonId });
  await memory.delete({ userId, id: nodeId });
  assert.equal((await memory.add({ userId, text: nodeText, metadata, sourceRef }, { idempotencyKey })).id, nodeId);
  await assert.rejects(memory.get({ userId, id: nodeId }), isHttp(404, "not_found"));
  await assert.rejects(memory.previous({ userId, id: nodeId }), isHttp(404, "not_found"));
  confirm({ node_id: nodeId, python_id: pythonId });
} else if (process.argv[2] === "page") {
  const { items, nextCursor } = await memory.list(JSON.parse(readFileSync(0, "utf8")));
  confirm({ items: items.map(({ id, createdAt }) => [id, createdAt]), next_cursor: nextCursor });
} else {
  throw new Error("Unknown installed SDK exercise.");
}
