import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { schemas } from "@lucidllm/memory-contracts";
import { preferenceKey, preferenceKeyCommand, provisionPreferenceKeys } from "../demo/server/dist/preference-keys.js";

const workspace = "Demo.1";
const unavailable = /^Error: Preference mapping unavailable\. Check the scope and restore the original mapping\.$/;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const cli = (...args) => promisify(execFile)(process.execPath, ["demo/server/dist/preference-keys-cli.js", ...args], {
  timeout: 10_000, env: { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
});

function fixture(t, scope = workspace) {
  const dir = mkdtempSync(join(tmpdir(), "host-keys-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fresh = join(dir, "fresh-" + scope);
  mkdirSync(fresh, { mode: 0o700 });
  const bound = join(dir, "bound");
  return { dir, fresh, bound, file: join(bound, "keys.json") };
}

test("preference key provisioners agree across processes and a fresh verifier checks the same pin", async t => {
  const { dir, bound, file } = fixture(t);
  const results = await Promise.all(Array.from({ length: 6 }, () => cli("provision", dir, workspace)));
  const pin = digest(readFileSync(file));
  assert.ok(results.every(({ stdout, stderr }) => stdout === pin + "\n" && !stderr));
  assert.equal(preferenceKeyCommand(["provision", dir, workspace]).message, pin);
  assert.equal(preferenceKeyCommand(["verify", dir, workspace, pin]).message, "verified");
  assert.equal(preferenceKeyCommand(["verify", dir, workspace, "wrong"]).status, 1);
  assert.equal(preferenceKeyCommand(["provision", dir, "other"]).status, 1);
  assert.equal(preferenceKeyCommand([]).status, 1);
  assert.equal(preferenceKeyCommand(["provision", dir, workspace, pin]).status, 1);
  assert.equal(preferenceKeyCommand(["verify", dir, workspace]).status, 1);
  assert.deepEqual(readdirSync(dir), ["bound"]);
  assert.deepEqual(readdirSync(bound), ["keys.json"]);
  assert.deepEqual(await cli("verify", dir, workspace, pin), { stdout: "verified\n", stderr: "" });
  for (const args of [[], ["provision", dir, workspace, pin], ["verify", dir, workspace],
    ["verify", dir, workspace, "private-canary"], ["provision", dir, "other"]]) {
    const diagnostic = args.includes("other") || args.includes("private-canary")
      ? "Preference mapping unavailable. Check the scope and restore the original mapping."
      : "Expected provision DIR WORKSPACE or verify DIR WORKSPACE PIN.";
    await assert.rejects(cli(...args), error => error.code === 1 && !error.stdout && error.stderr === diagnostic + "\n");
  }
});

test("preference keys stay distinct by workspace and user and reject untrusted scope", t => {
  const { dir, fresh } = fixture(t);
  const other = fixture(t, "demo.1");
  assert.throws(() => provisionPreferenceKeys(dir, "demo.1"), unavailable);
  assert.deepEqual(readdirSync(fresh), []);
  const pin = provisionPreferenceKeys(dir, workspace);
  const otherPin = provisionPreferenceKeys(other.dir, "demo.1");
  assert.equal(provisionPreferenceKeys(dir, workspace), pin);
  const keys = new Set();
  for (const user of ["demo-mira", "demo-riley"]) {
    const key = preferenceKey(dir, workspace, pin, user);
    assert.ok(schemas.AssistantResolveInput.safeParse({ user_id: user, namespace: "preferences", key }).success);
    keys.add(key);
    keys.add(preferenceKey(other.dir, "demo.1", otherPin, user));
  }
  assert.equal(keys.size, 4);
  for (const user of ["Mira", "demo-Mira", "__proto__", "constructor", null]) {
    assert.throws(() => preferenceKey(dir, workspace, pin, user), unavailable);
  }
  for (const scope of ["", "demo.1", "../scope", undefined, ["Demo.1"]]) {
    assert.throws(() => preferenceKey(dir, scope, pin, "demo-mira"), unavailable);
  }
  assert.throws(() => preferenceKey(dir, workspace, otherPin, "demo-mira"), unavailable);
  assert.throws(() => preferenceKey(".", workspace, pin, "demo-mira"), unavailable);
});

test("lost or changed preference mappings require recovery from the original private backup", t => {
  const { dir, bound, fresh, file } = fixture(t);
  const provision = () => provisionPreferenceKeys(dir, workspace);
  const pin = provision();
  const read = () => preferenceKey(dir, workspace, pin, "demo-mira");
  const expected = read();
  const backup = readFileSync(file);
  const saved = JSON.parse(backup);
  rmSync(file);
  assert.throws(read, unavailable);
  assert.throws(provision, unavailable);
  mkdirSync(fresh, { mode: 0o700 });
  assert.throws(provision, unavailable);
  assert.deepEqual(readdirSync(bound), []);
  for (const bytes of [
    "{", "a".repeat(513), JSON.stringify({ ...saved, namespace: "other" }),
    JSON.stringify({ ...saved, preference: "other" }), JSON.stringify({ ...saved, extra: true }),
    JSON.stringify({ ...saved, "demo-mira": "bad-key" }), JSON.stringify({ ...saved, "demo-mira": saved["demo-riley"] }),
  ]) {
    writeFileSync(file, bytes, { mode: 0o600 });
    assert.throws(() => preferenceKey(dir, workspace, digest(bytes), "demo-mira"), unavailable);
    assert.throws(provision, unavailable);
  }
  writeFileSync(file, JSON.stringify({ ...saved, "demo-mira": saved["demo-riley"], "demo-riley": saved["demo-mira"] }));
  assert.throws(read, unavailable);
  writeFileSync(file, backup);
  assert.ok(read() === expected);
  chmodSync(file, 0o644);
  assert.throws(read, unavailable);
  chmodSync(file, 0o600);
  chmodSync(dir, 0o755);
  assert.throws(read, unavailable);
  chmodSync(dir, 0o700);
  const alias = join(dir, "alias");
  symlinkSync(dir, alias);
  assert.throws(() => preferenceKey(alias + "/", workspace, pin, "demo-mira"), unavailable);
  const copy = join(dir, "copy");
  renameSync(file, copy);
  symlinkSync(copy, file);
  assert.throws(read, unavailable);
  renameSync(copy, file);
  renameSync(bound, copy);
  symlinkSync(copy, bound);
  assert.throws(read, unavailable);
});

test("interrupted preference publication preserves the prepared winner and rejects invalid state", t => {
  const { dir, fresh, bound, file } = fixture(t);
  const original = provisionPreferenceKeys(dir, workspace);
  const key = preferenceKey(dir, workspace, original, "demo-riley");
  renameSync(bound, fresh);
  assert.equal(provisionPreferenceKeys(dir, workspace), original);
  assert.ok(preferenceKey(dir, workspace, original, "demo-riley") === key);
  writeFileSync(file, "{}");
  renameSync(bound, fresh);
  assert.throws(() => provisionPreferenceKeys(dir, workspace), unavailable);
  assert.deepEqual(readdirSync(dir), ["fresh-" + workspace]);
});

test("preference allocation recovers a concurrent rename and refuses a failed directory sync", t => {
  const { dir, fresh, bound } = fixture(t);
  const pin = provisionPreferenceKeys(dir, workspace);
  renameSync(bound, fresh);
  const raced = t.mock.method(fs, "linkSync", () => {
    renameSync(fresh, bound);
    throw Object.assign(new Error(), { code: "ENOENT" });
  });
  syncBuiltinESMExports();
  try {
    assert.equal(provisionPreferenceKeys(dir, workspace), pin);
    assert.deepEqual(readdirSync(dir), ["bound"]);
    raced.mock.restore();
    const failed = t.mock.method(fs, "fsyncSync", () => { throw new Error("private-canary"); });
    syncBuiltinESMExports();
    assert.throws(() => provisionPreferenceKeys(dir, workspace), unavailable);
    failed.mock.restore();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(provisionPreferenceKeys(dir, workspace), pin);
});
