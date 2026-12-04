import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const endpoint = "/v1/memories";
const owner = "fixture-e07-export";
const other = "fixture-e07-other";
const crowded = "fixture-e07-over-limit";
const privateText = "Synthetic E07 private Zürich export.";
const oldText = "Synthetic E07 retained predecessor.";
const deletedText = "Synthetic E07 deleted memory.";
const foreignText = "Synthetic E07 other workspace.";
const otherText = "Synthetic E07 other user.";
const sourceRef = "Synthetic.Export-1";

async function installedExport(artifacts, origin, token, user, output) {
  const dir = join(artifacts, "python-consumer");
  const env = { PATH: process.env.PATH, LANG: "C.UTF-8", MEMORY_BASE_URL: origin, MEMORY_API_KEY: token, MEMORY_USER_ID: user };
  try {
    const result = await run(join(dir, "bin/python"), ["-IB", "memory_example.py", "export", "--output", output],
      { cwd: dir, env, timeout: 12_000, maxBuffer: 16_384 });
    assert.equal(result.stderr, "");
    const data = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(data), ["exported"]);
    return data;
  } catch (failure) {
    if (failure.code !== 1 || failure.stdout !== "" || typeof failure.stderr !== "string") {
      throw new Error("Installed export process did not produce a bounded outcome.");
    }
    const data = JSON.parse(failure.stderr);
    assert.deepEqual(Object.keys(data).sort(), ["error", "request_id"]);
    assert.ok(typeof data.error === "string");
    assert.ok(!failure.stderr.includes(token), "Export emitted its credential.");
    return data;
  }
}

async function installedVerify(artifacts, path, expectedUser, expected) {
  const dir = join(artifacts, "python-consumer");
  const env = { PATH: process.env.PATH, LANG: "C.UTF-8" };
  let result;
  try {
    result = await run(join(dir, "bin/python"), ["-SIB", "memory_example.py", "verify-export", "--input", path,
      "--expected-user-id", expectedUser], { cwd: dir, env, timeout: 12_000, maxBuffer: 16_384 });
  } catch (failure) {
    if (typeof expected !== "string" || failure.code !== 1 || failure.stdout !== "" || typeof failure.stderr !== "string") {
      throw new Error("Offline export verification did not produce its expected bounded outcome.");
    }
    assert.deepEqual(JSON.parse(failure.stderr), { error: expected, request_id: null });
    return;
  }
  assert.equal(typeof expected, "number");
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), { version: 1, verified: expected });
}

async function verifyUnchanged(artifacts, path, user, expected) {
  const before = await lstat(path);
  const bytes = await readFile(path);
  await installedVerify(artifacts, path, user, expected);
  const after = await lstat(path);
  assert.deepEqual({ ino: after.ino, mode: after.mode, mtimeMs: after.mtimeMs }, {
    ino: before.ino, mode: before.mode, mtimeMs: before.mtimeMs,
  });
  assert.deepEqual(await readFile(path), bytes);
}

async function absent(path) {
  await assert.rejects(lstat(path), { code: "ENOENT" });
}

function project({ id, text, metadata, created_at, updated_at, source_ref }) {
  return { id, text, metadata, created_at, updated_at, ...(source_ref === undefined ? {} : { source_ref }) };
}

export async function exerciseExportUnavailable(artifacts, origin, key) {
  const dir = await mkdtemp(join(artifacts, "export-unavailable-"));
  const output = join(dir, "unavailable.json");
  const failure = await installedExport(artifacts, origin, key, owner, output);
  assert.equal(failure.error, "unavailable");
  assert.match(failure.request_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await readdir(dir), []);
  console.log("E07 verified: installed Python left no file when the live service database was unavailable.");
}

export async function exerciseScopedExport(artifacts, origin, key, alternateKey, seedCap) {
  const dir = await mkdtemp(join(artifacts, "export-example-"));
  const target = (name) => join(dir, name);
  const exportTo = (output, user = owner, token = key) => installedExport(artifacts, origin, token, user, output);
  async function call(credential, path, { method = "GET", body, replay, expected = 200 } = {}) {
    const headers = new Headers({ Authorization: `Bearer ${credential}` });
    if (body) headers.set("Content-Type", "application/json");
    if (replay) headers.set("Idempotency-Key", replay);
    const result = await fetch(origin + path, { method, headers, signal: AbortSignal.timeout(7_000),
      ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(result.status, expected);
    return expected === 204 ? undefined : result.json();
  }
  const add = (credential, user, text, replay, source_ref) => call(credential, endpoint, {
    method: "POST", replay, expected: 201,
    body: { user_id: user, text, metadata: { MixedCase: ["é", { retained: true }] }, source_ref },
  });
  const list = (credential, user) => call(credential, endpoint + "?" + new URLSearchParams({ user_id: user, limit: "100" }));
  const earlier = await add(key, owner, "Synthetic E07 earlier fact.", "export-earlier");
  const edited = await add(key, owner, oldText, "export-edited", sourceRef);
  const deleted = await add(key, owner, deletedText, "export-deleted", "Synthetic.Deleted");
  const foreign = await add(alternateKey, owner, foreignText, "export-foreign", "Synthetic.Foreign");
  await add(key, other, otherText, "export-other-user", "Synthetic.Other");
  const editingPath = `${endpoint}/${edited.id}?${new URLSearchParams({ user_id: owner })}`;
  const current = await call(key, editingPath);
  const revised = await call(key, editingPath, { method: "PATCH",
    body: { text: privateText, if_revision: current.revision, retain_previous: true } });
  assert.notEqual(revised.revision, edited.id);
  await call(key, `${endpoint}/${deleted.id}?${new URLSearchParams({ user_id: owner })}`, { method: "DELETE", expected: 204 });

  const ordered = await list(key, owner);
  assert.equal(ordered.next_cursor, null);
  assert.deepEqual(ordered.items.map((item) => item.id).sort(), [earlier.id, edited.id].sort());
  const expected = { format: "lucid-memory-export", version: 1, user_id: owner, items: ordered.items.map(project) };
  const finished = target("owner.json");
  assert.deepEqual(await exportTo(finished), { exported: 2 });
  const bytes = await readFile(finished, "utf8");
  assert.deepEqual(JSON.parse(bytes), expected);
  assert.equal((await lstat(finished)).mode & 0o777, 0o600);
  assert.equal((await lstat(finished)).nlink, 1);
  for (const marker of [deleted.id, foreign.id, key, oldText, deletedText, foreignText, otherText, revised.revision]) {
    assert.ok(!bytes.includes(marker), "Export included data outside the live projection.");
  }
  const alternate = target("alternate.json");
  assert.deepEqual(await exportTo(alternate, owner, alternateKey), { exported: 1 });
  assert.deepEqual(JSON.parse(await readFile(alternate, "utf8")), {
    format: "lucid-memory-export", version: 1, user_id: owner, items: (await list(alternateKey, owner)).items.map(project),
  });
  const otherOutput = target("other-user.json");
  assert.deepEqual(await exportTo(otherOutput, other), { exported: 1 });
  assert.deepEqual(JSON.parse(await readFile(otherOutput, "utf8")).items.map((item) => item.text), [otherText]);
  const empty = target("empty.json");
  assert.deepEqual(await exportTo(empty, "fixture-e07-empty"), { exported: 0 });
  assert.deepEqual(JSON.parse(await readFile(empty, "utf8")), {
    format: "lucid-memory-export", version: 1, user_id: "fixture-e07-empty", items: [],
  });
  const unauthenticated = target("denied.json");
  assert.equal((await exportTo(unauthenticated, owner, "synthetic-invalid-export-key")).error, "unauthenticated");
  await absent(unauthenticated);
  await seedCap(crowded, 100);
  const capped = await list(key, crowded);
  assert.equal(capped.items.length, 100);
  assert.equal(capped.next_cursor, null);
  const atLimit = target("at-limit.json");
  assert.deepEqual(await exportTo(atLimit, crowded), { exported: 100 });
  assert.deepEqual(JSON.parse(await readFile(atLimit, "utf8")).items, capped.items.map(project));
  await seedCap(crowded, 1);
  assert.ok((await list(key, crowded)).next_cursor);
  const tooLarge = target("too-large.json");
  assert.deepEqual(await exportTo(tooLarge, crowded), { error: "export_scope_too_large", request_id: null });
  await absent(tooLarge);
  console.log("E07 verified: installed Python exported ordered live data from one authorized scope and refused overflow.");

  const remembered = await readFile(finished, "utf8");
  const refusal = { error: "export_destination_exists", request_id: null };
  assert.deepEqual(await exportTo(finished), refusal);
  assert.equal(await readFile(finished, "utf8"), remembered);
  const dangling = target("dangling.json");
  const missing = target("symlink-target.json");
  await symlink(missing, dangling);
  assert.deepEqual(await exportTo(dangling), refusal);
  assert.equal(await readlink(dangling), missing);
  await absent(missing);
  const loose = target("shared-directory");
  await mkdir(loose);
  await chmod(loose, 0o755);
  const unsafe = { error: "export_private_destination_required", request_id: null };
  assert.deepEqual(await exportTo(join(loose, "no.json")), unsafe);
  assert.deepEqual(await readdir(loose), []);
  const parentLink = target("linked-parent");
  await symlink(dir, parentLink);
  assert.deepEqual(await exportTo(join(parentLink, "no.json")), unsafe);
  assert.deepEqual(await exportTo("relative-e07.json"), unsafe);
  await absent(target("no.json"));
  const raced = target("raced.json");
  const contenders = await Promise.all([exportTo(raced), exportTo(raced)]);
  assert.equal(contenders.filter((result) => result.exported === 2).length, 1);
  assert.equal(contenders.filter((result) => result.error === refusal.error).length, 1);
  assert.deepEqual(JSON.parse(await readFile(raced, "utf8")), expected);
  assert.equal((await lstat(raced)).mode & 0o777, 0o600);
  assert.ok((await readdir(dir)).every((name) => !name.startsWith(".lucid-memory-export-")));
  console.log("E07 verified: installed Python published private whole files, preserved destinations and left no temp files.");

  await verifyUnchanged(artifacts, finished, owner, 2);
  await verifyUnchanged(artifacts, empty, "fixture-e07-empty", 0);
  await verifyUnchanged(artifacts, atLimit, crowded, 100);
  console.log("E10 verified: offline command accepted live E07 exports with zero, two and one hundred records without modifying them.");

  await verifyUnchanged(artifacts, finished, owner.toUpperCase(), "export_scope_mismatch");
  const malformed = target("malformed.json");
  await writeFile(malformed, bytes.replace('"version":1', '"version":1,"version":1'), { mode: 0o600 });
  await verifyUnchanged(artifacts, malformed, owner, "export_invalid_format");
  await installedVerify(artifacts, dangling, owner, "export_private_input_required");
  const oversized = target("oversized.json");
  const sparse = await open(oversized, "wx", 0o600);
  try {
    await sparse.truncate(32 * 1024 * 1024 + 1);
  } finally {
    await sparse.close();
  }
  await installedVerify(artifacts, oversized, owner, "export_input_too_large");
  assert.equal((await lstat(oversized)).size, 32 * 1024 * 1024 + 1);
  console.log("E10 verified: offline command refused a scope mismatch, malformed JSON, a symlink and an oversized input.");

}
