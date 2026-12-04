import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function exerciseExamples(artifacts, upstream, key) {
  const plain = join(artifacts, "npm-plain-consumer");
  const wheel = join(artifacts, "python-consumer");
  const user = "fixture-cli-examples";
  async function call(language, args, { expected = 0, scopedUser = user } = {}) {
    const node = language === "TypeScript";
    const dir = node ? plain : wheel;
    const env = { PATH: process.env.PATH, LANG: "C.UTF-8", MEMORY_BASE_URL: upstream, MEMORY_API_KEY: key,
      MEMORY_USER_ID: scopedUser };
    let result;
    try {
      result = await run(node ? process.execPath : join(dir, "bin/python"),
        [...(node ? ["example-plain.mjs"] : ["-IB", "memory_example.py"]), ...args],
        { cwd: dir, env, timeout: 12_000, maxBuffer: 16_384 });
    } catch (fault) {
      if (expected === 1 && fault.code === 1) {
        const safe = JSON.parse(fault.stderr);
        assert.deepEqual(Object.keys(safe).sort(), ["error", "request_id"]);
        assert.match(safe.request_id, uuid);
        return safe;
      }
      throw new Error(`${language} example failed the ${args[0]} operation.`);
    }
    assert.equal(expected, 0);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  }
  const ok = { health: "ok", readiness: "ok" };
  assert.deepEqual(await call("TypeScript", ["status"]), ok);
  assert.deepEqual(await call("Python", ["status"]), ok);
  const nodeRecord = await call("TypeScript", ["add", "Synthetic agendas before meetings."]);
  assert.match(nodeRecord.id, uuid);
  assert.deepEqual(await call("Python", ["search", "agendas"]), { ids: [nodeRecord.id] });
  assert.equal((await call("Python", ["get", nodeRecord.id], { expected: 1, scopedUser: "fixture-other" })).error, "not_found");
  const pyRecord = await call("Python", ["add", "Synthetic calendar overview."]);
  assert.match(pyRecord.id, uuid);
  assert.deepEqual(new Set((await call("TypeScript", ["list"])).ids), new Set([nodeRecord.id, pyRecord.id]));
  assert.deepEqual(await call("TypeScript", ["get", pyRecord.id]), { id: pyRecord.id });
  assert.deepEqual(await call("Python", ["update", nodeRecord.id, "Synthetic outlines before meetings."]), { id: nodeRecord.id });
  assert.deepEqual(await call("TypeScript", ["search", "outlines"]), { ids: [nodeRecord.id] });
  assert.deepEqual(await call("TypeScript", ["delete", pyRecord.id]), { id: pyRecord.id, deleted: true });
  assert.deepEqual(await call("Python", ["delete", nodeRecord.id]), { id: nodeRecord.id, deleted: true });
  assert.deepEqual(await call("TypeScript", ["list"]), { ids: [] });
  assert.deepEqual(await call("Python", ["search", "outlines"]), { ids: [] });
  console.log("Phase 1C verified: shipped TypeScript and Python example processes performed scoped CRUD and cross-language recall using clean installed packages.");
}
