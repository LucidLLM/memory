import { createHash, createPrivateKey, createPublicKey, sign, verify as verifySignature } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { parseArgs } from "node:util";

const maxEvents = 1_000;
const maxEffects = 100;
export const maxEventBytes = 32 * 1024 * 1024;
export const maxSmallFileBytes = 16 * 1024;
export const maxSignedCheckpointBytes = 17 * 1024;
const genesisHash = "0".repeat(64);
const hash = /^[0-9a-f]{64}(?![\s\S])/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\s\S])/;
const principal = /^[A-Za-z0-9._~-]{1,128}(?![\s\S])/;
const sequence = /^(?:0|[1-9][0-9]{0,18})(?![\s\S])/;
const maxSequence = 9_223_372_036_854_775_807n;
const timestamp = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z(?![\s\S])/;
const checkpointFields = ["workspace_id", "user_id", "sequence", "event_hash"];
const eventFields = [
  ...checkpointFields, "format_version", "operation", "occurred_at", "principal_id", "approval_digest",
  "effects", "previous_hash",
];

function requireAudit(condition) {
  if (!condition) throw new Error("Invalid withdrawal audit evidence.");
}

function readFile(path, maxBytes) {
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(file);
    const { size } = stats;
    requireAudit(stats.isFile() && size <= maxBytes);
    const bytes = Buffer.alloc(size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(file, bytes, length, bytes.length - length);
      if (read === 0) break;
      length += read;
    }
    requireAudit(length === size);
    return bytes.subarray(0, length);
  } finally {
    closeSync(file);
  }
}

export function readJson(path, maxBytes) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFile(path, maxBytes)));
}

export function parseAuditArgs(args, options = {}) {
  // The genesis commands treated their path arguments literally, even when a path started with a dash.
  if (!args.some((value) => /^--from(?:-public-key)?(?:=|$)/.test(value))) {
    const [flag, publicKey, ...positionals] = args;
    if (options["public-key"] && flag === "--public-key") {
      return publicKey ? { values: { "public-key": publicKey }, positionals } : { values: {}, positionals: [] };
    }
    return { values: {}, positionals: args };
  }
  try {
    const { values, positionals, tokens } = parseArgs({
      args, options: { from: { type: "string" }, "from-public-key": { type: "string" }, ...options },
      allowPositionals: true, tokens: true,
    });
    const flags = tokens.filter((token) => token.kind === "option").map((token) => token.name);
    if (new Set(flags).size === flags.length && flags.every((name) => values[name]) &&
        (!values["from-public-key"] || values.from)) return { values, positionals };
  } catch {
    // Treat invalid command-line options as a usage error.
  }
  return { values: {}, positionals: [] };
}

function exactFields(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function matches(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function storageString(value) {
  return typeof value === "string" && value.length > 0 && value.isWellFormed() && !value.includes("\0");
}

function validUser(value) {
  return storageString(value) && value === value.trim() && Buffer.byteLength(value) <= 256 && !/\p{Cc}/u.test(value);
}

function validTime(value) {
  return matches(value, timestamp) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validEffect(effect) {
  if (!Array.isArray(effect) || effect.length !== 5) return false;
  const [id, reviewed, resulting, removed, updated] = effect;
  return matches(id, uuid) && matches(reviewed, uuid) && (resulting === null || matches(resulting, uuid)) &&
    Number.isInteger(removed) && removed >= 0 && Number.isInteger(updated) && updated >= 0 &&
    removed + updated <= 2_147_483_647 && (resulting !== null || updated === 0);
}

function validEffects(effects) {
  return Array.isArray(effects) && effects.length <= maxEffects &&
    effects.every((effect, index) => validEffect(effect) && (index === 0 || effects[index - 1][0] < effect[0]));
}

function validRevisionPair(effect) {
  return Array.isArray(effect) && effect.length === 2 && matches(effect[0], uuid) && matches(effect[1], uuid);
}

function validSingleRevisionEffect(effects, operation) {
  return Array.isArray(effects) && effects.length === 1 && validRevisionPair(effects[0]) &&
    (operation !== "memory.created" || effects[0][0] === effects[0][1]);
}

function validPatchEffect(effects) {
  if (!Array.isArray(effects) || effects.length !== 1 || !Array.isArray(effects[0]) || effects[0].length !== 3) return false;
  const [id, previous, resulting] = effects[0];
  return matches(id, uuid) && matches(previous, uuid) && matches(resulting, uuid) && previous !== resulting;
}

function validConsolidationEffects(effects, operation) {
  if (!Array.isArray(effects) || effects.length !== 2 ||
      !effects.every((effect) => Array.isArray(effect) && effect.length === 3)) return false;
  const [[keep, reviewedKeep, resultingKeep], [remove, reviewedRemove, resultingRemove]] = effects;
  if (!matches(keep, uuid) || !matches(remove, uuid) || keep === remove ||
      !matches(reviewedKeep, uuid) || !matches(reviewedRemove, uuid)) return false;
  return operation === "consolidation.applied"
    ? matches(resultingKeep, uuid) && resultingKeep !== reviewedKeep && resultingRemove === null
    : resultingKeep === reviewedKeep && resultingRemove === reviewedRemove;
}

function validMutation(format, operation, digest, effects) {
  if (format === 1 && operation === "evidence.withdrawn") return matches(digest, hash) && validEffects(effects);
  if (format !== 2 || digest !== null) return false;
  if (operation === "history.hold_set" || operation === "history.hold_released") {
    return Array.isArray(effects) && effects.length === 0;
  }
  if (operation === "memory.created" || operation === "memory.deleted" || operation === "memory.erased" || operation === "memory.indexed") {
    return validSingleRevisionEffect(effects, operation);
  }
  if (operation === "consolidation.applied" || operation === "consolidation.rejected") {
    return validConsolidationEffects(effects, operation);
  }
  if (operation === "history.pruned") {
    return Array.isArray(effects) && effects.length > 0 && effects.length <= maxEffects &&
      effects.every((effect, index) => {
        if (!validRevisionPair(effect)) return false;
        if (index === 0) return true;
        const [previousId, previousRevision] = effects[index - 1];
        const [id, revision] = effect;
        return previousId < id || (previousId === id && previousRevision < revision);
      });
  }
  if (operation === "retention.applied") {
    return Array.isArray(effects) && effects.length > 0 && effects.length <= maxEffects &&
      effects.every((effect, index) => validRevisionPair(effect) && (index === 0 || effects[index - 1][0] < effect[0]));
  }
  return operation === "memory.patched" && validPatchEffect(effects);
}

function verifyEvent(event, checkpoint, expectedSequence, previousHash) {
  requireAudit(exactFields(event, eventFields));
  const { workspace_id, user_id, format_version, operation, occurred_at, principal_id, approval_digest, effects } = event;
  requireAudit(workspace_id === checkpoint.workspace_id && user_id === checkpoint.user_id &&
    event.sequence === String(expectedSequence) && event.previous_hash === previousHash &&
    validTime(occurred_at) && matches(principal_id, principal) &&
    validMutation(format_version, operation, approval_digest, effects));
  const expected = createHash("sha256").update(JSON.stringify([
    "lucid-memory-audit", format_version, operation, workspace_id, user_id, event.sequence,
    event.previous_hash, occurred_at, principal_id, approval_digest, effects,
  ])).digest("hex");
  requireAudit(event.event_hash === expected);
  return expected;
}

function validIds(ids) {
  return Array.isArray(ids) && ids.length <= maxEffects && ids.every((id) => matches(id, uuid));
}

export function verifyReceipt(receipt, events, anchored) {
  requireAudit(exactFields(receipt, ["approval_digest", "deleted_ids", "kept_ids"]) && matches(receipt.approval_digest, hash) &&
    validIds(receipt.deleted_ids) && validIds(receipt.kept_ids));
  const matching = events.slice(0, anchored)
    .filter((event) => event.operation === "evidence.withdrawn" && event.approval_digest === receipt.approval_digest);
  requireAudit(matching.length === 1);
  const [event] = matching;
  const deleted = [];
  const kept = [];
  for (const [id, , resulting] of event.effects) {
    (resulting === null ? deleted : kept).push(id);
  }
  requireAudit(JSON.stringify(deleted) === JSON.stringify(receipt.deleted_ids) &&
    JSON.stringify(kept) === JSON.stringify(receipt.kept_ids));
  return { sequence: event.sequence, principal_id: event.principal_id };
}

function checkpointSequence(checkpoint) {
  requireAudit(exactFields(checkpoint, checkpointFields) && storageString(checkpoint.workspace_id) && validUser(checkpoint.user_id) &&
    matches(checkpoint.sequence, sequence) && matches(checkpoint.event_hash, hash));
  const value = BigInt(checkpoint.sequence);
  requireAudit(value <= maxSequence && (value !== 0n || checkpoint.event_hash === genesisHash));
  return value;
}

export function verifyChain(checkpoint, events, from) {
  const end = checkpointSequence(checkpoint);
  const start = from === undefined ? 0n : checkpointSequence(from);
  if (from !== undefined) {
    requireAudit(start < end && from.workspace_id === checkpoint.workspace_id && from.user_id === checkpoint.user_id);
  }
  requireAudit(Array.isArray(events) && events.length <= maxEvents && end - start <= BigInt(events.length));
  const supplied = start + BigInt(events.length);
  requireAudit(supplied <= maxSequence);
  let previousHash = from?.event_hash ?? genesisHash;
  let nextSequence = start + 1n;
  for (const event of events) {
    previousHash = verifyEvent(event, checkpoint, nextSequence, previousHash);
    nextSequence += 1n;
  }
  const anchored = Number(end - start);
  const anchoredHash = anchored === 0 ? genesisHash : events[anchored - 1].event_hash;
  requireAudit(checkpoint.event_hash === anchoredHash);
  return {
    ...(from === undefined ? {} : { from_exclusive: from.sequence }),
    anchored_through: checkpoint.sequence, supplied_through: String(supplied), pending_count: events.length - anchored,
  };
}

function auditBundle(from, through, events) {
  const coverage = verifyChain(through, events, from);
  requireAudit(coverage.pending_count === 0);
  let earliest = events[0].occurred_at;
  let latest = earliest;
  for (const { occurred_at } of events) {
    if (occurred_at < earliest) earliest = occurred_at;
    if (occurred_at > latest) latest = occurred_at;
  }
  return {
    format_version: 1,
    scope: { workspace_id: through.workspace_id, user_id: through.user_id },
    sequence_range: {
      from_exclusive: from.sequence,
      through_inclusive: through.sequence,
      start_event_hash: from.event_hash,
      end_event_hash: through.event_hash,
    },
    time_range: { earliest, latest },
    coverage: {
      event_count: events.length,
      anchored_through: coverage.anchored_through,
      gaps_in_range: [],
      omitted_prefix_count: from.sequence,
      after_range: "unverified",
    },
    events: events.map((event) => Object.fromEntries(eventFields.map((field) => [field, event[field]]))),
  };
}

function encodeAuditBundle(bundle) {
  const bytes = Buffer.from(JSON.stringify(bundle) + "\n");
  requireAudit(bytes.length <= maxEventBytes);
  return bytes;
}

export function createAuditBundle(from, through, eventsPath) {
  return encodeAuditBundle(auditBundle(from, through, readJson(eventsPath, maxEventBytes)));
}

export function verifyAuditBundle(from, through, bundlePath) {
  const bytes = readFile(bundlePath, maxEventBytes);
  const { events } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const bundle = auditBundle(from, through, events);
  requireAudit(bytes.equals(encodeAuditBundle(bundle)));
  const { scope, sequence_range, time_range, coverage } = bundle;
  return { scope, sequence_range, time_range, coverage };
}

const envelopeFields = ["version", "key_id", "signed_at", "checkpoint", "signature"];

function readKey(path, label, type, createKey) {
  const [header, ...lines] = new TextDecoder("utf-8", { fatal: true })
    .decode(readFile(path, maxSmallFileBytes)).trim().split(/\r?\n/);
  const footer = lines.pop();
  requireAudit(header === `-----BEGIN ${label}-----` && footer === `-----END ${label}-----`);
  const encoded = lines.join("");
  const der = Buffer.from(encoded, "base64");
  requireAudit(der.toString("base64") === encoded);
  const key = createKey({ key: der, format: "der", type });
  requireAudit(key.asymmetricKeyType === "ed25519" && key.export({ format: "der", type }).equals(der));
  return key;
}

function publicKeyId(publicKey) {
  return createHash("sha256").update(publicKey.export({ format: "der", type: "spki" })).digest("hex");
}

function checkpointMessage({ version, key_id, signed_at, checkpoint }) {
  const { workspace_id, user_id, sequence, event_hash } = checkpoint;
  return Buffer.from(JSON.stringify([
    "lucid-memory-withdrawal-checkpoint", version, key_id, signed_at, workspace_id, user_id, sequence, event_hash,
  ]));
}

export function signCheckpoint(checkpoint, events, privateKeyPath, from) {
  const { pending_count } = verifyChain(checkpoint, events, from);
  requireAudit(pending_count === 0);
  const privateKey = readKey(privateKeyPath, "PRIVATE KEY", "pkcs8", createPrivateKey);
  const envelope = {
    version: 1, key_id: publicKeyId(createPublicKey(privateKey)), signed_at: new Date().toISOString(), checkpoint,
  };
  return { ...envelope, signature: sign(null, checkpointMessage(envelope), privateKey).toString("base64url") };
}

function authenticateCheckpoint(envelope, publicKeyPath) {
  requireAudit(exactFields(envelope, envelopeFields));
  const { version, key_id, signed_at, checkpoint, signature } = envelope;
  requireAudit(version === 1 && matches(key_id, hash) && validTime(signed_at) &&
    typeof signature === "string" && signature.length === 86 && exactFields(checkpoint, checkpointFields));
  const bytes = Buffer.from(signature, "base64url");
  requireAudit(bytes.length === 64 && bytes.toString("base64url") === signature);
  const key = readKey(publicKeyPath, "PUBLIC KEY", "spki", createPublicKey);
  requireAudit(key_id === publicKeyId(key) && verifySignature(null, checkpointMessage(envelope), key, bytes));
  return checkpoint;
}

export function readStartingCheckpoint(path, publicKeyPath) {
  if (path === undefined) return undefined;
  if (publicKeyPath === undefined) return readJson(path, maxSmallFileBytes);
  return authenticateCheckpoint(readJson(path, maxSignedCheckpointBytes), publicKeyPath);
}

export function verifySignedCheckpoint(envelope, events, publicKeyPath, from) {
  const checkpoint = authenticateCheckpoint(envelope, publicKeyPath);
  const { workspace_id, user_id } = checkpoint;
  return { ...verifyChain(checkpoint, events, from), workspace_id, user_id, key_id: envelope.key_id, signed_at: envelope.signed_at };
}
