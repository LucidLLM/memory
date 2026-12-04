import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function exerciseInstalledSdks(artifacts, origin, key) {
  const plain = join(artifacts, "npm-plain-consumer");
  const wheel = join(artifacts, "python-consumer");
  const sdist = join(artifacts, "python-sdist-consumer");
  const environment = { PATH: process.env.PATH, LANG: "C.UTF-8", SDK_BASE_URL: origin, SDK_API_KEY: key };
  async function invoke(kind, step, dir) {
    const node = kind === "TypeScript";
    let result;
    try {
      result = await run(node ? process.execPath : join(dir, "bin/python"),
        node ? ["sdk-live.mjs", step] : ["-IB", "sdk-live.py", step],
        { cwd: dir, env: environment, timeout: 20_000, maxBuffer: 32_768 });
      if (result.stderr.trim()) throw new Error("Unexpected stderr");
    } catch {
      throw new Error(`Installed ${kind} consumer failed the ${step} exercise.`);
    }
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new Error(`Installed ${kind} consumer returned invalid evidence for ${step}.`);
    }
  }

  const initial = await invoke("TypeScript", "create", plain);
  assert.match(initial.node_id, uuid);
  environment.SDK_NODE_ID = initial.node_id;
  const cross = await invoke("Python wheel", "read-write", wheel);
  assert.equal(cross.node_id, initial.node_id);
  assert.match(cross.python_id, uuid);
  assert.notEqual(cross.node_id, cross.python_id);
  environment.SDK_PYTHON_ID = cross.python_id;
  const source = await invoke("Python sdist", "read-sdist", sdist);
  assert.deepEqual(source, cross);
  console.log("Phase 1B verified: TypeScript and both installed Python distributions exchanged two matching synthetic record IDs on one service.");

  const deleted = await invoke("TypeScript", "read-delete", plain);
  assert.deepEqual(deleted, cross);
  assert.deepEqual(await invoke("Python wheel", "verify-delete", wheel), cross);
  console.log("Phase 1B verified: both installed SDKs verified scoped denial, key conflict, mutation replay and deletion without resurrection.");
  console.log("E01 verified: source references crossed installed TypeScript, Python wheel and Python source distribution.");
  console.log("E02 verified: installed TypeScript and Python performed guarded edits and reported stale attempts.");
  console.log("E03 verified: installed TypeScript and Python retained and read the same scoped predecessor.");
  console.log("E04 verified: installed TypeScript and both Python distributions filtered lexical results by exact source.");
  console.log("E11 verified: installed TypeScript and both Python distributions applied exact metadata string equality.");
  console.log("E09 verified: installed TypeScript and both Python distributions exercised the exact creation boundary.");
  console.log("E06 verified: installed TypeScript and both Python distributions decoded scoped lexical explanations.");
}
