import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCredentialRegistry, createMemoryApp } from "@lucidllm/memory-server";
import { loadCredentialFile, readSettings } from "../services/memory/dist/config.js";

const oldKey = "old-" + "a".repeat(32);
const nextKey = "next-" + "b".repeat(32);
const cursorSecret = "c".repeat(32);
const expiry = "2027-01-02T03:04:05.123Z";
const oldEntry = entry(oldKey);
const newEntry = entry(nextKey);

function entry(key, workspace = "synthetic-workspace") {
  return {
    key_sha256: createHash("sha256").update(key).digest("hex"),
    principal_id: "synthetic-host",
    workspace_id: workspace,
  };
}

test("credential registry preserves stable workspace principal across overlap, expiry and removal", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(expiry) - 1 });
  const registry = createCredentialRegistry([{ ...oldEntry, not_after: expiry }, newEntry], cursorSecret);
  assert.deepEqual(registry.authenticate(oldKey), { id: oldEntry.principal_id, workspace: oldEntry.workspace_id });
  assert.ok(Object.isFrozen(registry.authenticate(oldKey)));
  assert.deepEqual(registry.authenticate(oldKey), registry.authenticate(nextKey));
  assert.equal(registry.authenticate("z".repeat(32)), undefined);
  assert.equal(registry.authenticate("different"), undefined);
  assert.equal(typeof createMemoryApp({ pool: {}, credentialRegistry: registry, cursorSecret }), "function");
  t.mock.timers.tick(1);
  assert.equal(registry.authenticate(oldKey), undefined, "expiry is exclusive without a reload");
  assert.deepEqual(registry.authenticate(nextKey), { id: newEntry.principal_id, workspace: newEntry.workspace_id });
  registry.replace([entry(nextKey, "synthetic-other-workspace"), oldEntry]);
  assert.equal(registry.authenticate(nextKey).workspace, "synthetic-other-workspace");
  assert.equal(registry.authenticate(oldKey).workspace, oldEntry.workspace_id);
  registry.replace([]);
  assert.equal(registry.authenticate(oldKey), undefined);
  assert.equal(registry.authenticate(nextKey), undefined);
});

test("overlapping credentials keep independent roles and stable principal identity", () => {
  const registry = createCredentialRegistry([{ ...oldEntry, role: "admin" }, { ...newEntry, role: "read" }], cursorSecret);
  const admitted = registry.authenticate(oldKey);
  const replacement = registry.authenticate(nextKey);
  assert.equal(admitted.id, replacement.id);
  assert.equal(admitted.workspace, replacement.workspace);
  assert.equal(admitted.role, "admin");
  assert.equal(replacement.role, "read");
  registry.replace([{ ...oldEntry, role: "write" }, newEntry]);
  assert.equal(admitted.role, "admin");
  assert.equal(registry.authenticate(oldKey).role, "write");
  assert.equal(registry.authenticate(nextKey).role, undefined);
});

test("auditor credentials require one explicit bounded subject and preserve valid rotation snapshots", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(expiry) - 1 });
  const grant = { role: "auditor", user_id: "Synthetic Subject é" };
  const registry = createCredentialRegistry([{ ...oldEntry, ...grant, not_after: expiry }, { ...newEntry, ...grant }], cursorSecret);
  const authorized = { id: oldEntry.principal_id, workspace: oldEntry.workspace_id, role: "auditor", user: grant.user_id };
  assert.deepEqual(registry.authenticate(oldKey), authorized);
  assert.deepEqual(registry.authenticate(nextKey), authorized);
  for (const user_id of [undefined, null, [], ["subject"], "", " subject", "subject\u0085", "é".repeat(129), "\ud800"]) {
    assert.throws(() => registry.replace([{ ...newEntry, role: "auditor", user_id }]), /Invalid principal configuration\./);
    assert.deepEqual(registry.authenticate(nextKey), authorized);
  }
  for (const role of [undefined, "read", "write", "admin"]) {
    assert.throws(() => registry.replace([{ ...newEntry, ...grant, role }]), /Invalid principal configuration\./);
  }
  assert.throws(() => registry.replace([{ ...newEntry, role: "auditor" }]), /Invalid principal configuration\./);
  t.mock.timers.tick(1);
  assert.equal(registry.authenticate(oldKey), undefined);
  registry.replace([{ ...newEntry, ...grant, user_id: "Other subject" }]);
  assert.equal(registry.authenticate(nextKey)?.user, "Other subject");
});

test("assistant writer rotation preserves an exact subject and namespace or rejects the whole snapshot", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(expiry) - 1 });
  const role = "assistant_writer";
  const user_id = "Synthetic Subject é";
  const namespace = "a_-1".repeat(16);
  const binding = { role, user_id, namespace };
  const original = { ...oldEntry, ...binding, not_after: expiry };
  const replacement = { ...newEntry, ...binding };
  const authorized = { id: oldEntry.principal_id, workspace: oldEntry.workspace_id, role, user: user_id, namespace };
  const registry = createCredentialRegistry([original, replacement], cursorSecret);
  const admitted = registry.authenticate(oldKey);
  assert.deepEqual(admitted, authorized);
  assert.ok(Object.isFrozen(admitted));
  assert.deepEqual(registry.authenticate(nextKey), authorized);
  for (const invalid of [
    { role, namespace }, { role, user_id }, { ...binding, key: "extra-field" },
    ...[undefined, null, [], "", " leading", "trailing ", "é".repeat(129), "\ud800"].map((user_id) => ({ ...binding, user_id })),
    ...[undefined, null, ["a"], "", "A", "a.b", "a\n", "a".repeat(65)].map((namespace) => ({ ...binding, namespace })),
    ...[undefined, "read", "write", "admin"].map((role) => ({ role, namespace })),
    { ...binding, role: "auditor" }, { role: "auditor", user_id, namespace: undefined },
  ]) {
    assert.throws(() => registry.replace([oldEntry, { ...newEntry, ...invalid }]), {
      message: "Invalid principal configuration.",
    });
    assert.deepEqual(registry.authenticate(oldKey), authorized);
    assert.deepEqual(registry.authenticate(nextKey), authorized);
  }
  t.mock.timers.tick(1);
  assert.equal(registry.authenticate(oldKey), undefined);
  assert.deepEqual(registry.authenticate(nextKey), authorized);
  registry.replace([{ ...replacement, user_id: "Other subject", namespace: "b" }]);
  assert.deepEqual(registry.authenticate(nextKey), { ...authorized, user: "Other subject", namespace: "b" });
  assert.deepEqual(admitted, authorized);
  registry.replace([]);
  assert.equal(registry.authenticate(nextKey), undefined);
});

test("credential registry rejects invalid snapshots atomically with a fixed diagnostic", () => {
  const registry = createCredentialRegistry([oldEntry], cursorSecret);
  for (const invalid of [
    null, {}, new Array(129).fill(oldEntry), [null], [4], [[]],
    [{ ...newEntry, key: nextKey }], [{ ...newEntry, key_sha256: 123 }],
    [{ ...newEntry, key_sha256: newEntry.key_sha256.toUpperCase() }], [newEntry, newEntry],
    [entry(cursorSecret)], [{ ...newEntry, principal_id: 1 }], [{ ...newEntry, principal_id: "" }],
    [{ ...newEntry, workspace_id: false }], [{ ...newEntry, workspace_id: "includes space" }],
    [{ ...newEntry, not_after: null }], [{ ...newEntry, not_after: "synthetic private invalid date" }],
    [{ ...newEntry, not_after: "2027-02-29T00:00:00Z" }], [{ ...newEntry, not_after: "2027-13-01T00:00:00Z" }],
    [{ ...newEntry, not_after: "2027-01-01T24:00:00Z" }],
    [{ ...newEntry, role: "READ" }], [{ ...newEntry, role: null }],
    [{ ...newEntry, role: ["read"] }], [{ ...newEntry, role: "__proto__" }],
  ]) {
    assert.throws(() => registry.replace(invalid), (failure) =>
      failure.message === "Invalid principal configuration." && !("cause" in failure));
    assert.equal(registry.authenticate(oldKey)?.id, oldEntry.principal_id);
    assert.equal(registry.authenticate(nextKey), undefined);
  }
  registry.replace([entry("short"), { ...newEntry, not_after: "9999-02-28T00:00:00Z" }]);
  assert.equal(registry.authenticate("short"), undefined);
  assert.equal(registry.authenticate(nextKey)?.id, newEntry.principal_id);
});

test("standalone credential file mode is exclusive, bounded and redacts parse and I/O failures", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "memory-credential-fixture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "synthetic-private-table.json");
  const env = {
    MEMORY_DATABASE_URL: "postgresql://localhost/disposable",
    MEMORY_API_KEYS_FILE: path,
    MEMORY_CURSOR_SECRET: cursorSecret,
  };
  assert.equal(readSettings(env).apiKeysFile, path);
  assert.throws(() => readSettings({ ...env, MEMORY_API_KEY: "" }), /Set only one of MEMORY_API_KEYS_FILE or MEMORY_API_KEY\./);
  assert.throws(() => readSettings({ ...env, MEMORY_API_KEYS_FILE: "relative.json" }), /Set MEMORY_API_KEYS_FILE/);
  assert.throws(() => readSettings({ ...env, MEMORY_CURSOR_SECRET: undefined }), /Set MEMORY_CURSOR_SECRET/);
  assert.throws(() => readSettings({ ...env, MEMORY_CURSOR_SECRET: "short" }), /Set MEMORY_CURSOR_SECRET/);
  assert.throws(() => readSettings({ ...env, MEMORY_PORT: "-1" }), /Set MEMORY_PORT/);
  assert.throws(() => readSettings({ ...env, MEMORY_PORT: "0" }), /Set MEMORY_PORT/);
  assert.throws(() => readSettings({ ...env, MEMORY_API_KEYS_FILE: undefined }), /Set MEMORY_API_KEY/);
  assert.throws(() => readSettings({ ...env, MEMORY_API_KEYS_FILE: undefined, MEMORY_API_KEY: oldKey }), /Set a stable MEMORY_WORKSPACE_ID/);
  const fixedFailure = (failure) =>
    failure.message === "Set MEMORY_API_KEYS_FILE to an absolute path to a valid credential file." &&
    !("cause" in failure) && !failure.stack.includes(path);
  assert.throws(() => loadCredentialFile(path, cursorSecret), fixedFailure);
  assert.throws(() => loadCredentialFile(directory, cursorSecret), fixedFailure);
  await writeFile(path, JSON.stringify([oldEntry]), { mode: 0o600 });
  const registry = loadCredentialFile(path, cursorSecret);
  for (const invalid of ["{synthetic-private-invalid-json", Buffer.from([0xff]), " ".repeat(64 * 1024) + "[]", "{}"]) {
    await writeFile(path, invalid);
    assert.throws(() => loadCredentialFile(path, cursorSecret, registry), fixedFailure);
    assert.equal(registry.authenticate(oldKey)?.id, oldEntry.principal_id);
  }
  assert.throws(() => loadCredentialFile(path, cursorSecret), fixedFailure);
  await writeFile(path, JSON.stringify([newEntry]));
  assert.equal(loadCredentialFile(path, cursorSecret, registry), registry);
  assert.equal(registry.authenticate(oldKey), undefined);
  assert.equal(registry.authenticate(nextKey)?.id, newEntry.principal_id);
});
