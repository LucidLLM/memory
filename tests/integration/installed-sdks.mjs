import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function exerciseInstalledSdks(artifacts, origin, key, pagination) {
  const plain = join(artifacts, "npm-plain-consumer");
  const wheel = join(artifacts, "python-consumer");
  const sdist = join(artifacts, "python-sdist-consumer");
  const environment = { PATH: process.env.PATH, LANG: "C.UTF-8", SDK_BASE_URL: origin, SDK_API_KEY: key };
  async function invoke(kind, step, dir, input) {
    const node = kind === "TypeScript";
    let result;
    try {
      const child = run(node ? process.execPath : join(dir, "bin/python"),
        node ? ["sdk-live.mjs", step] : ["-IB", "sdk-live.py", step],
        { cwd: dir, env: environment, timeout: 20_000, maxBuffer: 32_768 });
      if (input) {
        child.child.stdin.on("error", () => {});
        child.child.stdin.end(JSON.stringify(input));
      }
      result = await child;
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

  const { userId, positions } = pagination;
  const first = await invoke("TypeScript", "page", plain, { userId, limit: 1 });
  assert.deepEqual(first.items, positions.slice(0, 1), "Installed TypeScript starts the expected page order");
  assert.ok(typeof first.next_cursor === "string" && first.next_cursor.length > 0, "Installed TypeScript supplies a cursor");
  const middle = await invoke("Python wheel", "page", wheel, { userId, limit: 2, cursor: first.next_cursor });
  assert.deepEqual(middle.items, positions.slice(1, 3), "Installed Python wheel continues the TypeScript page");
  assert.ok(typeof middle.next_cursor === "string" && middle.next_cursor.length > 0 && middle.next_cursor !== first.next_cursor,
    "Installed Python wheel supplies an advancing cursor");
  const finalInput = { userId, limit: 2, cursor: middle.next_cursor };
  const typescriptTail = await invoke("TypeScript", "page", plain, finalInput);
  assert.deepEqual(typescriptTail.items, positions.slice(3), "Installed TypeScript continues the Python wheel page");
  const sdistTail = await invoke("Python sdist", "page", sdist, finalInput);
  assert.deepEqual(sdistTail.items, positions.slice(3), "Installed Python sdist continues the Python wheel page");
  assert.ok(typescriptTail.next_cursor === null && sdistTail.next_cursor === null,
    "Both installed readers end a full terminal page with null");
  console.log("Pagination verified: installed TypeScript, Python wheel and Python source distribution exchanged opaque cursors and agreed on the ordered terminal page.");
  return [first.next_cursor, middle.next_cursor];
}
