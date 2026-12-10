import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/verify-withdrawal-audit.mjs", import.meta.url));
const zero = "0".repeat(64);
const scope = { workspace_id: "embedded workspace 🧪", user_id: "audit-用户" };
const firstId = "016132bb-ac36-4889-a6ed-6c0d4951dbde";
const secondId = "016132bb-ac36-4889-a6ed-6c0d4951dbdf";
const thirdId = "016132bb-ac36-4889-a6ed-6c0d4951dbe0";
const before = "9e363a78-6ea8-43d2-a807-91f33d497431";
const after = "9e363a78-6ea8-43d2-a807-91f33d497432";

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function makeEvent(index, previous, overrides = {}) {
  const event = {
    ...scope, sequence: String(index), previous_hash: previous, format_version: 1,
    operation: "evidence.withdrawn", occurred_at: "2026-12-10T10:30:00.123Z",
    principal_id: "operator.old", approval_digest: digest(["synthetic review", index]),
    effects: [[firstId, before, null, 1, 0], [secondId, before, after, 0, 2], [thirdId, before, null, 0, 0]],
    ...overrides,
  };
  event.event_hash = digest([
    "lucid-memory-audit", event.format_version, event.operation, event.workspace_id, event.user_id, event.sequence,
    event.previous_hash, event.occurred_at, event.principal_id, event.approval_digest, event.effects,
  ]);
  return event;
}

function checkpoint(event) {
  return { ...scope, sequence: event?.sequence ?? "0", event_hash: event?.event_hash ?? zero };
}

const first = makeEvent(1, zero);
const second = makeEvent(2, first.event_hash, { effects: [] });
const third = makeEvent(3, second.event_hash, { principal_id: "operator.new" });
const events = [first, second, third];
const receipt = { approval_digest: first.approval_digest, deleted_ids: [firstId, thirdId], kept_ids: [secondId] };

function run(t, anchor, rows, proof, mutateFiles) {
  const folder = mkdtempSync(join(tmpdir(), "withdrawal-audit-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const files = [join(folder, "checkpoint.json"), join(folder, "events.json")];
  writeFileSync(files[0], JSON.stringify(anchor));
  writeFileSync(files[1], JSON.stringify(rows));
  if (proof !== undefined) {
    files.push(join(folder, "receipt.json"));
    writeFileSync(files[2], JSON.stringify(proof));
  }
  mutateFiles?.(files);
  const stdout = join(folder, "stdout");
  const stderr = join(folder, "stderr");
  const stdoutFd = openSync(stdout, "w");
  const stderrFd = openSync(stderr, "w");
  try {
    const result = spawnSync(process.execPath, [cli, ...files], { timeout: 5_000, stdio: ["ignore", stdoutFd, stderrFd] });
    assert.ifError(result.error);
    return { status: result.status, stdout: readFileSync(stdout, "utf8"), stderr: readFileSync(stderr, "utf8") };
  } finally {
    closeSync(stderrFd);
    closeSync(stdoutFd);
  }
}

function rejected(result) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr,
    "Withdrawal audit verification failed. Check the trusted checkpoint, event range and optional receipt.\n");
}

test("withdrawal verifier distinguishes independent anchor, receipt and pending events", (t) => {
  const result = run(t, checkpoint(second), events, receipt);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    anchored_through: "2", supplied_through: "3", pending_count: 1,
    receipt: { sequence: "1", principal_id: "operator.old" },
  });
  const zeroEffects = run(t, checkpoint(second), events, {
    approval_digest: second.approval_digest, deleted_ids: [], kept_ids: [],
  });
  assert.equal(zeroEffects.status, 0, zeroEffects.stderr);
  assert.equal(JSON.parse(zeroEffects.stdout).receipt.sequence, "2");
});

test("withdrawal verifier handles the independent empty genesis checkpoint", (t) => {
  const empty = run(t, checkpoint(), []);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), { anchored_through: "0", supplied_through: "0", pending_count: 0 });
  const pending = run(t, checkpoint(), events);
  assert.equal(pending.status, 0, pending.stderr);
  assert.deepEqual(JSON.parse(pending.stdout), { anchored_through: "0", supplied_through: "3", pending_count: 3 });
  rejected(run(t, { ...checkpoint(), event_hash: first.event_hash }, []));
});

test("withdrawal verifier rejects missing, reordered, duplicated or modified ledger entries", (t) => {
  const anchor = checkpoint(second);
  rejected(run(t, anchor, [first]));
  rejected(run(t, anchor, [second, first, third]));
  rejected(run(t, anchor, [first, first, second]));
  rejected(run(t, anchor, [{ ...first, principal_id: "other" }, second, third]));
  rejected(run(t, anchor, [first, second, { ...third, previous_hash: zero }]));
});

test("withdrawal verifier rejects a rewritten chain that still validates internally", (t) => {
  const changedFirst = makeEvent(1, zero, { principal_id: "other" });
  const changedSecond = makeEvent(2, changedFirst.event_hash, { effects: [] });
  const changedThird = makeEvent(3, changedSecond.event_hash);
  rejected(run(t, checkpoint(second), [changedFirst, changedSecond, changedThird]));
  rejected(run(t, { ...checkpoint(second), workspace_id: "other-workspace" }, events));
  rejected(run(t, { ...checkpoint(second), user_id: "other-user" }, events));
});

test("withdrawal verifier rejects unanchored, ambiguous and wrong receipt projections", (t) => {
  const pending = { ...receipt, approval_digest: third.approval_digest };
  rejected(run(t, checkpoint(second), events, pending));
  rejected(run(t, checkpoint(second), events, { ...receipt, deleted_ids: [...receipt.deleted_ids].reverse() }));
  rejected(run(t, checkpoint(second), events, { ...receipt, kept_ids: [firstId] }));
  const repeated = makeEvent(2, first.event_hash, { approval_digest: first.approval_digest });
  rejected(run(t, checkpoint(repeated), [first, repeated], receipt));
});

test("withdrawal verifier rejects unsupported fields and invalid canonical values", (t) => {
  for (const changed of [
    { canary: "private memory text" },
    { sequence: "01" },
    { format_version: 2 },
    { operation: "memory.updated" },
    { occurred_at: "2026-02-31T10:30:00.123Z" },
    { principal_id: "operator\n" },
    { approval_digest: "F".repeat(64) },
    { effects: [[firstId, before, null, 0, 1]] },
    { effects: [[firstId, before, after, 3, 3]] },
    { effects: [[firstId, before, null, 0, 0], [firstId, before, null, 0, 0]] },
  ]) {
    const row = makeEvent(1, zero, changed);
    rejected(run(t, checkpoint(row), [row]));
  }
});

test("withdrawal verifier rejects oversized and malformed files without disclosing input", (t) => {
  rejected(run(t, checkpoint(), Array(1_001).fill(first)));
  rejected(run(t, checkpoint(), [], undefined, ([, file]) => truncateSync(file, 32 * 1024 * 1024 + 1)));
  rejected(run(t, checkpoint(), [], undefined, ([, file]) => writeFileSync(file, Buffer.from([0x22, 0xff, 0x22]))));
  rejected(run(t, checkpoint(), [], undefined, ([, file]) => writeFileSync(file, "synthetic secret canary")));
});
