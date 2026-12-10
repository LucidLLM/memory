import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/verify-withdrawal-audit.mjs", import.meta.url));
const signer = fileURLToPath(new URL("../scripts/sign-withdrawal-checkpoint.mjs", import.meta.url));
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

function runCommand(folder, command, files) {
  const stdout = join(folder, "stdout");
  const stderr = join(folder, "stderr");
  const stdoutFd = openSync(stdout, "w");
  const stderrFd = openSync(stderr, "w");
  try {
    const result = spawnSync(process.execPath, [command, ...files], { timeout: 5_000, stdio: ["ignore", stdoutFd, stderrFd] });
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
  return {
    key,
    sign: (anchor, rows, priv) => runCommand(folder, signer, [
      writeJson("head", anchor), writeJson("events", rows), priv,
    ]),
    verify: (anchor, rows, pub, proof) => {
      const paths = [writeJson("anchor", anchor), writeJson("events", rows)];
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
