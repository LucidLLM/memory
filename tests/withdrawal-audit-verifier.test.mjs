import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify as verifySignature } from "node:crypto";
import {
  appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/verify-withdrawal-audit.mjs", import.meta.url));
const signer = fileURLToPath(new URL("../scripts/sign-withdrawal-checkpoint.mjs", import.meta.url));
const bundleCli = fileURLToPath(new URL("../scripts/withdrawal-audit-bundle.mjs", import.meta.url));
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
  return runCommand(folder, cli, files);
}

test("withdrawal verifier accepts content-free hold transitions and expanded history", (t) => {
  const transition = { format_version: 2, operation: "history.hold_set", approval_digest: null, effects: [] };
  const set = makeEvent(1, zero, transition);
  const release = makeEvent(2, set.event_hash, { ...transition, operation: "history.hold_released" });
  const withdrawal = makeEvent(3, release.event_hash, { effects: [[firstId, before, null, 7, 0]] });
  const valid = run(t, checkpoint(withdrawal), [set, release, withdrawal]);
  assert.equal(valid.status, 0, valid.stderr);
  for (const invalid of [{ effects: [[firstId, before]] }, { approval_digest: zero }, { format_version: 1 }]) {
    const event = makeEvent(1, zero, { ...transition, ...invalid });
    rejected(run(t, checkpoint(event), [event]));
  }
});

test("withdrawal verifier requires one content-free erasure effect", (t) => {
  const mutation = { format_version: 2, operation: "memory.erased", approval_digest: null,
    effects: [[firstId, before]] };
  const erase = makeEvent(2, first.event_hash, mutation);
  assert.equal(run(t, checkpoint(erase), [first, erase]).status, 0);
  for (const invalid of [{ format_version: 1 }, { approval_digest: zero }, { effects: [] },
    { effects: [[firstId, before, "synthetic content"]] }, { effects: [[firstId, before], [secondId, after]] }]) {
    const event = makeEvent(1, zero, { ...mutation, ...invalid });
    rejected(run(t, checkpoint(event), [event]));
  }
});

test("withdrawal verifier checks ordered unique predecessor pairs in history prune events", (t) => {
  const mutation = { format_version: 2, operation: "history.pruned", approval_digest: null,
    effects: [[firstId, before], [firstId, after], [secondId, before]] };
  const pruned = makeEvent(2, first.event_hash, mutation);
  const valid = run(t, checkpoint(pruned), [first, pruned], receipt);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).anchored_through, "2");
  for (const invalid of [
    { effects: [] }, { effects: [mutation.effects[0], mutation.effects[0]] },
    { effects: [[firstId, after], [firstId, before]] }, { effects: [[secondId, before], [firstId, before]] },
    { effects: [[firstId, true]] }, { effects: [[firstId, before, "unexpected"]] },
    { effects: [[firstId.toUpperCase(), before]] }, { approval_digest: zero }, { format_version: 1 },
    { effects: Array.from({ length: 101 }, (_, i) => [firstId, `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`]) },
  ]) {
    const event = makeEvent(2, first.event_hash, { ...mutation, ...invalid });
    rejected(run(t, checkpoint(event), [first, event]));
  }
});

function runCommand(folder, command, files) {
  const stdout = join(folder, "stdout");
  const stderr = join(folder, "stderr");
  const stdoutFd = openSync(stdout, "w");
  const stderrFd = openSync(stderr, "w");
  try {
    const result = spawnSync(process.execPath, [command, ...files], {
      cwd: folder, timeout: 5_000, stdio: ["ignore", stdoutFd, stderrFd],
    });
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
    { effects: [[firstId, before, after, 2_147_483_647, 1]] },
    { effects: [[firstId, before, null, 0, 0], [firstId, before, null, 0, 0]] },
  ]) {
    const row = makeEvent(1, zero, changed);
    rejected(run(t, checkpoint(row), [row]));
  }
});

test("withdrawal verifier rejects oversized and malformed files without disclosing input", (t) => {
  rejected(run(t, checkpoint(), Array(1_001).fill(first)));
  rejected(run(t, checkpoint(), [], undefined, ([, file]) => writeFileSync(file, Buffer.from([0x22, 0xff, 0x22]))));
  rejected(run(t, checkpoint(), [], undefined, ([, file]) => writeFileSync(file, "synthetic secret canary")));
});

function signedFixture(t) {
  const folder = mkdtempSync(join(tmpdir(), "withdrawal-checkpoint-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  function key(label, type = "ed25519") {
    const { publicKey, privateKey } = generateKeyPairSync(type, { modulusLength: 2048 });
    const pub = join(folder, label + ".pub.pem");
    const priv = join(folder, label + ".pem");
    writeFileSync(pub, publicKey.export({ type: "spki", format: "pem" }));
    writeFileSync(priv, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const id = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
    return { pub, priv, id, publicKey };
  }
  function writeJson(name, value) {
    const file = join(folder, name + ".json");
    writeFileSync(file, JSON.stringify(value));
    return file;
  }
  function rangeArgs(from) {
    if (from === undefined) return [];
    const [checkpoint, pub] = from;
    const args = ["--from", writeJson("from", checkpoint)];
    if (pub !== undefined) args.push("--from-public-key", pub);
    return args;
  }
  return {
    key,
    writeJson,
    invoke: (command, args) => runCommand(folder, command, args),
    sign: (anchor, rows, priv, from) => runCommand(folder, signer, [
      ...rangeArgs(from), writeJson("head", anchor), writeJson("events", rows), priv,
    ]),
    verify: (anchor, rows, pub, proof, from) => {
      const paths = [...rangeArgs(from), writeJson("anchor", anchor), writeJson("events", rows)];
      if (proof !== undefined) paths.push(writeJson("receipt", proof));
      return runCommand(folder, cli, pub === undefined ? paths : ["--public-key", pub, ...paths]);
    },
  };
}

function accepted(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function signingRejected(result) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr,
    "Withdrawal checkpoint signing failed. Check the scoped checkpoint, complete event range and signing key.\n");
}

function auditBundleFixture(t) {
  const fixture = signedFixture(t);
  function bundle(mode, from, through, input) {
    const start = fixture.writeJson("bundle-start", from[0]);
    const end = fixture.writeJson("bundle-end", through[0]);
    const path = fixture.writeJson("bundle-input", []);
    writeFileSync(path, typeof input === "string" || Buffer.isBuffer(input) ? input : JSON.stringify(input));
    return fixture.invoke(bundleCli, [
      mode, "--from", start,
      ...(from[1] ? ["--from-public-key", from[1]] : []),
      ...(through[1] ? ["--public-key", through[1]] : []),
      end, path,
    ]);
  }
  return { ...fixture, bundle };
}

function bundleRejected(result) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "Audit bundle check failed. Check the independently held checkpoints, keys and complete event range.\n");
}

test("offline audit commands accept a 32 MiB event file and reject one extra byte of valid JSON whitespace", (t) => {
  const { writeJson, invoke } = signedFixture(t);
  const start = writeJson("start", checkpoint());
  const end = writeJson("end", checkpoint(first));
  const file = writeJson("events", [first]);
  const verify = () => invoke(cli, [end, file]);
  const create = () => invoke(bundleCli, ["create", "--from", start, end, file]);
  const proof = verify();
  const bundle = create();
  assert.equal(accepted(proof).anchored_through, "1");
  assert.deepEqual(accepted(bundle).events, [first]);

  // The scope contains multibyte characters. Pad the file in bytes without changing the event.
  const limit = 32 * 1024 * 1024;
  const spaces = Buffer.alloc(1024 * 1024, " ");
  const size = statSync(file).size;
  assert.ok(size > JSON.stringify([first]).length);
  for (let remaining = limit - size; remaining > 0; remaining -= spaces.length) {
    appendFileSync(file, spaces.subarray(0, remaining));
  }
  assert.equal(statSync(file).size, limit);
  assert.deepEqual(verify(), proof);
  assert.deepEqual(create(), bundle);

  appendFileSync(file, " ");
  assert.equal(statSync(file).size, limit + 1);
  rejected(verify());
  bundleRejected(create());
});

test("offline audit bundle reports the exact anchored range and timestamp extrema", (t) => {
  const { bundle } = auditBundleFixture(t);
  const created = makeEvent(2, first.event_hash, {
    format_version: 2, operation: "memory.created", approval_digest: null, effects: [[secondId, secondId]],
    occurred_at: "2026-12-10T10:30:01.000Z",
  });
  const withdrawn = makeEvent(3, created.event_hash, {
    occurred_at: "2026-12-10T10:30:00.000Z", effects: [],
  });
  const start = [checkpoint(first)];
  const end = [checkpoint(withdrawn)];
  const rows = [created, withdrawn];
  const exported = bundle("create", start, end, rows);
  const { format_version, events: exportedEvents, ...metadata } = accepted(exported);
  assert.equal(format_version, 1);
  assert.deepEqual(exportedEvents, rows);
  assert.deepEqual(metadata, {
    scope,
    sequence_range: {
      from_exclusive: "1", through_inclusive: "3", start_event_hash: first.event_hash, end_event_hash: withdrawn.event_hash,
    },
    time_range: { earliest: withdrawn.occurred_at, latest: created.occurred_at },
    coverage: {
      event_count: 2, anchored_through: "3", gaps_in_range: [], omitted_prefix_count: "1", after_range: "unverified",
    },
  });
  assert.equal(bundle("create", start, end, rows.map((row) => Object.fromEntries(Object.entries(row).reverse()))).stdout,
    exported.stdout);
  assert.deepEqual(accepted(bundle("verify", start, end, exported.stdout)), metadata);
  assert.equal(accepted(bundle("create", [checkpoint()], [checkpoint(first)], [first])).coverage.omitted_prefix_count, "0");
  assert.equal(accepted(bundle("verify", [checkpoint()], [checkpoint(first)],
    bundle("create", [checkpoint()], [checkpoint(first)], [first]).stdout)).coverage.event_count, 1);
});

test("offline audit bundle rejects modified bytes, gaps, extra fields and different scope", (t) => {
  const { bundle } = auditBundleFixture(t);
  const start = [checkpoint()];
  const end = [checkpoint(second)];
  const exported = bundle("create", start, end, [first, second]);
  const data = accepted(exported);
  for (const corrupted of [
    exported.stdout.trim(), "\uFEFF" + exported.stdout,
    exported.stdout.replace('"format_version":1', '"format_version":1,"format_version":1'),
    exported.stdout.replace('"event_count":2', '"event_count":1'),
    exported.stdout.replace(first.event_hash, zero),
    JSON.stringify({ ...data, events: [second, first] }) + "\n",
    JSON.stringify({ ...data, events: [second] }) + "\n",
    JSON.stringify({ ...data, events: [first, first] }) + "\n",
    JSON.stringify({ ...data, events: [...data.events, third] }) + "\n",
    JSON.stringify({ ...data, query: "synthetic query canary" }) + "\n",
    Buffer.from([0x22, 0xff, 0x22]),
  ]) bundleRejected(bundle("verify", start, end, corrupted));
  for (const changed of [{ workspace_id: "other" }, { user_id: "other" }]) {
    bundleRejected(bundle("create", [{ ...start[0], ...changed }], [{ ...end[0], ...changed }], [first, second]));
    bundleRejected(bundle("verify", start, [{ ...end[0], ...changed }], exported.stdout));
  }
  bundleRejected(bundle("create", start, end, [first, second, third]));
  bundleRejected(bundle("create", start, end, [first, { ...second, content: "synthetic content canary" }]));
  bundleRejected(bundle("create", end, end, []));
});

test("offline audit bundle reuses independently signed checkpoints across key rotation", (t) => {
  const { bundle, key, sign } = auditBundleFixture(t);
  const oldKey = key("old");
  const newKey = key("new");
  const start = [accepted(sign(checkpoint(first), [first], oldKey.priv)), oldKey.pub];
  const end = [accepted(sign(checkpoint(second), [second], newKey.priv, start)), newKey.pub];
  const exported = bundle("create", start, end, [second]);
  assert.equal(accepted(exported).coverage.anchored_through, "2");
  assert.equal(accepted(bundle("verify", start, end, exported.stdout)).sequence_range.from_exclusive, "1");
  assert.equal(accepted(bundle("verify", [checkpoint(first)], end, exported.stdout)).coverage.event_count, 1);
  const tampered = { ...end[0], signature: (end[0].signature[0] === "A" ? "B" : "A") + end[0].signature.slice(1) };
  bundleRejected(bundle("verify", start, [tampered, newKey.pub], exported.stdout));
  bundleRejected(bundle("verify", start, [end[0], oldKey.pub], exported.stdout));
  bundleRejected(bundle("verify", [start[0]], end, exported.stdout));
});

test("signed withdrawal checkpoints preserve the prior boundary through outage and key rotation", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const older = key("older");
  const newer = key("newer");
  const firstAnchor = accepted(sign(checkpoint(first), [first], older.priv));
  const existing = accepted(verify(firstAnchor, events, older.pub, receipt));
  assert.deepEqual(existing, {
    anchored_through: "1", supplied_through: "3", pending_count: 2, ...scope,
    key_id: older.id, signed_at: firstAnchor.signed_at,
    receipt: { sequence: "1", principal_id: "operator.old" },
  });
  const pendingReceipt = { approval_digest: second.approval_digest, deleted_ids: [], kept_ids: [] };
  rejected(verify(firstAnchor, events, older.pub, pendingReceipt));
  signingRejected(sign(checkpoint(third), events, newer.priv + ".unavailable"));
  assert.equal(accepted(verify(firstAnchor, events, older.pub)).pending_count, 2);

  const recovered = accepted(sign(checkpoint(third), events, newer.priv));
  const actual = accepted(verify(recovered, events, newer.pub, pendingReceipt));
  assert.equal(actual.anchored_through, "3");
  assert.equal(actual.pending_count, 0);
  assert.equal(actual.receipt.sequence, "2");
  assert.equal(actual.key_id, newer.id);
  rejected(verify(firstAnchor, events, newer.pub));
  rejected(verify(recovered, events, older.pub));
  assert.equal(accepted(verify(firstAnchor, events, older.pub)).anchored_through, "1");

  const message = Buffer.from(JSON.stringify([
    "lucid-memory-withdrawal-checkpoint", 1, newer.id, recovered.signed_at, scope.workspace_id,
    scope.user_id, third.sequence, third.event_hash,
  ]));
  assert.equal(verifySignature(null, message, newer.publicKey, Buffer.from(recovered.signature, "base64url")), true);
});

test("mixed mutation ranges continue old signed anchors and preserve withdrawal receipt proofs", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const older = key("older");
  const newer = key("newer");
  const firstAnchor = accepted(sign(checkpoint(first), [first], older.priv));
  const create = makeEvent(2, first.event_hash, {
    format_version: 2, operation: "memory.created", approval_digest: null, effects: [[secondId, secondId]],
  });
  const withdrawal = makeEvent(3, create.event_hash, { effects: [] });
  const suffix = [create, withdrawal];
  const mixed = [first, ...suffix];
  const start = [firstAnchor, older.pub];
  const end = accepted(sign(checkpoint(withdrawal), suffix, newer.priv, start));
  assert.equal(end.version, firstAnchor.version);
  assert.deepEqual(accepted(verify(end, suffix, newer.pub, {
    approval_digest: withdrawal.approval_digest, deleted_ids: [], kept_ids: [],
  }, start)).receipt, { sequence: "3", principal_id: "operator.old" });
  assert.deepEqual(accepted(verify(end, mixed, newer.pub, receipt)).receipt,
    { sequence: "1", principal_id: "operator.old" });
  assert.equal(accepted(verify(firstAnchor, mixed, older.pub, receipt)).pending_count, 2);
  assert.equal(accepted(verify(firstAnchor, [first], older.pub, receipt)).anchored_through, "1");
  assert.equal(accepted(verify(checkpoint(create), [create], undefined, undefined, [checkpoint(first)])).anchored_through, "2");

  for (const invalid of [
    { format_version: 1 },
    { operation: "evidence.withdrawn" },
    { approval_digest: first.approval_digest },
    { effects: [] },
    { effects: [[secondId, firstId]] },
    { effects: [[secondId, secondId, secondId]] },
    { effects: [[secondId, secondId], [secondId, secondId]] },
    { effects: [["not-a-uuid", "not-a-uuid"]] },
  ]) {
    const event = makeEvent(2, first.event_hash, {
      format_version: 2, operation: "memory.created", approval_digest: null, effects: [[secondId, secondId]], ...invalid,
    });
    rejected(verify(checkpoint(event), [first, event]));
  }
  rejected(verify(end, mixed, newer.pub, { approval_digest: null, deleted_ids: [], kept_ids: [secondId] }));
  rejected(verify(end, [first, withdrawal], newer.pub));
});

test("guarded edit evidence continues a signed mixed checkpoint and rejects malformed transitions", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const previous = key("previous");
  const current = key("current");
  const create = makeEvent(2, first.event_hash, {
    format_version: 2, operation: "memory.created", approval_digest: null, effects: [[thirdId, thirdId]],
  });
  const transition = {
    format_version: 2, operation: "memory.patched", approval_digest: null, effects: [[thirdId, thirdId, after]],
  };
  const edit = makeEvent(3, create.event_hash, transition);
  const oldAnchor = accepted(sign(checkpoint(create), [first, create], previous.priv));
  const start = [oldAnchor, previous.pub];
  const newAnchor = accepted(sign(checkpoint(edit), [edit], current.priv, start));
  assert.equal(accepted(verify(newAnchor, [edit], current.pub, undefined, start)).anchored_through, "3");
  assert.equal(accepted(verify(oldAnchor, [first, create, edit], previous.pub)).pending_count, 1);
  assert.deepEqual(accepted(verify(newAnchor, [first, create, edit], current.pub, receipt)).receipt,
    { sequence: "1", principal_id: "operator.old" });

  for (const invalid of [
    { format_version: 1 },
    { approval_digest: first.approval_digest },
    { effects: { 0: [thirdId, thirdId, after] } },
    { effects: [] },
    { effects: [[thirdId, thirdId, after], [thirdId, after, before]] },
    { effects: [{ 0: thirdId, 1: thirdId, 2: after }] },
    { effects: [[thirdId, thirdId]] },
    { effects: [[thirdId, thirdId, after, "reason"]] },
    { effects: [[null, thirdId, after]] },
    { effects: [[thirdId, thirdId.toUpperCase(), after]] },
    { effects: [[thirdId, thirdId, null]] },
    { effects: [[thirdId, thirdId, thirdId]] },
  ]) {
    const malformed = makeEvent(3, create.event_hash, { ...transition, ...invalid });
    rejected(verify(checkpoint(malformed), [first, create, malformed]));
  }
  const replaced = makeEvent(3, create.event_hash, { ...transition, effects: [[thirdId, thirdId, before]] });
  rejected(verify(newAnchor, [replaced], current.pub, undefined, start));
});

test("direct delete evidence preserves earlier signed anchors and rejects malformed effects", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const trusted = key("trusted");
  const anchor = accepted(sign(checkpoint(first), [first], trusted.priv));
  const deletion = {
    format_version: 2, operation: "memory.deleted", approval_digest: null, effects: [[secondId, after]],
  };
  const deleted = makeEvent(2, first.event_hash, deletion);
  const start = [anchor, trusted.pub];
  const next = accepted(sign(checkpoint(deleted), [deleted], trusted.priv, start));
  assert.equal(accepted(verify(next, [deleted], trusted.pub, undefined, start)).anchored_through, "2");
  assert.equal(accepted(verify(anchor, [first, deleted], trusted.pub, receipt)).pending_count, 1);
  assert.deepEqual(accepted(verify(next, [first, deleted], trusted.pub, receipt)).receipt,
    { sequence: "1", principal_id: "operator.old" });

  for (const invalid of [
    { format_version: 1 },
    { approval_digest: first.approval_digest },
    { effects: [] },
    { effects: [[secondId]] },
    { effects: [[secondId, after, null]] },
    { effects: [[secondId, after], [secondId, after]] },
    { effects: [{ 0: secondId, 1: after }] },
    { effects: [[secondId.toUpperCase(), after]] },
    { effects: [[secondId, after.toUpperCase()]] },
    { effects: [[secondId, null]] },
  ]) {
    const malformed = makeEvent(2, first.event_hash, { ...deletion, ...invalid });
    rejected(verify(checkpoint(malformed), [first, malformed]));
  }
  const forged = makeEvent(2, first.event_hash, { ...deletion, effects: [[secondId, secondId]] });
  rejected(verify(next, [forged], trusted.pub, undefined, start));
});

test("semantic indexing evidence extends a signed checkpoint without disclosing provider data", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const trusted = key("trusted");
  const anchor = accepted(sign(checkpoint(first), [first], trusted.priv));
  const projection = {
    format_version: 2, operation: "memory.indexed", approval_digest: null, effects: [[secondId, after]],
  };
  const indexed = makeEvent(2, first.event_hash, projection);
  const laterProjection = makeEvent(3, indexed.event_hash, projection);
  const start = [anchor, trusted.pub];
  const next = accepted(sign(checkpoint(laterProjection), [indexed, laterProjection], trusted.priv, start));
  assert.equal(accepted(verify(next, [indexed, laterProjection], trusted.pub, undefined, start)).anchored_through, "3");
  assert.equal(accepted(verify(anchor, [first, indexed, laterProjection], trusted.pub, receipt)).pending_count, 2);

  for (const invalid of [
    { format_version: 1 },
    { approval_digest: first.approval_digest },
    { effects: [] },
    { effects: [[secondId, after], [secondId, after]] },
    { effects: [[secondId, after.toUpperCase()]] },
    { effects: [[secondId, null]] },
    { effects: [[secondId, after, [1, 0]]] },
    { effects: [[secondId, after, "fixture-model"]] },
  ]) {
    const malformed = makeEvent(2, first.event_hash, { ...projection, ...invalid });
    rejected(verify(checkpoint(malformed), [first, malformed]));
  }
  const forged = makeEvent(2, first.event_hash, { ...projection, effects: [[secondId, secondId]] });
  rejected(verify(next, [forged, laterProjection], trusted.pub, undefined, start));
});

test("consolidation decisions extend a signed checkpoint with role-ordered revision effects", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const trusted = key("trusted");
  const anchor = accepted(sign(checkpoint(first), [first], trusted.priv));
  const rejectedDecision = {
    format_version: 2, operation: "consolidation.rejected", approval_digest: null,
    effects: [[thirdId, before, before], [secondId, after, after]],
  };
  const approvedDecision = {
    ...rejectedDecision, operation: "consolidation.applied",
    effects: [[thirdId, before, after], [secondId, after, null]],
  };
  const rejectedEvent = makeEvent(2, first.event_hash, rejectedDecision);
  const approvedEvent = makeEvent(3, rejectedEvent.event_hash, approvedDecision);
  const start = [anchor, trusted.pub];
  const next = accepted(sign(checkpoint(approvedEvent), [rejectedEvent, approvedEvent], trusted.priv, start));
  assert.equal(accepted(verify(next, [rejectedEvent, approvedEvent], trusted.pub, undefined, start)).anchored_through, "3");
  assert.equal(accepted(verify(anchor, [first, rejectedEvent, approvedEvent], trusted.pub, receipt)).pending_count, 2);
  assert.deepEqual(accepted(verify(next, [first, rejectedEvent, approvedEvent], trusted.pub, receipt)).receipt,
    { sequence: "1", principal_id: "operator.old" });

  for (const invalid of [
    { format_version: 1 },
    { approval_digest: first.approval_digest },
    { effects: [] },
    { effects: [...approvedDecision.effects, [firstId, before, null]] },
    { effects: [{ 0: thirdId, 1: before, 2: after }, [secondId, after, null]] },
    { effects: [[thirdId, before, after], [secondId, after, null, "source"]] },
    { effects: [[thirdId, before, after], [thirdId, after, null]] },
    { effects: [[thirdId.toUpperCase(), before, after], [secondId, after, null]] },
    { effects: [[thirdId, before, after], [secondId.toUpperCase(), after, null]] },
    { effects: [[thirdId, null, after], [secondId, after, null]] },
    { effects: [[thirdId, before, after], [secondId, null, null]] },
    { effects: [[thirdId, before, null], [secondId, after, null]] },
    { effects: [[thirdId, before, before], [secondId, after, null]] },
    { effects: [[thirdId, before, after], [secondId, after, "null"]] },
    { ...rejectedDecision, effects: [[thirdId, before, after], [secondId, after, after]] },
    { ...rejectedDecision, effects: [[thirdId, before, before], [secondId, after, null]] },
  ]) {
    const malformed = makeEvent(3, rejectedEvent.event_hash, { ...approvedDecision, ...invalid });
    rejected(verify(checkpoint(malformed), [first, rejectedEvent, malformed]));
  }
  const forged = makeEvent(3, rejectedEvent.event_hash, { ...approvedDecision, effects: [[thirdId, before, after], [firstId, after, null]] });
  rejected(verify(next, [rejectedEvent, forged], trusted.pub, undefined, start));
});

test("retention batches bind one to 100 ordered reviewed revisions in a signed checkpoint", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const trusted = key("trusted");
  const anchor = accepted(sign(checkpoint(first), [first], trusted.priv));
  const effects = Array.from({ length: 100 }, (_, index) => [
    `aaaaaaaa-0000-4000-8000-${String(index).padStart(12, "0")}`, after,
  ]);
  const retention = { format_version: 2, operation: "retention.applied", approval_digest: null, effects: [[firstId, before]] };
  const single = makeEvent(2, first.event_hash, retention);
  const batch = makeEvent(3, single.event_hash, { ...retention, effects });
  const start = [anchor, trusted.pub];
  const next = accepted(sign(checkpoint(batch), [single, batch], trusted.priv, start));
  assert.equal(accepted(verify(next, [single, batch], trusted.pub, undefined, start)).anchored_through, "3");
  assert.equal(accepted(verify(anchor, [first, single, batch], trusted.pub, receipt)).pending_count, 2);

  for (const invalid of [
    { format_version: 1 },
    { approval_digest: first.approval_digest },
    { effects: {} },
    { effects: [] },
    { effects: [...effects, [thirdId, after]] },
    { effects: [[firstId, before], [firstId, after]] },
    { effects: [[secondId, after], [firstId, before]] },
    { effects: [[firstId, before, "selector"]] },
    { effects: [{ 0: firstId, 1: before }] },
    { effects: [[firstId.toUpperCase(), before]] },
    { effects: [[firstId, before.toUpperCase()]] },
    { effects: [[firstId, null]] },
  ]) {
    const malformed = makeEvent(3, single.event_hash, { ...retention, ...invalid });
    rejected(verify(checkpoint(malformed), [first, single, malformed]));
  }
  const forged = makeEvent(3, single.event_hash, { ...retention, effects: [[firstId, after]] });
  rejected(verify(next, [single, forged], trusted.pub, undefined, start));
});

test("signed withdrawal verification rejects tampering, untrusted keys and mode switching", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const trusted = key("trusted");
  const foreign = key("foreign");
  const signed = accepted(sign(checkpoint(second), events.slice(0, 2), trusted.priv));
  const foreignSigned = accepted(sign(checkpoint(second), events.slice(0, 2), foreign.priv));
  for (const tampered of [
    { ...signed, checkpoint: checkpoint(first) },
    { ...signed, checkpoint: { ...signed.checkpoint, user_id: "somebody else" } },
    { ...signed, checkpoint: { ...signed.checkpoint, event_hash: zero } },
    { ...signed, key_id: foreign.id },
    { ...signed, signed_at: "2000-01-01T12:00:00.000Z" },
    { ...signed, signature: signed.signature + "=" },
    { ...signed, signature: "a".repeat(86) },
    { ...signed, version: 2 },
    { ...signed, public_key: readFileSync(foreign.pub, "utf8") },
    foreignSigned,
    signed.checkpoint,
  ]) rejected(verify(tampered, events, trusted.pub));
  rejected(verify(signed, events, trusted.priv));
  rejected(verify(signed, events));
  rejected(verify(signed, [first], trusted.pub));
  rejected(verify(signed, [second, first], trusted.pub));
  assert.equal(accepted(verify(signed.checkpoint, events)).anchored_through, "2");
});

test("checkpoint signer requires a complete valid scoped chain and a bounded Ed25519 PKCS#8 key", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const trusted = key("trusted");
  const rsa = key("wrong-algorithm", "rsa");
  signingRejected(sign(checkpoint(first), events, trusted.priv));
  signingRejected(sign(checkpoint(third), [first, third], trusted.priv));
  signingRejected(sign(checkpoint(third), [first, { ...second, principal_id: "other" }, third], trusted.priv));
  signingRejected(sign({ ...checkpoint(third), workspace_id: "other" }, events, trusted.priv));
  signingRejected(sign(checkpoint(), [], rsa.priv));
  signingRejected(sign(checkpoint(), [], trusted.pub));
  const crlf = readFileSync(trusted.pub, "utf8").replaceAll("\n", "\r\n");
  writeFileSync(trusted.pub, crlf);
  const empty = accepted(sign(checkpoint(), [], trusted.priv));
  assert.equal(accepted(verify(empty, [], trusted.pub)).anchored_through, "0");
  const longScope = { ...checkpoint(), workspace_id: "w".repeat(16_240) };
  assert.ok(Buffer.byteLength(JSON.stringify(longScope)) < 16 * 1024);
  const longAnchor = accepted(sign(longScope, [], trusted.priv));
  assert.ok(Buffer.byteLength(JSON.stringify(longAnchor)) > 16 * 1024);
  assert.equal(accepted(verify(longAnchor, [], trusted.pub)).workspace_id, longScope.workspace_id);
  rejected(verify(empty, [], rsa.pub));
  const exported = readFileSync(trusted.priv, "utf8");
  writeFileSync(trusted.priv, exported + exported);
  signingRejected(sign(checkpoint(), [], trusted.priv));
  truncateSync(trusted.priv, 16_385);
  signingRejected(sign(checkpoint(), [], trusted.priv));
  truncateSync(trusted.pub, 16_385);
  rejected(verify(empty, [], trusted.pub));
});

test("bounded checkpoints extend a 1,000-event chain and preserve archived receipt proofs across rotation", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const older = key("older");
  const newer = key("newer");
  const prefix = [first];
  for (let seq = 2; seq <= 1_000; seq++) {
    prefix.push(makeEvent(seq, prefix.at(-1).event_hash, { effects: [] }));
  }
  const oldAnchor = accepted(sign(checkpoint(prefix.at(-1)), prefix, older.priv));
  const from = [oldAnchor, older.pub];
  const added = makeEvent(1_001, prefix.at(-1).event_hash);
  const anchored = makeEvent(1_002, added.event_hash, { effects: [], principal_id: "operator.new" });
  const pending = makeEvent(1_003, anchored.event_hash, { effects: [] });
  const range = [added, anchored];
  const withPending = [...range, pending];
  const recentReceipt = { ...receipt, approval_digest: added.approval_digest };
  signingRejected(sign(checkpoint(anchored), withPending, newer.priv, from));
  signingRejected(sign(checkpoint(anchored), range, newer.priv + ".unavailable", from));
  assert.equal(accepted(verify(oldAnchor, prefix, older.pub, receipt)).receipt.sequence, "1");
  const newAnchor = accepted(sign(checkpoint(anchored), range, newer.priv, from));
  assert.deepEqual(accepted(verify(newAnchor, withPending, newer.pub, recentReceipt, from)), {
    from_exclusive: "1000", anchored_through: "1002", supplied_through: "1003", pending_count: 1,
    ...scope, key_id: newer.id, signed_at: newAnchor.signed_at,
    receipt: { sequence: "1001", principal_id: "operator.old" },
  });
  const emptyReceipt = { approval_digest: anchored.approval_digest, deleted_ids: [], kept_ids: [] };
  assert.equal(accepted(verify(newAnchor, withPending, newer.pub, emptyReceipt, from)).receipt.sequence, "1002");
  rejected(verify(newAnchor, withPending, newer.pub, { ...emptyReceipt, approval_digest: pending.approval_digest }, from));
  rejected(verify(newAnchor, withPending, newer.pub, receipt, from));
  rejected(verify(newAnchor, withPending, newer.pub, recentReceipt));
  rejected(verify(newAnchor, withPending, older.pub, recentReceipt, from));
  rejected(verify(newAnchor, withPending, newer.pub, recentReceipt, [oldAnchor, newer.pub]));
  rejected(verify(newAnchor, withPending, newer.pub, recentReceipt, [oldAnchor]));
  signingRejected(sign(checkpoint(anchored), range, newer.priv, [oldAnchor]));
  signingRejected(sign(checkpoint(anchored), range, newer.priv, [oldAnchor, newer.pub]));
  signingRejected(sign(checkpoint(anchored), range, newer.priv, [oldAnchor.checkpoint, older.pub]));
  rejected(verify(oldAnchor, [...prefix, added], older.pub));
});

test("genesis commands still accept dash-prefixed relative checkpoint, event and key paths", (t) => {
  const { key, writeJson, invoke } = signedFixture(t);
  const current = key("-key");
  writeJson("-checkpoint", checkpoint(first));
  writeJson("-events", [first]);
  const signed = accepted(invoke(signer, ["-checkpoint.json", "-events.json", "-key.pem"]));
  writeJson("-signed", signed);
  assert.equal(accepted(invoke(cli, ["-checkpoint.json", "-events.json"])).anchored_through, "1");
  const proof = accepted(invoke(cli, ["--public-key", "-key.pub.pem", "-signed.json", "-events.json"]));
  assert.equal(proof.key_id, current.id);
  assert.equal(proof.anchored_through, "1");
});

test("continuation commands reject orphaned, duplicate and empty flags", (t) => {
  const { invoke } = signedFixture(t);
  for (const [command, paths] of [[signer, ["candidate.json", "events.json", "private.pem"]],
    [cli, ["end.json", "events.json"]]]) {
    for (const flags of [["--from-public-key", "old.pem"], ["--from", ""], ["--from="],
      ["--from", "old.json", "--from=alternate.json"], ["--from", "old.json", "--from-public-key="],
      ["--from", "old.json", "--from-public-key", "old.pem", "--from-public-key=alternate.pem"]]) {
      const result = invoke(command, [...flags, ...paths]);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^Usage:/);
    }
  }
  const duplicateEndKey = invoke(cli, ["--from", "old.json", "--public-key", "end.pem", "--public-key=alternate.pem",
    "end.json", "events.json"]);
  assert.equal(duplicateEndKey.status, 1);
  assert.equal(duplicateEndKey.stdout, "");
  assert.match(duplicateEndKey.stderr, /^Usage:/);
});

test("bounded verifier and signer reject empty, malformed, disconnected and wrong-scope windows", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const current = key("current");
  const from = [checkpoint(first)];
  const end = checkpoint(third);
  const rows = [second, third];
  const signedEnd = accepted(sign(end, rows, current.priv, from));
  assert.equal(accepted(verify(signedEnd, rows, current.pub, undefined, from)).from_exclusive, "1");
  for (const wrongRows of [[], [second], [third], [third, second], [second, second],
    [{ ...second, principal_id: "synthetic.changed" }, third], Array(1_001).fill(second)]) {
    rejected(verify(end, wrongRows, undefined, undefined, from));
    signingRejected(sign(end, wrongRows, current.priv, from));
  }
  for (const wrongFrom of [checkpoint(third), { ...checkpoint(first), sequence: "01" },
    { ...checkpoint(first), event_hash: zero }, { ...checkpoint(), event_hash: first.event_hash },
    { ...checkpoint(first), workspace_id: "synthetic-other-workspace" },
    { ...checkpoint(first), user_id: "synthetic-other-user" }]) {
    rejected(verify(signedEnd, rows, current.pub, undefined, [wrongFrom]));
    signingRejected(sign(end, rows, current.priv, [wrongFrom]));
  }
  rejected(verify(checkpoint(first), [], undefined, undefined, from));
  rejected(verify(end, rows, undefined, undefined, [null]));
  rejected(verify(end, rows, undefined, undefined, [{ ...checkpoint(first), sequence: "2" }]));
});

test("bounded verifier and signer preserve exact bigint sequences and reject overflow", (t) => {
  const { key, sign, verify } = signedFixture(t);
  const current = key("current");
  const from = [{ ...checkpoint(first), sequence: "9223372036854775805" }];
  const firstRow = makeEvent("9223372036854775806", from[0].event_hash);
  const lastRow = makeEvent("9223372036854775807", firstRow.event_hash);
  const overflow = makeEvent("9223372036854775808", lastRow.event_hash);
  const range = [firstRow, lastRow];
  const end = checkpoint(lastRow);
  const signedEnd = accepted(sign(end, range, current.priv, from));
  const lastReceipt = { ...receipt, approval_digest: lastRow.approval_digest };
  assert.deepEqual(accepted(verify(signedEnd, range, current.pub, lastReceipt, from)).receipt, {
    sequence: "9223372036854775807", principal_id: "operator.old",
  });
  rejected(verify(signedEnd, [...range, overflow], current.pub, undefined, from));
  rejected(verify(checkpoint(overflow), [...range, overflow], undefined, undefined, from));
  signingRejected(sign(checkpoint(overflow), [...range, overflow], current.priv, from));
  rejected(verify(end, range, undefined, undefined, [checkpoint(overflow)]));
});
