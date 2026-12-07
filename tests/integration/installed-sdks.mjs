import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createMemoryClient } from "@lucidllm/memory";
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
  console.log("Revision history verified: installed TypeScript and sync and async Python read the same bounded history.");
  console.log("E04 verified: installed TypeScript and both Python distributions filtered lexical results by exact source.");
  console.log("E11 verified: installed TypeScript and both Python distributions applied exact metadata string equality.");
  console.log("E09 verified: installed TypeScript and both Python distributions exercised the exact creation boundary.");
  console.log("E06 verified: installed TypeScript and both Python distributions decoded scoped lexical explanations.");

  const fixtureClient = createMemoryClient({ baseUrl: origin, apiKey: key });
  const previewOwner = "fixture-sdk-preview";
  const fixtureInput = { userId: previewOwner, text: "Synthetic reviewed duplicate" };
  const keep = await fixtureClient.add({ ...fixtureInput, evidenceRefs: ["Fixture.Keep", "Fixture.Shared"] });
  const remove = await fixtureClient.add({ ...fixtureInput, sourceRef: "Fixture.Import", evidenceRefs: ["Fixture.Remove", "Fixture.Shared"] });
  try {
    const input = { userId: previewOwner, keepId: keep.id, removeId: remove.id };
    const expected = { keep: keep.id, remove: remove.id, revisions: [keep.id, remove.id] };
    assert.deepEqual(await invoke("TypeScript", "preview-consolidation", plain, input), expected);
    assert.deepEqual(await invoke("Python wheel", "preview-consolidation", wheel, input), expected);
    assert.deepEqual(await invoke("Python sdist", "preview-consolidation-async", sdist, input), expected);
    const approval = { ...input, keepRevision: keep.id, removeRevision: remove.id, decision: "approve" };
    const receipt = await invoke("Python wheel", "decide-consolidation", wheel, approval);
    assert.notEqual(receipt.keepRevision, keep.id);
    assert.deepEqual(await invoke("TypeScript", "decide-consolidation", plain, approval), receipt);
    assert.deepEqual(await invoke("Python sdist", "decide-consolidation-async", sdist, approval), receipt);
  } finally {
    await fixtureClient.delete({ userId: previewOwner, id: keep.id });
    await fixtureClient.delete({ userId: previewOwner, id: remove.id });
  }
  console.log("Consolidation discovery, preview and decision replay verified through installed TypeScript and sync and async Python consumers.");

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

async function invokeInstalledSemantic(command, args, cwd, input, env, timeout = 20_000) {
  try {
    const process = run(command, args, { cwd, env, timeout, maxBuffer: 16_384 });
    process.child.stdin.on("error", () => {});
    process.child.stdin.end(input);
    const result = await process;
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  } catch {
    throw new Error("An installed semantic retrieval exercise failed: " + (args[0] === "--input-type=module" ?
      "documented Node example" : args.at(-1)));
  }
}

export async function verifyInstalledSemanticSearch({ artifacts, baseUrl, apiKey, input, expectedIds, coverage }) {
  const plain = join(artifacts, "npm-plain-consumer");
  const wheel = join(artifacts, "python-consumer");
  const source = join(artifacts, "python-sdist-consumer");
  const env = { PATH: process.env.PATH, LANG: "C.UTF-8", SDK_BASE_URL: baseUrl, SDK_API_KEY: apiKey };
  const payload = JSON.stringify(input);
  const expected = { ids: expectedIds, coverage };
  assert.deepEqual(await invokeInstalledSemantic(
    process.execPath, ["sdk-live.mjs", "semantic-search"], plain, payload, env), expected);
  assert.deepEqual(await invokeInstalledSemantic(
    join(wheel, "bin/python"), ["-IB", "sdk-live.py", "semantic-search"], wheel, payload, env), expected);
  assert.deepEqual(await invokeInstalledSemantic(
    join(source, "bin/python"), ["-IB", "sdk-live.py", "semantic-search-async"], source, payload, env), expected);
}

export async function exerciseInstalledSemantic({ artifacts, baseUrl, apiKey, evaluation }) {
  const client = createMemoryClient({ baseUrl, apiKey });
  const userId = "fixture-installed-semantic";
  const sourceRef = "Fixture.InstalledCoverage";
  const metadataEquals = { key: "Fixture.Cohort", value: "" };
  const { id, createdAt } = await client.add({
    userId, text: evaluation.target.text, sourceRef, metadata: { [metadataEquals.key]: metadataEquals.value },
  });
  const plain = join(artifacts, "npm-plain-consumer");
  try {
    await verifyInstalledSemanticSearch({
      artifacts, baseUrl, apiKey,
      input: { id, user_id: userId, if_revision: id, query: evaluation.query },
      expectedIds: [id], coverage: { scanned_count: 1, indexed_count: 1, truncated: false },
    });
    console.log("Semantic retrieval verified: installed Node, Python wheel and async Python source consumer returned the same synthetic match.");

    const selector = JSON.stringify({
      user_id: userId, source_ref: sourceRef, created_from: createdAt, metadata_equals: metadataEquals,
    });
    const env = { PATH: process.env.PATH, LANG: "C.UTF-8", SDK_BASE_URL: baseUrl, SDK_API_KEY: apiKey };
    const expected = { scanned_count: 1, matching_count: 1, indexed_count: 1, truncated: false };
    assert.deepEqual(await invokeInstalledSemantic(
      process.execPath, ["sdk-live.mjs", "filtered-semantic-coverage"], plain, selector, env), expected);
    for (const [distribution, step] of [
      ["python-consumer", "filtered-semantic-coverage"],
      ["python-sdist-consumer", "filtered-semantic-coverage-async"],
    ]) {
      const dir = join(artifacts, distribution);
      assert.deepEqual(await invokeInstalledSemantic(join(dir, "bin/python"), ["-IB", "sdk-live.py", step],
        dir, selector, env), expected);
    }
    console.log("Filtered coverage verified: installed Node and both Python modes counted the same exact selector.");

    const docs = await readFile("examples/plain/README.md", "utf8");
    const section = docs.split("## Search a paraphrase\n", 2)[1]?.split("\n## ", 1)[0];
    const snippet = section?.split("node --input-type=module <<'JS'\n", 2)[1]?.split("\nJS\n", 1)[0];
    assert.ok(snippet);
    const exampleOwner = "fixture-documentation-semantic";
    const example = await invokeInstalledSemantic(process.execPath, ["--input-type=module"], plain, snippet, {
      PATH: process.env.PATH, LANG: "C.UTF-8", MEMORY_BASE_URL: baseUrl, MEMORY_API_KEY: apiKey, MEMORY_USER_ID: exampleOwner,
    });
    assert.deepEqual(example, { lexicalFound: false, semanticFound: true,
      coverage: { scannedCount: 2, indexedCount: 2, truncated: false },
    });
    assert.deepEqual((await client.list({ userId: exampleOwner })).items, []);
    console.log("Semantic retrieval verified: the exact documented Node example found the synthetic paraphrase and removed its fixture.");

    const recovery = docs.split("## Restore semantic recall after consolidation\n", 2)[1]?.split("\n## ", 1)[0]
      .split("node --input-type=module <<'JS'\n", 2)[1]?.split("\nJS\n", 1)[0];
    assert.ok(recovery);
    const recoveryOwner = "fixture-documentation-consolidation-reindex";
    assert.deepEqual(await invokeInstalledSemantic(process.execPath, ["--input-type=module"], plain, recovery, {
      PATH: process.env.PATH, LANG: "C.UTF-8", MEMORY_BASE_URL: baseUrl, MEMORY_API_KEY: apiKey, MEMORY_USER_ID: recoveryOwner,
    }), { recovered: true, correctedSurvivorIndexed: true, replayPreservedRecall: true });
    assert.deepEqual((await client.list({ userId: recoveryOwner })).items, []);
    console.log("Semantic retrieval verified: the exact documented Node recovery restored both survivors and removed its fixtures.");

    const audit = docs.split("## Diagnose empty filtered semantic search\n", 2)[1]?.split("\n## ", 1)[0]
      .split("node --input-type=module <<'JS'\n", 2)[1]?.split("\nJS\n", 1)[0];
    assert.ok(audit);
    const auditOwner = "fixture-documentation-filtered-coverage";
    const auditResult = await invokeInstalledSemantic(process.execPath, ["--input-type=module"], plain, audit, {
      PATH: process.env.PATH, LANG: "C.UTF-8", MEMORY_BASE_URL: baseUrl, MEMORY_API_KEY: apiKey, MEMORY_USER_ID: auditOwner,
    }, 45_000);
    assert.deepEqual(auditResult, {
      coverage: { scannedCount: 260, indexedCount: 257, truncated: false },
      selectedCoverage: { scannedCount: 260, matchingCount: 2, indexedCount: 0, truncated: false },
      emptyCoverage: { scannedCount: 260, matchingCount: 0, indexedCount: 0, truncated: false },
      partialResults: 1, rebuiltResults: 2,
    });
    assert.deepEqual((await client.list({ userId: auditOwner })).items, []);
    console.log("Filtered coverage verified: the exact documented Node rebuild audit diagnosed both selectors and removed its fixtures.");
  } finally {
    await client.delete({ userId, id });
  }
}
