import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { cleanupComposeFixture } from "./compose-cleanup.mjs";
import { assertRestoreFault, assertRestoreSuccess, restoreRollbackMarker, verifyRestoreRollback } from "./restore-rollback.mjs";

const socket = process.argv[2];
assert.ok(socket === "/var/run/docker.sock" || socket === `/run/user/${process.getuid()}/docker.sock`,
  "Use the local Docker Unix socket for disposable Compose projects.");
const mode = process.argv[3];
const verifyRollback = mode === "--verify-restore-rollback";
const earlierSchemas = new Map([["--earlier-image-rollback", 1], ["--campaign-seed-rollback", 4]]);
const earlierSchema = earlierSchemas.get(mode);
assert.equal(process.argv.length, earlierSchema ? 7 : new Map([[undefined, 3], ["--verify-restore-rollback", 4]]).get(mode),
  "Supply a supported Compose fixture mode and its arguments.");
const random = () => randomBytes(32).toString("hex");
const baseName = "lucid-phase1d-" + randomBytes(10).toString("hex");
const restored = baseName + "-restore";
const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8" };
const fixtureSettings = () => ({
  MEMORY_POSTGRES_PASSWORD: random(), MEMORY_MIGRATION_PASSWORD: random(),
  MEMORY_RUNTIME_PASSWORD: random(), MEMORY_API_KEY: random(), MEMORY_CURSOR_SECRET: random(),
  MEMORY_WORKSPACE_ID: "fixture-workspace", MEMORY_PUBLISHED_PORT: "0",
});
const scratch = mkdtempSync(join(tmpdir(), "lucid-compose-"));
const projects = new Map([baseName, restored].map((project) => {
  const settings = fixtureSettings();
  const path = join(scratch, `${project}.env`);
  writeFileSync(path, Object.entries(settings).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  return [project, { settings, path }];
}));
const serviceKeys = new Map();
const owned = new Set();
const image = (project) => `${project}-service:local`;
const databaseImage = (project) => `${project}-db:latest`;
const fixtureImages = (project) => [image(project), databaseImage(project)];
const postgresPackages = {
  libzstd1: "1.5.7+dfsg-1+deb13u1",
  "login.defs": "1:4.17.4-2+deb13u1",
  passwd: "1:4.17.4-2+deb13u1",
  zstd: "1.5.7+dfsg-1+deb13u1",
};
const sqlClient = ["exec", "-T", "db", "psql", "-X", "--username=postgres", "--dbname=memory", "--set=ON_ERROR_STOP=1"];
const dumpArgs = ["exec", "-T", "db", "pg_dump", "--username=postgres", "--dbname=memory",
  "--format=custom", "--schema=lucid_memory"];
const restoreArgs = ["exec", "-T", "db", "pg_restore", "--username=postgres", "--dbname=memory",
  "--role=memory_migrator", "--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges"];
const fixtures = {
  user: "fixture-owner", otherUser: "fixture-other", active: "restoreactive",
  deleted: "restoredeleted", activeKey: "fixture-replay-active", deletedKey: "fixture-replay-deleted",
  activeBefore: "beforeactive", activeRef: "Compose.Active-01", deletedRef: "Compose.Deleted-02",
};
const migrationFiles = ["001_memory.sql", "002_source_reference.sql", "003_edit_revision.sql", "004_previous_version.sql", "005_revision_history.sql", "006_history_change_reason.sql", "007_revision_evidence.sql", "008_consolidation_decisions.sql", "009_semantic_index.sql", "010_retention_batches.sql", "011_evidence_withdrawals.sql", "012_withdrawal_attribution.sql", "013_withdrawal_audit.sql", "014_create_audit.sql", "015_guarded_patch_audit.sql", "016_delete_audit.sql", "017_index_audit.sql", "018_consolidation_audit.sql", "019_retention_audit.sql", "020_normalized_revisions.sql", "021_point_in_time.sql", "022_history_retention.sql", "023_history_holds.sql", "024_history_pruning.sql", "025_memory_erasure.sql", "026_lexical_recall_receipts.sql", "027_assistant_storage.sql"];
const ledgerChecksums = migrationFiles.map((file) =>
  createHash("sha256").update(readFileSync(`packages/server/migrations/${file}`)).digest("hex"));
const endpoint = "/v1/memories";
const report = (message) => console.log(`Phase 1D verified: ${message}.`);

function redact(value) {
  for (const [name, secret] of [...projects.values()].flatMap(({ settings }) => Object.entries(settings))) {
    if (name === "MEMORY_API_KEY" || name === "MEMORY_CURSOR_SECRET" || name.endsWith("_PASSWORD")) {
      value = value.replaceAll(secret, "[redacted fixture credential]");
    }
  }
  return value;
}

function docker(args, { input, binary = false, expected = 0, show = false, checkRestore, privateOutput = false } = {}) {
  if (show && !privateOutput) console.log("+ docker", redact(args.join(" ")));
  const result = spawnSync("docker", [`--host=unix://${socket}`, ...args], {
    env, input, timeout: args.includes("build") ? 240_000 : 90_000, maxBuffer: 24 * 1024 * 1024,
  });
  if (privateOutput) {
    if (result.error || result.status !== expected) throw new Error("The private Compose command failed.");
    return Buffer.concat([result.stdout, result.stderr]).toString("utf8");
  }
  if (result.error) throw new Error(`Docker command could not complete: ${redact(args.join(" "))}`, { cause: result.error });
  if (checkRestore) {
    checkRestore(result.status, result.stderr);
    return "";
  }
  if (result.status !== expected || show && !binary) {
    const output = binary ? result.stderr : Buffer.concat([result.stdout, result.stderr]);
    if (output.length) console.log(redact(output.toString("utf8")).trim());
  }
  if (result.status !== expected) {
    throw new Error(`Docker command exited ${result.status}: ${redact(args.join(" "))}`);
  }
  return binary ? result.stdout : result.stdout.toString("utf8").trim();
}

function compose(project, args, options) {
  return docker(["compose", "--project-name", project, "--env-file", projects.get(project).path, ...args], options);
}

function sql(project, statement, privateOutput = false) {
  return compose(project, [...sqlClient, "-At"], { input: statement, privateOutput }).trim();
}

function preflight(project) {
  const label = `label=com.docker.compose.project=${project}`;
  for (const args of [["ps", "-aq"], ["volume", "ls", "-q"], ["network", "ls", "-q"]]) {
    assert.equal(docker([...args, "--filter", label]), "", "Expected a fresh Compose project.");
  }
  for (const tag of fixtureImages(project)) {
    assert.equal(docker(["image", "ls", "--quiet", tag]), "", "Expected an unused fixture image tag.");
  }
}

function serviceUrl(project) {
  const mapping = compose(project, ["port", "service", "8787"]);
  assert.match(mapping, /^127\.0\.0\.1:\d+$/, "HTTP must be published only on loopback.");
  const url = `http://${mapping}`;
  serviceKeys.set(url, projects.get(project).settings.MEMORY_API_KEY);
  return url;
}

async function request(url, path, status, { method = "GET", userKey = serviceKeys.get(url), replay, body, observeHeaders } = {}) {
  const headers = userKey ? { authorization: `Bearer ${userKey}` } : {};
  if (replay) headers["idempotency-key"] = replay;
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(url + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, status, `${method} ${path}`);
  observeHeaders?.(response.headers);
  return status === 204 ? undefined : response.json().catch(() => assert.fail("Expected a valid JSON fixture response."));
}

async function waitFor(url, path, expected) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url + path, { signal: AbortSignal.timeout(1_000) });
      await response.arrayBuffer();
      if (response.status === expected) return;
    } catch {
      // The container may still be starting.
    }
    await pause(250);
  }
  throw new Error(`Timed out waiting for ${path} to return ${expected}`);
}

const byId = (id, user = fixtures.user) => `${endpoint}/${id}?user_id=${user}`;
const add = (url, replay, text) => request(url, endpoint, 201, {
  method: "POST", replay, body: { user_id: fixtures.user, text, metadata: { fixture: true, "Restored.Label": "" },
    source_ref: replay === fixtures.activeKey ? fixtures.activeRef : fixtures.deletedRef },
});
const search = (url, query, source_ref, explain, created_from, metadata_equals) => request(url, endpoint + "/search", 200, {
  method: "POST", body: { user_id: fixtures.user, query, source_ref, explain, created_from, metadata_equals },
});

function assertRuntimePrivileges(project) {
  const checks = sql(project, `
    SELECT NOT has_database_privilege('memory_runtime', current_database(), 'CREATE')
      AND NOT has_schema_privilege('memory_runtime', 'lucid_memory', 'CREATE')
      AND NOT has_table_privilege('memory_runtime', 'lucid_memory.schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege('memory_runtime', 'lucid_memory.memories', 'DELETE,TRUNCATE')
      AND CASE WHEN to_regclass('lucid_memory.memory_revisions') IS NOT NULL THEN
        has_table_privilege('memory_runtime', 'lucid_memory.memory_revisions', 'SELECT')
        AND has_table_privilege('memory_runtime', 'lucid_memory.memory_revisions', 'INSERT')
        AND has_table_privilege('memory_runtime', 'lucid_memory.memory_revisions', 'UPDATE')
        AND has_table_privilege('memory_runtime', 'lucid_memory.memory_revisions', 'DELETE')
        AND NOT has_table_privilege('memory_runtime', 'lucid_memory.memory_revisions', 'TRUNCATE')
        ELSE true END
      AND NOT has_table_privilege('memory_runtime', 'lucid_memory.add_receipts', 'UPDATE,DELETE,TRUNCATE')
      AND CASE WHEN to_regclass('lucid_memory.consolidation_decisions') IS NOT NULL THEN
        has_table_privilege('memory_runtime', 'lucid_memory.consolidation_decisions', 'SELECT')
        AND has_table_privilege('memory_runtime', 'lucid_memory.consolidation_decisions', 'INSERT')
        AND NOT has_table_privilege('memory_runtime', 'lucid_memory.consolidation_decisions', 'UPDATE,DELETE,TRUNCATE')
        ELSE true END
      AND CASE WHEN to_regclass('lucid_memory.retention_batches') IS NOT NULL THEN
        has_table_privilege('memory_runtime', 'lucid_memory.retention_batches', 'SELECT')
        AND has_table_privilege('memory_runtime', 'lucid_memory.retention_batches', 'INSERT')
        AND NOT has_table_privilege('memory_runtime', 'lucid_memory.retention_batches', 'UPDATE,DELETE,TRUNCATE')
        ELSE true END
      AND CASE WHEN to_regclass('lucid_memory.evidence_withdrawals') IS NOT NULL THEN
        has_table_privilege('memory_runtime', 'lucid_memory.evidence_withdrawals', 'SELECT')
        AND has_table_privilege('memory_runtime', 'lucid_memory.evidence_withdrawals', 'INSERT')
        AND NOT has_table_privilege('memory_runtime', 'lucid_memory.evidence_withdrawals', 'UPDATE,DELETE,TRUNCATE')
        ELSE true END
      AND CASE WHEN to_regclass('lucid_memory.memory_erase_receipts') IS NOT NULL THEN
        has_table_privilege('memory_runtime', 'lucid_memory.memory_erase_receipts', 'SELECT')
        AND has_table_privilege('memory_runtime', 'lucid_memory.memory_erase_receipts', 'INSERT')
        AND NOT has_table_privilege('memory_runtime', 'lucid_memory.memory_erase_receipts', 'UPDATE,DELETE,TRUNCATE')
        ELSE true END
      AND CASE WHEN to_regclass('lucid_memory.history_prune_receipts') IS NOT NULL THEN
        has_table_privilege('memory_runtime', 'lucid_memory.history_prune_receipts', 'SELECT')
        AND has_table_privilege('memory_runtime', 'lucid_memory.history_prune_receipts', 'INSERT')
        AND NOT has_table_privilege('memory_runtime', 'lucid_memory.history_prune_receipts', 'UPDATE,DELETE,TRUNCATE')
        ELSE true END
      AND CASE WHEN to_regclass('lucid_memory.assistant_keys') IS NOT NULL THEN
        has_table_privilege('memory_runtime', 'lucid_memory.assistant_keys', 'SELECT')
        AND has_table_privilege('memory_runtime', 'lucid_memory.assistant_keys', 'INSERT')
        AND NOT has_table_privilege('memory_runtime', 'lucid_memory.assistant_keys', 'UPDATE,DELETE,TRUNCATE')
        AND has_table_privilege('memory_runtime', 'lucid_memory.assistant_receipts', 'SELECT')
        AND has_table_privilege('memory_runtime', 'lucid_memory.assistant_receipts', 'INSERT')
        AND NOT has_table_privilege('memory_runtime', 'lucid_memory.assistant_receipts', 'UPDATE,DELETE,TRUNCATE')
        ELSE true END
      AND CASE WHEN to_regclass('lucid_memory.lexical_recall_receipts') IS NOT NULL THEN
        has_table_privilege('memory_runtime', 'lucid_memory.lexical_recall_receipts', 'INSERT')
        AND NOT has_table_privilege('memory_runtime', 'lucid_memory.lexical_recall_receipts', 'SELECT,UPDATE,DELETE,TRUNCATE')
        ELSE true END
      AND CASE WHEN to_regclass('lucid_memory.withdrawal_audit_events') IS NOT NULL THEN
        has_table_privilege('memory_runtime', 'lucid_memory.withdrawal_audit_events', 'SELECT')
        AND has_table_privilege('memory_runtime', 'lucid_memory.withdrawal_audit_events', 'INSERT')
        AND NOT has_table_privilege('memory_runtime', 'lucid_memory.withdrawal_audit_events', 'UPDATE,DELETE,TRUNCATE')
        ELSE true END
      AND NOT pg_has_role('memory_runtime', 'memory_migrator', 'MEMBER');
  `);
  assert.equal(checks, "t", "Runtime cannot create objects or remove retained state.");
}

async function verifyPostgresDiagnostics(project, url) {
  const owner = "fixture-diagnostic-owner";
  const marker = () => randomBytes(8).toString("hex");
  const replay = `diagnostic-${marker()}`;
  const body = { user_id: owner, text: `synthetic-${marker()}`, metadata: { fixture: marker() }, source_ref: `Fixture.${marker()}` };
  const options = { method: "POST", replay, body };
  const privateValues = [body.text, body.metadata.fixture, body.source_ref, replay];
  const scope = `workspace_id = 'fixture-workspace' AND user_id = '${owner}'`;
  const constraint = "quality_diagnostic_redaction";
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const privateSql = (statement) => sql(project, statement, true);
  privateSql(`ALTER TABLE lucid_memory.memories ADD CONSTRAINT ${constraint} CHECK (user_id <> '${owner}') NOT VALID;`);
  let primary;
  try {
    let requestId;
    const failure = await request(url, endpoint, 500, { ...options, observeHeaders(headers) {
      requestId = headers.get("x-request-id");
      assert.equal(headers.get("cache-control"), "no-store");
    } });
    assert.ok(uuid.test(requestId) &&
      isDeepStrictEqual(failure, { error: {
        code: "internal_error", message: "The request could not be completed.", request_id: requestId,
      } }), "The rejected write must return a generic correlated error.");
    assert.ok(privateSql(`SELECT (SELECT count(*) FROM lucid_memory.memories WHERE ${scope}) = 0
      AND (SELECT count(*) FROM lucid_memory.add_receipts WHERE ${scope}) = 0;`) === "t", "A rejected write leaves no memory or receipt.");
    const logs = compose(project, ["logs", "--no-color", "db"], { privateOutput: true });
    assert.ok(logs.includes(`violates check constraint "${constraint}"`), "The database must log the expected constraint error.");
    assert.ok(redact(logs) === logs, "PostgreSQL diagnostics must omit fixture credentials.");
    assert.ok(privateValues.every((value) => !logs.includes(value)), "PostgreSQL diagnostics must omit rejected row values.");
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    try {
      privateSql(`ALTER TABLE lucid_memory.memories DROP CONSTRAINT ${constraint};`);
    } catch (cleanup) {
      if (primary) throw new AggregateError([primary, cleanup], "The diagnostics check and constraint cleanup failed.");
      throw cleanup;
    }
  }
  assert.equal(sql(project, "SHOW log_destination; SHOW log_error_verbosity;"), "stderr\nterse",
    "The fresh database uses terse stderr logging.");
  const receipt = await request(url, endpoint, 201, options);
  assert.ok(Object.keys(receipt).sort().join(",") === "created_at,id" && uuid.test(receipt.id) &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(receipt.created_at),
    "The recovered write returns a content-free receipt.");
  const verifyReplay = async (base) => {
    const replayed = await request(base, endpoint, 201, options);
    assert.ok(isDeepStrictEqual(replayed, receipt), "The recovered write replays its exact original receipt.");
    assert.ok(privateSql(`SELECT (SELECT count(*) FROM lucid_memory.memories WHERE ${scope}) = 1
      AND (SELECT count(*) FROM lucid_memory.add_receipts WHERE ${scope}) = 1
      AND EXISTS (SELECT 1 FROM lucid_memory.memories JOIN lucid_memory.add_receipts
        USING (workspace_id, user_id) WHERE ${scope} AND id = '${receipt.id}' AND memory_id = id
          AND idempotency_key = '${replay}' AND add_receipts.created_at = '${receipt.created_at}'::timestamptz
          AND memories.created_at = add_receipts.created_at);`) === "t", "Retry creates one linked memory and receipt.");
  };
  await verifyReplay(url);
  return verifyReplay;
}

const scrubbedTombstone = `deleted_at IS NOT NULL AND text IS NULL AND metadata IS NULL
  AND search_vector IS NULL AND source_ref IS NULL AND edit_revision IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM lucid_memory.memory_revisions AS retained
    WHERE retained.workspace_id = memories.workspace_id AND retained.user_id = memories.user_id AND retained.memory_id = memories.id
  )`;

const retentionRestoreUser = "fixture-post-backup-retention";
const retentionRestoreSearch = "retentionrestorefixture";
const reviewedPair = ({ id, revision }) => ({ id, revision });
const memoryIds = (records) => records.map(({ id }) => id).sort();

async function prepareRetentionRestore(client) {
  const userId = retentionRestoreUser;
  const sourceRef = "Compose.RetentionRestore";
  const eligible = "temporary:eligible";
  const evidenceRefs = ["Fixture.RetentionRestoreEvidence"];
  const records = [];
  for (const name of ["first", "second", "held"]) {
    const shouldHold = name === "held";
    const input = { userId, sourceRef, evidenceRefs, text: retentionRestoreSearch,
      metadata: { policy: shouldHold ? "temporary:held" : eligible } };
    const options = { idempotencyKey: "fixture-retention-restore-" + name };
    const receipt = await client.add(input, options);
    const target = { userId, id: receipt.id };
    const initial = await client.get(target);
    const archived = shouldHold ? initial : await client.update({ ...target,
      patch: { ifRevision: initial.revision, evidenceRefs, text: retentionRestoreSearch + " archived", retainHistory: true },
    });
    const history = await client.history(target);
    assert.equal(history.items.length, shouldHold ? 0 : 1);
    records.push({ input, options, receipt, target, archived, history });
  }
  const [first, second, held] = records;
  const selector = { userId, sourceRef, createdThrough: held.receipt.createdAt,
    metadataEquals: { key: "policy", value: eligible } };
  const preview = await client.previewRetention(selector);
  assert.equal(preview.hasMore, false);
  assert.deepEqual(memoryIds(preview.items), memoryIds([first.archived, second.archived]));
  return { client, first, second, held, selector };
}

async function confirmRetentionAfterBackup({ client, first, second, selector }) {
  const changed = await client.update({ ...first.target,
    patch: { ifRevision: first.archived.revision, text: retentionRestoreSearch + " corrected",
      evidenceRefs: first.input.evidenceRefs, retainHistory: true },
  });
  assert.notEqual(changed.revision, first.archived.revision);
  const reviewed = await client.previewRetention(selector);
  const expected = [changed, second.archived].map(reviewedPair).sort((a, b) => a.id.localeCompare(b.id));
  const items = reviewed.items.map(reviewedPair).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(items, expected);
  const approval = { ...selector, items };
  const receipt = await client.applyRetention(approval);
  assert.deepEqual(receipt, { deletedIds: memoryIds([changed, second.archived]) });
  return { approval, receipt };
}

async function reconcileRetentionRestore(restoredClient, { client: sourceClient, first, second, held }, { approval, receipt }) {
  assert.deepEqual(await sourceClient.applyRetention(approval), receipt, "The source replays its committed batch.");
  await assert.rejects(restoredClient.applyRetention(approval), { status: 409, code: "revision_conflict" });
  for (const record of [first, second, held]) {
    assert.deepEqual(await restoredClient.get(record.target), record.archived, "The stale batch leaves every archived record intact.");
    assert.deepEqual(await restoredClient.history(record.target), record.history);
  }

  const confirmed = new Map([first, second].map(({ target }) => [target.id, target]));
  for (const id of receipt.deletedIds) {
    const target = confirmed.get(id);
    assert.ok(target, "Reconcile an ID from the confirmed batch in its original scope.");
    await restoredClient.delete(target);
  }
  const absent = { status: 404, code: "not_found" };
  await assert.rejects(restoredClient.applyRetention(approval), absent, "Scoped deletes leave no batch receipt on the restored database.");
  for (const client of [sourceClient, restoredClient]) {
    for (const record of [first, second]) {
      assert.deepEqual(await client.add(record.input, record.options), record.receipt);
      await assert.rejects(client.get(record.target), absent);
      await assert.rejects(client.history(record.target), absent);
    }
    assert.deepEqual(await client.get(held.target), held.archived);
    assert.deepEqual(memoryIds((await client.list({ userId: retentionRestoreUser })).items), [held.target.id]);
    assert.deepEqual(memoryIds((await client.search({ userId: retentionRestoreUser, query: retentionRestoreSearch })).items),
      [held.target.id]);
  }
  report("source retention replay, atomic stale rejection on restore, and scoped reconciliation preserved the held record and original create receipts");
}

function erasureEvidence(project, userId) {
  assert.ok(["fixture-archived-erasure", "fixture-post-backup-erasure"].includes(userId));
  const scope = `workspace_id = 'fixture-workspace' AND user_id = '${userId}'`;
  return JSON.parse(sql(project, `
    SELECT jsonb_build_object(
      'held', (SELECT held FROM lucid_memory.history_holds WHERE ${scope}),
      'holdReceipts', coalesce((SELECT jsonb_object_agg(key_hash, held)
        FROM lucid_memory.history_hold_receipts WHERE ${scope}), '{}'::jsonb),
      'receipts', coalesce((SELECT jsonb_agg(to_jsonb(receipt) ORDER BY key_hash)
        FROM lucid_memory.memory_erase_receipts AS receipt WHERE ${scope}), '[]'::jsonb),
      'events', coalesce((SELECT jsonb_agg(to_jsonb(event) ORDER BY sequence)
        FROM lucid_memory.withdrawal_audit_events AS event WHERE ${scope}), '[]'::jsonb)
    );
  `, true));
}

const retainedErasureRef = "Fixture.ErasureRetained";
const sharedErasureRef = "Fixture.ErasureShared";

async function prepareErasure(client, userId) {
  const { id } = await client.add({
    userId, text: "archived erasure original fixture", evidenceRefs: [retainedErasureRef],
  }, { idempotencyKey: `${userId}-create` });
  const sibling = await client.add({
    userId, text: "archived erasure surviving fixture", evidenceRefs: [sharedErasureRef],
  }, { idempotencyKey: `${userId}-sibling` });
  const siblingBefore = await client.get({ userId, id: sibling.id });
  const target = { userId, id };
  const initial = await client.get(target);
  const reviewed = await client.update({ ...target, patch: {
    ifRevision: initial.revision, text: "archived erasure reviewed fixture", retainHistory: true,
    evidenceRefs: [sharedErasureRef],
  } });
  const history = await client.history(target);
  assert.deepEqual(history.items.map(({ revision }) => revision), [initial.revision]);
  const erasure = { ...target, ifRevision: reviewed.revision, idempotencyKey: random() };
  const before = erasureEvidence(baseName, userId);
  assert.deepEqual(before.receipts, []);
  assert.deepEqual(before.events.map(({ operation }) => operation), ["memory.created", "memory.created", "memory.patched"]);
  const fixture = { target, siblingBefore, originalRevision: initial.revision, reviewed, history, erasure, before };
  await verifyErasureReads(client, fixture, false);
  return fixture;
}

function verifyErasureTransition(before, evidence, operation, effects) {
  assert.deepEqual(evidence.events.slice(0, -1), before.events);
  const event = evidence.events.at(-1);
  assert.equal(event.operation, operation);
  assert.equal(event.sequence, before.events.at(-1).sequence + 1);
  assert.equal(event.previous_hash, before.events.at(-1).event_hash);
  assert.deepEqual(event.effects, effects);
  assert.equal(event.principal_id, "legacy");
}

async function applyErasureHold(project, client, before, instruction) {
  const { userId, held, idempotencyKey } = instruction;
  assert.deepEqual(await client.setHistoryHold(instruction), { held });
  const evidence = erasureEvidence(project, userId);
  assert.equal(evidence.held, held);
  const hash = createHash("sha256").update(idempotencyKey).digest("hex");
  assert.deepEqual(evidence.holdReceipts, { ...before.holdReceipts, [hash]: held });
  assert.deepEqual(evidence.receipts, []);
  verifyErasureTransition(before, evidence, held ? "history.hold_set" : "history.hold_released", []);
  return evidence;
}

function committedErasureEvidence(project, { target: { userId, id }, reviewed, erasure, before }) {
  const evidence = erasureEvidence(project, userId);
  assert.equal(evidence.held, before.held);
  assert.deepEqual(evidence.holdReceipts, before.holdReceipts);
  assert.deepEqual(evidence.receipts, [{ workspace_id: "fixture-workspace", user_id: userId, memory_id: id,
    revision: reviewed.revision, key_hash: createHash("sha256").update(erasure.idempotencyKey).digest("hex") }]);
  verifyErasureTransition(before, evidence, "memory.erased", [[id, reviewed.revision]]);
  return evidence;
}

async function verifyErasureReads(client, { target, siblingBefore, reviewed, history }, erased) {
  const { userId } = target;
  if (erased) {
    const absent = { status: 404, code: "not_found" };
    await assert.rejects(client.get(target), absent);
    await assert.rejects(client.previous(target), absent);
    await assert.rejects(client.history(target), absent);
  } else {
    assert.ok(isDeepStrictEqual(await client.get(target), reviewed), "Restore preserves the reviewed record.");
    assert.ok(isDeepStrictEqual(await client.history(target), history), "Restore preserves the retained predecessor.");
    assert.equal((await client.previous(target)).previous?.revision, history.items[0].revision);
  }
  const sibling = await client.get({ userId, id: siblingBefore.id });
  assert.ok(isDeepStrictEqual(sibling, siblingBefore), "The sibling stays readable and unchanged.");
  const expected = erased ? [sibling.id] : memoryIds([target, sibling]);
  assert.deepEqual(memoryIds((await client.list({ userId })).items), expected);
  assert.deepEqual(memoryIds((await client.search({ userId, query: "erasure" })).items), expected);

  const retained = await client.lookupEvidence({ userId, evidenceRef: retainedErasureRef });
  assert.deepEqual(retained, {
    items: erased ? [] : [{ id: target.id, currentRevision: reviewed.revision, live: false, retained: true }],
    nextCursor: null,
  });
  const shared = await client.lookupEvidence({ userId, evidenceRef: sharedErasureRef });
  const byId = (a, b) => a.id.localeCompare(b.id);
  const live = erased ? [siblingBefore] : [siblingBefore, reviewed];
  assert.equal(shared.nextCursor, null);
  assert.deepEqual(shared.items.toSorted(byId), live.sort(byId).map(({ id, revision }) => ({
    id, currentRevision: revision, live: true, retained: false,
  })));
}

async function verifyRestoredErasures(clientFor, restoreUrl, archived, pending) {
  const client = clientFor(restoreUrl);
  const verifyState = async (reader, fixture, evidence) => {
    await verifyErasureReads(reader, fixture, true);
    assert.deepEqual(erasureEvidence(restored, fixture.target.userId), evidence, "Replay preserves the receipt and scoped audit chain.");
  };
  const { erasure, originalRevision, evidence } = archived;
  await verifyState(client, archived, evidence);
  await assert.rejects(client.eraseMemory({ ...erasure, ifRevision: originalRevision }),
    { status: 409, code: "idempotency_conflict" });
  await assert.rejects(client.eraseMemory({ ...erasure, idempotencyKey: "fixture-archived-erasure-unbound" }),
    { status: 404, code: "not_found" });
  await verifyState(client, archived, evidence);
  await Promise.all([client.eraseMemory(erasure), client.eraseMemory(erasure)]);
  await verifyState(client, archived, evidence);

  const verifyUnreconciled = async (expected) => {
    await verifyErasureReads(client, pending, false);
    assert.deepEqual(erasureEvidence(restored, pending.target.userId), expected);
  };
  await request(restoreUrl, "/ready", 200);
  await verifyUnreconciled(pending.before);
  await assert.rejects(client.eraseMemory(pending.erasure), { status: 409, code: "history_hold" });
  await verifyUnreconciled(pending.before);
  const released = await applyErasureHold(restored, client, pending.before, pending.release);
  // The archived receipt still describes the original hold instruction after release.
  assert.deepEqual(await client.setHistoryHold(pending.hold), { held: true });
  await verifyUnreconciled(released);
  report("the restored hold blocked erasure until the confirmed release replayed and the earlier receipt left it released");
  await assert.rejects(client.eraseMemory({ ...pending.erasure, ifRevision: pending.originalRevision }),
    { status: 409, code: "revision_conflict" });
  await verifyUnreconciled(released);
  await Promise.all([client.eraseMemory(pending.erasure), client.eraseMemory(pending.erasure)]);
  const reconciled = committedErasureEvidence(restored, { ...pending, before: released });
  await verifyState(client, pending, reconciled);

  compose(restored, ["restart", "service"], { show: true });
  const restartedUrl = serviceUrl(restored);
  await waitFor(restartedUrl, "/ready", 200);
  const restartedClient = clientFor(restartedUrl);
  await restartedClient.eraseMemory(erasure);
  await verifyState(restartedClient, archived, evidence);
  report("the archived erasure receipt replayed concurrently and after service restart with its original audit chain and surviving sibling");
  await restartedClient.eraseMemory(pending.erasure);
  await verifyState(restartedClient, pending, reconciled);
  report("both restored erasures removed retained-only evidence and preserved the shared reference on each scoped sibling after restart");
  return restartedUrl;
}

async function prepareProfileRestore(client) {
  const userId = "fixture-post-backup-profile";
  const addContributor = async (name, profile) => {
    const sourceRef = "Compose.ProfileRestore-" + name;
    const { id } = await client.add({ userId, sourceRef, text: "Synthetic profile restore contributor" });
    const target = { userId, id };
    const evidenceRefs = ["Fixture.ProfileRestore-" + name];
    const current = await client.update({ ...target, patch: {
      ifRevision: id, metadata: { profile }, evidenceRefs, retainHistory: true,
    } });
    const { revision } = current;
    assert.notEqual(revision, id);
    return { target, current, evidence: { id, revision, sourceRef, evidenceRefs } };
  };

  const fallback = await addContributor("fallback", { format: "brief" });
  // The service orders by update time at millisecond precision.
  await pause(5);
  const winner = await addContributor("winner", { format: "detailed", digest: true });
  assert.ok(winner.current.updatedAt > fallback.current.updatedAt);
  const request = { userId, keys: ["format", "digest"] };
  const cachedProfile = await client.refreshProfile(request);
  assert.deepEqual(cachedProfile, { attributes: [
    { key: "format", value: "detailed", evidence: winner.evidence },
    { key: "digest", value: true, evidence: winner.evidence },
  ] });
  const expected = { attributes: [{ key: "format", value: "brief", evidence: fallback.evidence }] };
  return { request, winner, fallback, cachedProfile, expected };
}

async function reconcileProfileRestore(client, { request, winner, fallback, cachedProfile, expected }) {
  const session = { acceptingTraffic: false, profile: cachedProfile };
  const readSessionProfile = () => session.acceptingTraffic ? session.profile : undefined;

  assert.deepEqual(await client.refreshProfile(request), cachedProfile, "The archive restores the deleted profile contributor.");
  assert.deepEqual(await client.get(winner.target), winner.current);
  assert.equal(readSessionProfile(), undefined);
  await client.delete(winner.target);
  await assert.rejects(client.get(winner.target), { status: 404, code: "not_found" });
  await assert.rejects(client.history(winner.target), { status: 404, code: "not_found" });
  assert.deepEqual(session.profile, cachedProfile, "The application's cached projection needs an explicit refresh.");
  assert.equal(readSessionProfile(), undefined);

  const refreshed = await client.refreshProfile(request);
  assert.deepEqual(refreshed, expected, "Reconciliation reveals the fallback and omits the unsupported key.");
  assert.deepEqual(await client.get(fallback.target), fallback.current);
  session.profile = refreshed;
  session.acceptingTraffic = true;
  assert.deepEqual(readSessionProfile(), expected, "The reopened session uses only the refreshed attributes and evidence.");
  report("profile refresh after scoped restore reconciliation replaced the cached projection with current fallback evidence before session traffic");
}

function assertDatabaseState(project, records) {
  assert.equal(sql(project, `
    SELECT array_agg(version ORDER BY version) = ARRAY[${migrationFiles.map((_, index) => index + 1).join(",")}] AND
      array_agg(checksum ORDER BY version) = ARRAY['${ledgerChecksums.join("','")}']
      FROM lucid_memory.schema_migrations;
    SELECT count(*) = 1 FROM lucid_memory.memories
     WHERE workspace_id = 'fixture-workspace' AND user_id = '${fixtures.user}' AND id = '${records.active.id}'
       AND deleted_at IS NULL AND source_ref = '${fixtures.activeRef}' AND edit_revision = '${records.revision}'
       AND EXISTS (
         SELECT 1 FROM lucid_memory.memory_revisions AS retained
         WHERE retained.workspace_id = memories.workspace_id AND retained.user_id = memories.user_id
           AND retained.memory_id = memories.id AND retained.revision = '${records.previous.revision}'
           AND retained.text = '${fixtures.activeBefore}'
       );
    SELECT count(*) = 1 FROM lucid_memory.memories
     WHERE workspace_id = 'fixture-workspace' AND user_id = '${fixtures.user}' AND id = '${records.deleted.id}'
       AND ${scrubbedTombstone};
    SELECT count(*) = 2 FROM lucid_memory.add_receipts
     WHERE workspace_id = 'fixture-workspace' AND user_id = '${fixtures.user}'
       AND memory_id IN ('${records.active.id}', '${records.deleted.id}');
  `), "t\nt\nt\nt", "Schema ledger, active reference, content-free tombstone and both receipts remain.");
}

async function assertLiveState(url, records) {
  const active = await request(url, byId(records.active.id), 200);
  assert.equal(active.id, records.active.id);
  assert.equal(active.source_ref, fixtures.activeRef);
  assert.equal(active.created_at, records.active.created_at);
  const nextMillisecond = new Date(Date.parse(active.created_at) + 1).toISOString();
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef, undefined, active.created_at)).items.map(({ id }) => id),
    [records.active.id]);
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef, undefined, nextMillisecond)).items, []);
  assert.deepEqual((await search(url, fixtures.deleted, fixtures.deletedRef, undefined, records.deleted.created_at)).items, []);
  const exactMetadata = { key: "Restored.Label", value: "" };
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef, undefined, active.created_at, exactMetadata))
    .items.map(({ id }) => id), [records.active.id]);
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef, undefined, active.created_at, { key: "fixture", value: "true" })).items, []);
  assert.deepEqual((await search(url, fixtures.deleted, fixtures.deletedRef, undefined, undefined, exactMetadata)).items, []);
  assert.equal(active.revision, records.revision);
  const historyPath = (id) => `${endpoint}/${id}/previous?user_id=${fixtures.user}`;
  assert.deepEqual(await request(url, historyPath(records.active.id), 200),
    { current_revision: records.revision, previous: records.previous });
  await request(url, historyPath(records.deleted.id), 404);
  assert.deepEqual((await search(url, fixtures.activeBefore)).items, []);
  const stale = await request(url, byId(records.active.id), 409, {
    method: "PATCH", body: { text: "stale retained-volume draft", if_revision: records.active.id },
  });
  assert.equal(stale.error.code, "revision_conflict");
  await request(url, byId(records.active.id, fixtures.otherUser), 404);
  await request(url, byId(records.active.id), 401, { userKey: random() });
  await request(url, byId(records.deleted.id), 404);
  assert.deepEqual((await search(url, fixtures.active)).items.map((item) => item.id), [records.active.id]);
  assert.deepEqual((await search(url, fixtures.deleted)).items, []);
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef)).items.map((item) => item.id), [records.active.id]);
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef.toLowerCase())).items, []);
  assert.deepEqual((await search(url, fixtures.deleted, fixtures.deletedRef)).items, []);
  assert.deepEqual(await add(url, fixtures.activeKey, fixtures.activeBefore), records.active);
  assert.deepEqual(await add(url, fixtures.deletedKey, fixtures.deleted), records.deleted);
  await request(url, byId(records.deleted.id), 204, { method: "DELETE" });
  await request(url, byId(records.deleted.id), 404);
}

function applySqlFile(project, name, expected = 0) {
  console.log(`Applying ${name} to fixture project ${project}.`);
  compose(project, sqlClient, { input: readFileSync(`ops/postgres/${name}`), show: true, expected });
}

function startDatabase(project) {
  compose(project, ["build", "db"], { show: true });
  const imageId = docker(["image", "inspect", "--format", "{{.Id}}", databaseImage(project)]);
  assert.match(imageId, /^sha256:[a-f0-9]{64}$/);
  compose(project, ["up", "-d", "--no-build", "--wait", "--wait-timeout", "75", "db"], { show: true });
  const id = compose(project, ["ps", "-q", "db"]);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(docker(["inspect", "--format", "{{.Image}}", id]), imageId,
    "Running database image differs from its verified build.");
  assert.equal(docker(["inspect", "--format", "{{json .HostConfig.PortBindings}}", id]), "{}",
    "The database cannot publish a port.");
  const installed = compose(project, ["exec", "-T", "db", "dpkg-query", "-W",
    "-f=${Package}\\t${Version}\\n", ...Object.keys(postgresPackages)]);
  assert.deepEqual(Object.fromEntries(installed.split("\n").map((line) => line.split("\t"))), postgresPackages,
    "The running PostgreSQL image must contain the pinned Debian fixes.");
  const links = compose(project, ["exec", "-T", "db", "sh", "-ec", 'ldd "$(command -v postgres)"']);
  assert.match(links, /\blibzstd\.so\.1\s*=>\s*\//, "PostgreSQL must link the installed libzstd library.");
  const [runningUid, postgresUid] = compose(project, ["exec", "-T", "db", "sh", "-ec",
    'awk \'/^Uid:/ { print $2 }\' /proc/1/status; id -u postgres']).split("\n");
  assert.match(postgresUid, /^[1-9][0-9]*$/);
  assert.equal(runningUid, postgresUid, "PostgreSQL must run as the unprivileged database user.");
  const version = sql(project, "SHOW server_version;").split(" ")[0];
  assert.match(version, /^16\.\d+$/);
  report(`patched PostgreSQL ${version} image ${imageId} runs as postgres with four pinned Debian fixes and linked libzstd`);
  return version;
}

function buildRevision(directory, revision) {
  assert.match(revision, /^[a-f0-9]{40}$/);
  const label = "org.opencontainers.image.revision";
  docker(["build", "--no-cache", "--file", join(directory, "ops/Memory.Dockerfile"),
    "--tag", image(baseName), "--label", `${label}=${revision}`, directory], { show: true });
  const [id, actualRevision] = docker(["image", "inspect", "--format",
    `{{.Id}} {{index .Config.Labels "${label}"}}`, image(baseName)]).split(" ");
  assert.match(id, /^sha256:[a-f0-9]{64}$/);
  assert.equal(actualRevision, revision, "Built image revision differs from the archived source.");
  return id;
}

function databaseIdentity(project) {
  const id = compose(project, ["ps", "-q", "db"]);
  assert.match(id, /^[0-9a-f]{64}$/);
  const resources = docker(["inspect", "--format",
    "{{range .Mounts}}{{.Name}} {{end}}{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}", id]);
  assert.equal(resources, `${project}_memory-data ${project}_default`, "Database uses only its owned volume and network.");
  return id;
}

function startRevision(project, expectedImage) {
  compose(project, ["up", "-d", "--no-build", "--no-deps", "--force-recreate", "--wait", "--wait-timeout", "75", "service"], { show: true });
  const id = compose(project, ["ps", "-q", "service"]);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(docker(["inspect", "--format", "{{.Image}}", id]), expectedImage, "Running service image differs from its verified build.");
  return serviceUrl(project);
}

function assertMigrationResult(project, command, outcome, expected = 0, config = []) {
  const report = compose(project, [...config, "run", "--rm", "--no-deps", "--pull", "never", "migrate", command], { expected });
  // Keep unexpected subprocess output out of the assertion evidence.
  assert.ok(report.split("\n").includes(JSON.stringify({ event: "database_status", status: outcome })),
    `Expected the fixture binary to report ${outcome}.`);
}

const v1Projection = ({ id, user_id, text, metadata, created_at, updated_at }) =>
  ({ id, user_id, text, metadata, created_at, updated_at });

async function runEarlierImageRollback(earlierDirectory, earlier, candidate) {
  const sha256 = (data) => createHash("sha256").update(data).digest("hex");
  const originalMigrations = migrationFiles.slice(0, earlierSchema);
  const earlierChecksums = originalMigrations.map((file) =>
    sha256(readFileSync(join(earlierDirectory, "packages/server/migrations", file))));
  assert.deepEqual(earlierChecksums, ledgerChecksums.slice(0, earlierSchema), "Earlier migration bytes must be unchanged.");
  owned.add(baseName);
  owned.add(restored);
  const earlierImage = buildRevision(earlierDirectory, earlier);
  const imageChecksums = docker(["run", "--rm", "--network=none", "--entrypoint=sh", earlierImage, "-ec",
    "sha256sum packages/server/dist/migrations/*.sql"]).split("\n");
  assert.deepEqual(imageChecksums, originalMigrations.map((file, index) =>
    `${earlierChecksums[index]}  packages/server/dist/migrations/${file}`),
  "Earlier image must contain exactly its archived migrations.");
  docker(["image", "tag", earlierImage, image(restored)]);
  report(`archived earlier source ${earlier} built image ${earlierImage} with ${earlierSchema} verified migrations`);

  const postgres = startDatabase(baseName);
  const earlierDatabase = databaseIdentity(baseName);
  applySqlFile(baseName, "bootstrap.sql");
  assertMigrationResult(baseName, "migrate", "ready");
  applySqlFile(baseName, "grant-runtime.sql");
  assertRuntimePrivileges(baseName);
  const oldUrl = startRevision(baseName, earlierImage);
  const ledger = (project) => sql(project, "SELECT version, checksum, applied_at FROM lucid_memory.schema_migrations ORDER BY version;").split("\n");
  const versions = (rows) => rows.map((row) => row.split("|").slice(0, 2).join("|"));
  const originalLedger = ledger(baseName);
  assert.deepEqual(versions(originalLedger), earlierChecksums.map((checksum, index) => `${index + 1}|${checksum}`));

  const legacyAdd = earlierSchema === 4 ? add : (url, replay, text) => request(url, endpoint, 201, {
    method: "POST", replay, body: { user_id: fixtures.user, text, metadata: { earlier: true } },
  });
  const active = await legacyAdd(oldUrl, fixtures.activeKey, fixtures.activeBefore);
  const deleted = await legacyAdd(oldUrl, fixtures.deletedKey, fixtures.deleted);
  for (const receipt of [active, deleted]) {
    assert.match(receipt.id, /^[a-f0-9-]{36}$/);
    assert.deepEqual(Object.keys(receipt).sort(), ["created_at", "id"]);
  }
  const editMetadata = earlierSchema === 4 ? { fixture: true, "Restored.Label": "" } : { updated: true };
  const editLegacy = (id, text) => request(oldUrl, byId(id), 200, {
    method: "PATCH", body: { text, metadata: editMetadata,
      ...(earlierSchema === 4 ? { if_revision: id, retain_previous: true } : {}) },
  });
  const previous = earlierSchema === 4 ? await request(oldUrl, byId(active.id), 200) : undefined;
  const edited = await editLegacy(active.id, fixtures.active);
  const records = previous ? { active, deleted, revision: edited.revision, previous: {
    revision: previous.revision, text: previous.text, metadata: previous.metadata, updated_at: previous.updated_at,
  } } : undefined;
  if (records) {
    assert.notEqual(records.revision, records.previous.revision);
    const editedDeleted = await editLegacy(deleted.id, "retained before the fixture deletion");
    assert.notEqual(editedDeleted.revision, deleted.id);
    const deletedHistory = await request(oldUrl, `${endpoint}/${deleted.id}/previous?user_id=${fixtures.user}`, 200);
    assert.equal(deletedHistory.previous?.revision, deleted.id);
  }
  assert.ok(edited.id === active.id && edited.created_at === active.created_at && edited.user_id === fixtures.user &&
    edited.text === fixtures.active && isDeepStrictEqual(edited.metadata, editMetadata),
  "The earlier edit must preserve identity and write its requested text and metadata.");
  await request(oldUrl, byId(deleted.id), 204, { method: "DELETE" });

  const receiptDigest = (project) => sql(project, `
    SELECT encode(sha256(convert_to(string_agg(row_to_json(r)::text, '|' ORDER BY memory_id), 'UTF8')), 'hex')
    FROM lucid_memory.add_receipts r
    WHERE workspace_id = 'fixture-workspace' AND user_id = '${fixtures.user}'
      AND idempotency_key IN ('${fixtures.activeKey}', '${fixtures.deletedKey}');
  `);
  const originalReceipts = receiptDigest(baseName);
  assert.match(originalReceipts, /^[a-f0-9]{64}$/);

  async function checkLegacyState(project, url, schema) {
    const live = await request(url, byId(active.id), 200);
    assert.ok(isDeepStrictEqual(v1Projection(live), v1Projection(edited)), "Live ID, timestamps, scope or edited content changed.");
    assert.equal(live.revision, schema === 1 ? undefined : (records?.revision ?? active.id),
      "Unexpected revision for the historical row.");
    if (records) {
      await assertLiveState(url, records);
      if (schema > earlierSchema) {
        await assertDatabaseState(project, records);
        const historyPath = (id) => `${endpoint}/${id}/history?user_id=${fixtures.user}`;
        assert.deepEqual(await request(url, historyPath(active.id), 200),
          { current_revision: records.revision, items: [records.previous] });
        await request(url, historyPath(deleted.id), 404);
      }
    }
    await request(url, byId(active.id, fixtures.otherUser), 404);
    assert.ok(isDeepStrictEqual(await legacyAdd(url, fixtures.activeKey, fixtures.activeBefore), active),
      "Active legacy replay must return the original content-free receipt.");
    assert.ok(isDeepStrictEqual(await legacyAdd(url, fixtures.deletedKey, fixtures.deleted), deleted),
      "Deleted legacy replay must return the original content-free receipt.");
    await request(url, byId(deleted.id), 404);
    const listed = await request(url, `${endpoint}?user_id=${fixtures.user}`, 200);
    assert.deepEqual(listed.items.map(({ id }) => id), [active.id]);
    assert.deepEqual((await search(url, fixtures.active)).items.map(({ id }) => id), [active.id]);
    assert.deepEqual((await search(url, fixtures.activeBefore)).items.map(({ id }) => id), []);
    assert.deepEqual((await search(url, fixtures.deleted)).items.map(({ id }) => id), []);
    assert.equal(sql(project, `
      SELECT count(*) = 1 FROM lucid_memory.memories
      WHERE workspace_id = 'fixture-workspace' AND user_id = '${fixtures.user}' AND id = '${deleted.id}'
        AND deleted_at IS NOT NULL AND text IS NULL AND metadata IS NULL AND search_vector IS NULL
        ${schema >= 4 ? "AND source_ref IS NULL AND edit_revision IS NULL" : ""}
        ${schema >= 4 && schema < 20 ? `AND previous_revision IS NULL AND previous_text IS NULL
          AND previous_metadata IS NULL AND previous_updated_at IS NULL` : ""}
        ${schema >= 20 ? `AND NOT EXISTS (
          SELECT 1 FROM lucid_memory.memory_revisions AS retained
          WHERE retained.workspace_id = memories.workspace_id AND retained.user_id = memories.user_id
            AND retained.memory_id = memories.id
        )` : ""};
      SELECT count(*) = 2 FROM lucid_memory.memories
      WHERE workspace_id = 'fixture-workspace' AND user_id = '${fixtures.user}';
      SELECT count(*) = 2 AND bool_and(
        (idempotency_key = '${fixtures.activeKey}' AND memory_id = '${active.id}')
        OR (idempotency_key = '${fixtures.deletedKey}' AND memory_id = '${deleted.id}')
      ) FROM lucid_memory.add_receipts
      WHERE workspace_id = 'fixture-workspace' AND user_id = '${fixtures.user}';
    `), "t\nt\nt", "Historical deletion, memory count or receipt linkage changed.");
    assert.equal(receiptDigest(project), originalReceipts, "The stored legacy receipts and fingerprints must remain identical.");
  }

  await checkLegacyState(baseName, oldUrl, earlierSchema);
  compose(baseName, ["stop", "service"], { show: true });
  const dump = compose(baseName, dumpArgs, { binary: true, show: true });
  assert.equal(dump.subarray(0, 5).toString(), "PGDMP");
  const backup = join(scratch, "earlier.dump");
  writeFileSync(backup, dump, { mode: 0o600 });
  const digest = sha256(dump);
  report(`earlier service wrote and edited fixture records on PostgreSQL ${postgres} and took a schema-${earlierSchema} archive with checksum ${digest}`);

  const currentImage = buildRevision(".", candidate);
  assert.notEqual(currentImage, earlierImage, "Earlier and current image IDs must differ.");
  assertMigrationResult(baseName, "status", "unmigrated", 1);
  assertMigrationResult(baseName, "migrate", "ready");
  applySqlFile(baseName, "grant-runtime.sql");
  assertRuntimePrivileges(baseName);
  assert.equal(databaseIdentity(baseName), earlierDatabase, "Candidate must upgrade the same original database.");
  const upgradedLedger = ledger(baseName);
  assert.deepEqual(versions(upgradedLedger), ledgerChecksums.map((checksum, index) => `${index + 1}|${checksum}`));
  assert.deepEqual(upgradedLedger.slice(0, earlierSchema), originalLedger);
  const upgradedUrl = startRevision(baseName, currentImage);
  await checkLegacyState(baseName, upgradedUrl, migrationFiles.length);
  const upgradedRecord = await request(upgradedUrl, byId(active.id), 200);
  const override = join(scratch, "earlier-migrate.yaml");
  writeFileSync(override, `services:\n  migrate:\n    image: ${image(restored)}\n`, { mode: 0o600 });
  assertMigrationResult(baseName, "status", "incompatible", 1, ["--file", "compose.yaml", "--file", override]);
  const postBackup = await legacyAdd(upgradedUrl, "after-backup-key", "afterbackupfixture");
  assert.match(postBackup.id, /^[a-f0-9-]{36}$/);
  await request(upgradedUrl, byId(postBackup.id), 200);
  report(`candidate image ${currentImage} upgraded the original to schema ${migrationFiles.length} and the earlier binary refused the upgraded ledger`);

  const restoreStarted = Date.now();
  assert.equal(docker(["image", "inspect", "--format", "{{.Id}}", image(restored)]), earlierImage,
    "Rollback target must retain the verified earlier image.");
  assert.equal(startDatabase(restored), postgres);
  assert.notEqual(databaseIdentity(restored), earlierDatabase);
  applySqlFile(restored, "bootstrap.sql");
  assert.equal(sql(restored, "SELECT to_regnamespace('lucid_memory') IS NULL;"), "t");
  const input = readFileSync(backup);
  assert.equal(sha256(input), digest, "Rollback requires the original verified pre-upgrade archive.");
  compose(restored, restoreArgs, { input, show: true, checkRestore: assertRestoreSuccess });
  applySqlFile(restored, "grant-runtime.sql");
  assertRuntimePrivileges(restored);
  assert.deepEqual(ledger(restored), originalLedger);
  const rolledBackUrl = startRevision(restored, earlierImage);
  assert.notEqual(rolledBackUrl, upgradedUrl);
  assert.ok(serviceKeys.get(rolledBackUrl) !== serviceKeys.get(upgradedUrl), "Rollback and upgrade credentials must differ.");
  await request(rolledBackUrl, byId(active.id), 401, { userKey: serviceKeys.get(upgradedUrl) });
  await checkLegacyState(restored, rolledBackUrl, earlierSchema);
  await request(rolledBackUrl, byId(postBackup.id), 404);
  assert.deepEqual((await search(rolledBackUrl, "afterbackupfixture")).items.map(({ id }) => id), []);
  assert.deepEqual((await search(upgradedUrl, "afterbackupfixture")).items.map(({ id }) => id), [postBackup.id]);
  assert.deepEqual(ledger(baseName), upgradedLedger);
  assert.ok(isDeepStrictEqual(await request(upgradedUrl, byId(active.id), 200), upgradedRecord),
    "Restoring the earlier database must preserve the upgraded source record.");
  await request(upgradedUrl, "/ready", 200);
  report(`earlier image ${earlierImage} restored schema ${earlierSchema} in ${((Date.now() - restoreStarted) / 1000).toFixed(1)} seconds and the post-backup record remained only on the upgrade`);
}

async function verifyRelease() {
  owned.add(baseName);
  docker(["compose", "version"], { show: true });
  compose(baseName, ["build", "--no-cache", "service"], { show: true });
  const imageId = docker(["image", "inspect", "--format", "{{.Id}}", image(baseName)]);
  assert.match(imageId, /^sha256:[a-f0-9]{64}$/);
  const packageManagers = docker(["run", "--rm", "--network=none", "--entrypoint=sh", image(baseName), "-ec", [
    'for tool in npm npx yarn yarnpkg corepack; do if command -v "$tool" >/dev/null; then printf "%s\\n" "$tool"; fi; done',
    'for path in /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn*; do ' +
      'if test -e "$path" || test -L "$path"; then printf "%s\\n" "$path"; fi; done',
  ].join("\n")]);
  assert.equal(packageManagers, "", "The service image must exclude build-time JavaScript package managers.");
  report("service runtime excludes npm, npx, Yarn and Corepack");
  const metadata = docker(["run", "--rm", "--network=none", "--entrypoint=sh", image(baseName), "-ec", [
    "test \"$(id -u)\" -ne 0", "test -s /usr/local/LICENSE",
    "test -s /app/LICENSE", "test -s /app/memory-service.txt",
    'while read -r package version; do test -s "/usr/share/doc/${package%%:*}/copyright" || exit 1; ' +
      "done </usr/local/share/memory-os-packages.tsv",
    "test ! -e /app/node_modules/typescript", "test ! -e /app/node_modules/react",
    "test ! -e /app/.env", "node --version", "wc -l </usr/local/share/memory-os-packages.tsv",
    "sha256sum /app/memory-service.txt",
  ].join(" && ")]);
  const [nodeVersion, osPackages, noticeSum] = metadata.split("\n");
  const packageTree = `
    import { readdirSync, existsSync } from "node:fs";
    const packages = [];
    function list(directory, scoped = false) {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const path = directory + "/" + entry.name;
        if (!scoped && entry.name.startsWith("@")) list(path, true);
        else {
          packages.push(path);
          if (existsSync(path + "/node_modules")) list(path + "/node_modules");
        }
      }
    }
    list("node_modules");
    console.log(JSON.stringify(packages.sort()));
  `;
  const installed = docker(["run", "--rm", "--network=none", "--entrypoint=node", image(baseName),
    "--input-type=module", "-e", packageTree]);
  const expectedPackages = JSON.parse(readFileSync("notices/memory-service-npm.json", "utf8"));
  assert.deepEqual(JSON.parse(installed), expectedPackages, "Runtime package tree must match the locked notice inventory.");
  assert.match(nodeVersion, /^v24\./);
  assert.ok(Number(osPackages) > 0);
  assert.equal(noticeSum.split(" ")[0], createHash("sha256").update(readFileSync("notices/memory-service.txt")).digest("hex"));
  report(`locked service image ${imageId}, non-root ${nodeVersion}, ${osPackages} OS package records with copyright files, ${expectedPackages.length} locked npm dependencies and matching notices`);

  const projectNotice = docker(["run", "--rm", "--network=none", "--entrypoint=sh", imageId, "-ec", [
    "test -f /app/NOTICE", "test ! -L /app/NOTICE",
    'test "$(stat -c "%u:%g:%a" /app/NOTICE)" = 0:0:444', "cat /app/NOTICE",
  ].join(" && ")], { binary: true });
  assert.deepEqual(projectNotice, readFileSync("NOTICE"), "Memory service image must contain the exact project NOTICE.");
  report(`service image ${imageId} contains the exact project NOTICE at /app/NOTICE`);

  const postgresVersion = startDatabase(baseName);
  applySqlFile(baseName, "bootstrap.sql");
  applySqlFile(baseName, "bootstrap.sql", 3);
  const databaseLogs = compose(baseName, ["logs", "--no-color", "db"], { privateOutput: true });
  const { settings } = projects.get(baseName);
  assert.ok(databaseLogs.includes('role "memory_migrator" already exists'), "The repeated bootstrap must fail for the expected reason.");
  assert.ok(!databaseLogs.includes(settings.MEMORY_MIGRATION_PASSWORD) &&
    !databaseLogs.includes(settings.MEMORY_RUNTIME_PASSWORD), "Database errors must omit fixture passwords.");
  report("failed repeated role bootstrap did not disclose its credentials in database logs");
  compose(baseName, ["up", "-d", "--no-build", "service"], { show: true });
  let url = serviceUrl(baseName);
  await waitFor(url, "/health", 200);
  await waitFor(url, "/ready", 503);
  const runtimeStatus = (expected = 0) =>
    compose(baseName, ["run", "--rm", "--no-deps", "service", "status"], { expected });
  assert.match(runtimeStatus(1), /"status":"unmigrated"/);
  assert.equal(sql(baseName, "SELECT to_regnamespace('lucid_memory') IS NULL;"), "t");
  report(`fresh PostgreSQL ${postgresVersion}, private database port, liveness 200 and readiness 503 before explicit migration`);

  const migrate = () => compose(baseName, ["run", "--rm", "--no-deps", "migrate"], { show: true });
  assert.match(migrate(), /"status":"ready"/);
  const applied = sql(baseName, "SELECT version, checksum, applied_at FROM lucid_memory.schema_migrations;");
  assert.match(migrate(), /"status":"ready"/);
  assert.equal(sql(baseName, "SELECT version, checksum, applied_at FROM lucid_memory.schema_migrations;"), applied);
  await waitFor(url, "/ready", 503);
  assert.match(runtimeStatus(1), /"status":"unavailable"/);
  applySqlFile(baseName, "grant-runtime.sql");
  assertRuntimePrivileges(baseName);
  assert.match(runtimeStatus(), /"status":"ready"/);
  await waitFor(url, "/ready", 200);
  report("explicit repeat migration preserved ledger and scoped runtime grants enabled readiness");
  report("the runtime status command distinguished an unmigrated database, missing grants and ready storage");
  const composeSettings = () =>
    JSON.parse(compose(baseName, ["config", "--format", "json"], { privateOutput: true })).services.service.environment;
  const { path: settingsPath } = projects.get(baseName);
  assert.equal(composeSettings().MEMORY_POINT_IN_TIME_READS, "false");
  assert.equal(composeSettings().MEMORY_HISTORY_RETENTION_DAYS, "");
  assert.equal(composeSettings().MEMORY_LEXICAL_RECALL_RECEIPTS, "false");
  const defaultSettings = readFileSync(settingsPath, "utf8");
  try {
    writeFileSync(settingsPath, defaultSettings +
      "MEMORY_POINT_IN_TIME_READS=true\nMEMORY_HISTORY_RETENTION_DAYS=14\nMEMORY_LEXICAL_RECALL_RECEIPTS=true\n", { mode: 0o600 });
    assert.equal(composeSettings().MEMORY_POINT_IN_TIME_READS, "true");
    assert.equal(composeSettings().MEMORY_HISTORY_RETENTION_DAYS, "14");
    assert.equal(composeSettings().MEMORY_LEXICAL_RECALL_RECEIPTS, "true");
  } finally {
    writeFileSync(settingsPath, defaultSettings, { mode: 0o600 });
  }
  const verifyDiagnosticReplay = verifyRollback ? await verifyPostgresDiagnostics(baseName, url) : undefined;

  const active = await add(url, fixtures.activeKey, fixtures.activeBefore);
  const deleted = await add(url, fixtures.deletedKey, fixtures.deleted);
  for (const record of [active, deleted]) assert.match(record.id, /^[a-f0-9-]{36}$/);
  const revise = (base, record, revision, text, retain = false) =>
    request(base, byId(record.id), 200, { method: "PATCH",
      body: { text, if_revision: revision, ...(retain ? { retain_previous: true } : {}) },
    });
  const activeRecord = await request(url, byId(active.id), 200);
  const deletedRecord = await request(url, byId(deleted.id), 200);
  const editedActive = await revise(url, active, activeRecord.revision, fixtures.active, true);
  const editedDeleted = await revise(url, deleted, deletedRecord.revision, fixtures.deleted, true);
  assert.match(editedActive.revision, /^[a-f0-9-]{36}$/);
  assert.notEqual(editedActive.revision, activeRecord.revision);
  assert.notEqual(editedDeleted.revision, deletedRecord.revision);
  const records = { active, deleted, revision: editedActive.revision, previous: {
    revision: activeRecord.revision, text: activeRecord.text, metadata: activeRecord.metadata, updated_at: activeRecord.updated_at,
  } };
  await request(url, byId(deleted.id), 204, { method: "DELETE" });
  assertDatabaseState(baseName, records);

  const volume = `${baseName}_memory-data`;
  const volumeIdentity = () => docker(["volume", "inspect", "--format", "{{.CreatedAt}} {{.Mountpoint}}", volume]);
  const before = volumeIdentity();
  compose(baseName, ["down"], { show: true });
  assert.equal(volumeIdentity(), before);
  compose(baseName, ["up", "-d", "--no-build", "--wait", "--wait-timeout", "75", "service"], { show: true });
  assert.equal(volumeIdentity(), before);
  url = serviceUrl(baseName);
  await assertLiveState(url, records);
  assertDatabaseState(baseName, records);
  report("Compose down and up retained the live scoped record, content-free deletion and replay receipts");
  if (verifyDiagnosticReplay) {
    assert.equal(sql(baseName, "SHOW log_destination; SHOW log_error_verbosity;"), "stderr\nterse",
      "The recreated database uses terse stderr logging on the retained volume.");
    await verifyDiagnosticReplay(url);
    console.log("PostgreSQL diagnostics verified: rejected row details stayed private and the accepted retry replayed after database recreation on the retained volume.");
  }

  const deletionUser = "fixture-post-backup-delete";
  const deletionRequest = {
    method: "POST", replay: "fixture-deletion-after-backup",
    body: { user_id: deletionUser, text: "reconcileprior", metadata: { fixture: true }, source_ref: "Compose.Reconcile-03" },
  };
  const deletionReceipt = await request(url, endpoint, 201, deletionRequest);
  assert.match(deletionReceipt.id, /^[a-f0-9-]{36}$/);
  const deletionPath = byId(deletionReceipt.id, deletionUser);
  const deletionHistory = `${endpoint}/${deletionReceipt.id}/previous?user_id=${deletionUser}`;
  const beforeDeletionEdit = await request(url, deletionPath, 200);
  const deletionSnapshot = await request(url, deletionPath, 200, {
    method: "PATCH", body: { text: "reconcilelive", if_revision: beforeDeletionEdit.revision, retain_previous: true },
  });
  const archivedHistory = await request(url, deletionHistory, 200);
  assert.equal(archivedHistory.previous?.revision, beforeDeletionEdit.revision);

  // Earlier-image rollback runs from an archived source tree without built SDKs.
  const { createMemoryClient } = await import("@lucidllm/memory");
  const clientFor = (baseUrl) => createMemoryClient({ baseUrl, apiKey: serviceKeys.get(baseUrl) });
  const sourceClient = clientFor(url);
  const retention = await prepareRetentionRestore(sourceClient);
  const profile = await prepareProfileRestore(sourceClient);
  const archived = await prepareErasure(sourceClient, "fixture-archived-erasure");
  await sourceClient.eraseMemory(archived.erasure);
  archived.evidence = committedErasureEvidence(baseName, archived);
  await verifyErasureReads(sourceClient, archived, true);
  const pending = await prepareErasure(sourceClient, "fixture-post-backup-erasure");
  pending.hold = { userId: pending.target.userId, held: true, idempotencyKey: random() };
  pending.before = await applyErasureHold(baseName, sourceClient, pending.before, pending.hold);
  const backup = join(scratch, "memory.dump");
  const dump = compose(baseName, dumpArgs, { binary: true, show: true });
  assert.equal(dump.subarray(0, 5).toString(), "PGDMP");
  writeFileSync(backup, dump, { mode: 0o600 });
  const digest = createHash("sha256").update(dump).digest("hex");
  await request(url, deletionPath, 204, { method: "DELETE" });
  await request(url, deletionPath, 404);
  pending.release = { userId: pending.target.userId, held: false, idempotencyKey: random() };
  const released = await applyErasureHold(baseName, sourceClient, pending.before, pending.release);
  await sourceClient.eraseMemory(pending.erasure);
  const sourceEvidence = committedErasureEvidence(baseName, { ...pending, before: released });
  await verifyErasureReads(sourceClient, pending, true);
  const confirmedRetention = await confirmRetentionAfterBackup(retention);
  await sourceClient.delete(profile.winner.target);
  await assert.rejects(sourceClient.get(profile.winner.target), { status: 404, code: "not_found" });
  assert.deepEqual(await sourceClient.refreshProfile(profile.request), profile.expected);
  const restoreStarted = Date.now();
  owned.add(restored);
  docker(["image", "tag", image(baseName), image(restored)]);
  assert.equal(startDatabase(restored), postgresVersion);
  applySqlFile(restored, "bootstrap.sql");
  assert.equal(sql(restored, "SELECT to_regnamespace('lucid_memory') IS NULL;"), "t");
  const input = readFileSync(backup);
  assert.equal(createHash("sha256").update(input).digest("hex"), digest, "Restore requires a verified archive checksum.");
  if (verifyRollback) {
    verifyRestoreRollback((statement) => sql(restored, statement),
      () => compose(restored, restoreArgs, { input, checkRestore: assertRestoreFault }));
    assert.equal(createHash("sha256").update(input).digest("hex"), digest, "Retry uses the same verified archive bytes.");
    await request(url, "/ready", 200);
  }
  compose(restored, restoreArgs, { input, show: true, checkRestore: assertRestoreSuccess });
  applySqlFile(restored, "grant-runtime.sql");
  assertRuntimePrivileges(restored);
  assert.equal(sql(restored, "SELECT version, checksum, applied_at FROM lucid_memory.schema_migrations;"), applied);
  compose(restored, ["up", "-d", "--no-build", "--wait", "--wait-timeout", "75", "service"], { show: true });
  let restoreUrl = serviceUrl(restored);
  assert.notEqual(restoreUrl, url);
  assert.notEqual(serviceKeys.get(restoreUrl), serviceKeys.get(url));
  await request(restoreUrl, byId(records.active.id), 401, { userKey: serviceKeys.get(url) });

  assert.ok(isDeepStrictEqual(await request(restoreUrl, deletionPath, 200), deletionSnapshot),
    "The isolated archive predates the deletion and restores the exact live record.");
  assert.ok(isDeepStrictEqual(await request(restoreUrl, deletionHistory, 200), archivedHistory),
    "The isolated archive still has the retained predecessor.");
  await request(restoreUrl, deletionPath, 204, { method: "DELETE" });
  for (const [project, base] of [[restored, restoreUrl], [baseName, url]]) {
    const replayed = await request(base, endpoint, 201, deletionRequest);
    assert.ok(isDeepStrictEqual(replayed, deletionReceipt), "Reconciliation retains the original create receipt.");
    await request(base, deletionPath, 404);
    await request(base, deletionHistory, 404);
    const listed = await request(base, `${endpoint}?user_id=${deletionUser}`, 200);
    const searched = await request(base, `${endpoint}/search`, 200, {
      method: "POST", body: { user_id: deletionUser, query: "reconcilelive" },
    });
    assert.equal(listed.items.length, 0, "Reconciled deletion stays absent from the scoped list.");
    assert.equal(searched.items.length, 0, "Reconciled deletion stays absent from scoped search.");
    assert.equal(sql(project, `
      SELECT count(*) = 1 AND bool_and(id = '${deletionReceipt.id}' AND ${scrubbedTombstone})
        FROM lucid_memory.memories WHERE workspace_id = 'fixture-workspace' AND user_id = '${deletionUser}';
      SELECT count(*) = 1 AND bool_and(memory_id = '${deletionReceipt.id}'
          AND idempotency_key = '${deletionRequest.replay}' AND created_at = '${deletionReceipt.created_at}'::timestamptz)
        FROM lucid_memory.add_receipts
        WHERE workspace_id = 'fixture-workspace' AND user_id = '${deletionUser}';
    `), "t\nt", "Reconciled deletion scrubs the persisted record and retains its exact receipt.");
  }
  report("post-backup deletion was reapplied to the isolated restore and its original receipt replay did not recreate the record");

  const restoredClient = clientFor(restoreUrl);
  await reconcileRetentionRestore(restoredClient, retention, confirmedRetention);
  await reconcileProfileRestore(restoredClient, profile);
  restoreUrl = await verifyRestoredErasures(clientFor, restoreUrl, archived, pending);
  await verifyErasureReads(sourceClient, pending, true);
  assert.deepEqual(erasureEvidence(baseName, pending.target.userId), sourceEvidence);
  report("post-backup erasure rejected a stale revision and reconciled once across concurrent requests and restart without changing the source");
  await assertLiveState(restoreUrl, records);
  assertDatabaseState(restored, records);
  await assertLiveState(url, records);
  report(`isolated restore from checksum ${digest} verified in ${((Date.now() - restoreStarted) / 1000).toFixed(1)} seconds; original remained available`);
  console.log("E01 verified: isolated Compose restore preserved the live reference and scrubbed tombstone with original replay.");
  const originalUpdate = await revise(url, active, records.revision, fixtures.active);
  const restoredUpdate = await revise(restoreUrl, active, records.revision, fixtures.active);
  assert.notEqual(restoredUpdate.revision, originalUpdate.revision);
  const divergent = await request(restoreUrl, byId(active.id), 409, {
    method: "PATCH", body: { text: "stale other branch draft", if_revision: originalUpdate.revision },
  });
  assert.equal(divergent.error.code, "revision_conflict");
  console.log("E02 verified: Compose restore retained the edit token and scrubbed tombstone and rejected stale tokens.");
  console.log("E03 verified: Compose restore preserved a live predecessor and an empty history for the deleted record.");
  console.log("E04 verified: Compose restore returned only live lexical matches for the exact source.");
  const plain = await search(restoreUrl, fixtures.active, fixtures.activeRef);
  const descriptor = { mode: "lexical", matched_on: "live_text", source_filter_applied: true };
  assert.deepEqual(await search(restoreUrl, fixtures.active, fixtures.activeRef, true), { items: plain.items, explanation: descriptor });
  assert.deepEqual(await search(restoreUrl, fixtures.deleted, fixtures.deletedRef, true), { items: [], explanation: descriptor });
  console.log("E06 verified: Compose restore preserved lexical explanation semantics for live and deleted records.");
  console.log("E09 verified: Compose restore preserved the inclusive persisted creation boundary and excluded deleted rows.");
  console.log("E11 verified: Compose restore preserved exact metadata string equality and excluded typed alternatives and deleted rows.");
  if (verifyRollback) console.log(restoreRollbackMarker);
}

let primary;
try {
  for (const project of [baseName, restored]) preflight(project);
  if (earlierSchema) await runEarlierImageRollback(...process.argv.slice(4));
  else await verifyRelease();
} catch (error) {
  primary = error;
  throw error;
} finally {
  cleanupComposeFixture(owned, {
    down: (project) => compose(project, ["down", "--volumes", "--remove-orphans"], { show: true }),
    untag: (project) => {
      const errors = [];
      for (const tag of fixtureImages(project)) {
        try {
          if (docker(["image", "ls", "--quiet", tag])) docker(["image", "rm", tag]);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "Remove only the owned fixture image tags.");
    },
    verifyEmpty: preflight,
    discardScratch: () => rmSync(scratch, { recursive: true, force: true }),
  }, primary);
}

if (earlierSchema) console.log("Earlier-image rollback verified and both owned projects cleaned.");
