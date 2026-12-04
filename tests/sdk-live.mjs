import assert from "node:assert/strict";
import { createMemoryClient, MemoryApiError } from "@lucidnodes/memory";

const origin = process.env.SDK_BASE_URL;
const key = process.env.SDK_API_KEY;
const userId = "fixture-sdk-shared";
const nodeText = "synthetictypescript café";
const pythonText = "syntheticpython";
const idempotencyKey = "sdk-fixture-typescript";
const metadata = { MixedCase: { tags: [1, true, null] } };
const memory = createMemoryClient({ baseUrl: origin, apiKey: key });
assert.match(import.meta.resolve("@lucidnodes/memory"), /\/npm-plain-consumer\/node_modules\/@lucidnodes\/memory\/dist\/index\.js$/);
const confirm = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const isHttp = (status, code) => (error) =>
  error instanceof MemoryApiError && error.kind === "http" && error.status === status &&
  error.code === code && typeof error.requestId === "string" && !String(error).includes(key);

if (process.argv[2] === "create") {
  assert.equal((await memory.health()).status, "ok");
  assert.equal((await memory.ready()).status, "ok");
  const receipt = await memory.add({ userId, text: nodeText, metadata }, { idempotencyKey });
  await assert.rejects(memory.add({ userId, text: "synthetic changed", metadata }, { idempotencyKey }), isHttp(409, "idempotency_conflict"));
  confirm({ node_id: receipt.id });
} else if (process.argv[2] === "read-delete") {
  const nodeId = process.env.SDK_NODE_ID;
  const pythonId = process.env.SDK_PYTHON_ID;
  const fromPython = await memory.get({ userId, id: pythonId });
  assert.equal(fromPython.text, pythonText);
  assert.deepEqual(fromPython.metadata, { PythonKey: ["one", 2] });
  const patched = await memory.get({ userId, id: nodeId });
  assert.equal(patched.text, "syntheticpatchedbyPython");
  assert.deepEqual(patched.metadata, metadata);
  const first = await memory.list({ userId, limit: 1 });
  assert.ok(first.nextCursor);
  const second = await memory.list({ userId, limit: 2, cursor: first.nextCursor });
  assert.deepEqual(new Set([...first.items, ...second.items].map((record) => record.id)), new Set([nodeId, pythonId]));
  assert.equal((await memory.search({ userId, query: pythonText })).items[0].id, pythonId);
  await assert.rejects(memory.get({ userId: "fixture-sdk-other", id: pythonId }), isHttp(404, "not_found"));
  assert.equal((await memory.update({ userId, id: pythonId, patch: { metadata: { Updated: true } } })).id, pythonId);
  await memory.delete({ userId, id: pythonId });
  await memory.delete({ userId, id: nodeId });
  assert.equal((await memory.add({ userId, text: nodeText, metadata }, { idempotencyKey })).id, nodeId);
  await assert.rejects(memory.get({ userId, id: nodeId }), isHttp(404, "not_found"));
  confirm({ node_id: nodeId, python_id: pythonId });
} else {
  throw new Error("Unknown installed SDK exercise.");
}
