import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createMemoryClient } from "@lucidllm/memory";
import { verifyRecallReceipts } from "../../examples/plain/dist/recall-receipts.js";
import { createServiceFixture, endpoint, error, request, sandboxDocker, status } from "./service-fixture.mjs";

const otherWorkspace = "other-conformance-workspace";
const otherUser = "different-conformance-subject";

function signingKey() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { format: "pem", type: "spki" },
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
  });
}

function offline(script, args, expected = 0) {
  const result = spawnSync(process.execPath, [`scripts/${script}.mjs`, ...args], {
    env: {}, encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, expected, `${script} exit status`);
  if (expected === 0) assert.ok(result.stderr === "", `${script} must succeed without diagnostics`);
  else if (script === "verify-withdrawal-audit") {
    assert.ok(result.stdout === "", "Rejected receipt must produce no output");
    assert.ok(result.stderr === "Withdrawal audit verification failed. Check the trusted checkpoint, event range and optional receipt.\n",
      "Rejected receipt must produce only the fixed verification error");
  } else {
    assert.ok(result.stdout === "", "Rejected bundle must produce no output");
    assert.ok(result.stderr === "Audit bundle check failed. Check the independently held checkpoints, keys and complete event range.\n",
      "Rejected bundle must produce only the fixed verification error");
  }
  return result.stdout;
}

async function captureRange(database, workspace, userId, after = "0") {
  // Select in canonical v1 bundle order independently of the CLI serializer.
  const { rows } = await database.query(`
    SELECT workspace_id, user_id, sequence::text, event_hash, format_version, operation,
      to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at,
      principal_id, approval_digest, effects, previous_hash
    FROM lucid_memory.withdrawal_audit_events
    WHERE workspace_id = $1 AND user_id = $2 AND sequence > $3::bigint
    ORDER BY withdrawal_audit_events.sequence
  `, [workspace, userId, after]);
  return rows;
}

function checkpointFor({ workspace_id, user_id, sequence, event_hash }) {
  return { workspace_id, user_id, sequence, event_hash };
}

async function proveGuideCaptures(container, prefix, suffix, anchor, fromArgs) {
  const guide = await readFile("docs/operations.md", "utf8");
  const genesis = [...guide.matchAll(/```sql\n(\\o (?:candidate-checkpoint|events)\.json\n[\s\S]*?)```/g)];
  assert.equal(genesis.length, 2, "Expected both genesis capture queries");
  const bounded = guide.split("#### Continue from a trusted checkpoint\n")[1]?.match(/<<'SQL'\n([\s\S]*?)\nSQL\n/);
  assert.ok(bounded, "Expected the bounded capture query");

  // Pass only psql input to the disposable database container. Each attempt gets fresh output files.
  function capture(sql, workspace, subject, ...options) {
    const directory = sandboxDocker("exec", "--user", "postgres", container, "mktemp", "-d");
    const files = sandboxDocker("exec", "--user", "postgres", "--workdir", directory, container, "sh", "-ec", `
      sql=$1
      shift
      printf '%s\\n' "$sql" | psql -XqAt -U "$POSTGRES_USER" -d "$POSTGRES_DB" --set=ON_ERROR_STOP=1 "$@"
      ls -1
    `, "capture", sql, `--set=workspace=${workspace}`, `--set=subject=${subject}`, ...options);
    const read = (file) => JSON.parse(sandboxDocker("exec", container, "cat", `${directory}/${file}`));
    return { files: files.split("\n"), read };
  }

  const start = checkpointFor(prefix.at(-1));
  const { workspace_id: workspace, user_id: subject } = start;
  assert.equal(start.sequence, "2");
  const head = suffix.at(-1);
  const checkpoint = checkpointFor(head);
  const queries = genesis.map((match) => match[1]).join("\n");
  const full = capture(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n${queries}\nCOMMIT;`, workspace, subject);
  assert.deepEqual(full.read("candidate-checkpoint.json"), checkpoint);
  assert.deepEqual(full.read("events.json"), [...prefix, ...suffix]);

  const resume = (from, limit = 1000) => capture(bounded[1], from.workspace_id, from.user_id,
    `--set=start_sequence=${from.sequence}`, `--set=start_hash=${from.event_hash}`, `--set=batch_limit=${limit}`);
  const observation = (from, pending, status = "ready") => ({
    status, workspace_id: workspace, user_id: subject, from_exclusive: from.sequence,
    observed_through: head.sequence, observed_event_hash: head.event_hash,
    pending_at_capture: pending === null ? null : String(pending),
  });
  const genesisStart = { ...start, sequence: "0", event_hash: "0".repeat(64) };
  const fromGenesis = resume(genesisStart);
  assert.deepEqual(fromGenesis.read("observation.json"), observation(genesisStart, prefix.length + suffix.length));
  assert.deepEqual(fromGenesis.read("candidate.json"), checkpoint);
  assert.deepEqual(fromGenesis.read("range.json"), [...prefix, ...suffix]);

  for (const invalid of [
    { ...start, event_hash: head.event_hash },
    { ...checkpoint, sequence: String(BigInt(head.sequence) + 1n) },
    { ...genesisStart, event_hash: start.event_hash },
  ]) {
    const rejected = resume(invalid);
    assert.deepEqual(rejected.files, ["observation.json"]);
    assert.deepEqual(rejected.read("observation.json"), observation(invalid, null, "start_mismatch"));
  }

  const continued = resume(start);
  assert.deepEqual(continued.read("observation.json"), observation(start, suffix.length));
  assert.deepEqual(continued.read("candidate.json"), checkpoint);
  assert.deepEqual(continued.read("range.json"), suffix);
  for (const rejected of [resume({ ...start, workspace_id: otherWorkspace }),
    resume({ ...start, user_id: otherUser })]) {
    assert.deepEqual(rejected.files, ["observation.json"]);
    assert.equal(rejected.read("observation.json").status, "start_mismatch");
  }

  const archivedRanges = [];
  let previous = start;
  let trusted = fromArgs;
  for (const [index, event] of suffix.entries()) {
    const batch = resume(previous, 1);
    const observed = batch.read("observation.json");
    const candidate = batch.read("candidate.json");
    const events = batch.read("range.json");
    assert.deepEqual(observed, observation(previous, suffix.length - index));
    assert.deepEqual(candidate, checkpointFor(event));
    assert.deepEqual(events, [event]);

    const next = await anchor(`batch-${event.sequence}`, events, { fromArgs: trusted, candidate });
    const rangeArgs = [...trusted, "--public-key", next.publicKey, next.signed, next.eventFile];
    const proof = JSON.parse(offline("verify-withdrawal-audit", rangeArgs));
    archivedRanges.push(rangeArgs);
    assert.equal(proof.workspace_id, workspace);
    assert.equal(proof.user_id, subject);
    assert.equal(proof.from_exclusive, previous.sequence);
    assert.equal(proof.anchored_through, event.sequence);
    assert.equal(proof.supplied_through, event.sequence);
    // The verifier only sees this batch. The database can still have a later event.
    assert.equal(proof.pending_count, 0);
    assert.equal(BigInt(observed.observed_through) - BigInt(proof.anchored_through), BigInt(suffix.length - index - 1));
    previous = candidate;
    trusted = ["--from", next.signed, "--from-public-key", next.publicKey];
  }
  const caughtUp = resume(previous, 1);
  assert.deepEqual(caughtUp.files, ["observation.json"]);
  assert.deepEqual(caughtUp.read("observation.json"), observation(previous, 0, "unchanged"));
  return archivedRanges;
}

function verifyScopedExports(exports, publicKey) {
  for (const current of exports) {
    const { workspace, userId, boundary, file } = current;
    const args = (signed) => ["--public-key", publicKey, signed, file];
    const proof = JSON.parse(offline("verify-withdrawal-audit", args(boundary.signed)));
    assert.equal(proof.workspace_id, workspace);
    assert.equal(proof.user_id, userId);
    assert.equal(proof.anchored_through, "2");
    assert.equal(proof.supplied_through, "2");
    assert.equal(proof.pending_count, 0);
    for (const other of exports) {
      if (other !== current) offline("verify-withdrawal-audit", args(other.boundary.signed), 1);
    }
  }
}

async function captureMaximumRange(client, database, scope, range, anchor, save) {
  const { workspace, userId, auditor, boundary } = scope;
  // Extend the two-event control scope without relying on the completion order of concurrent creates.
  for (let offset = 0; offset < 1_000; offset += 8) {
    await Promise.all(Array.from({ length: 8 }, (_, i) =>
      client.add({ userId, text: `Synthetic range entry ${offset + i}` })));
  }
  const events = await captureRange(database, workspace, userId, "2");
  assert.equal(events.length, 1_000);
  assert.ok(events.every((event, index) => event.sequence === String(index + 3)), "Expected sequences 3 through 1002");
  const fromArgs = ["--from", boundary.signed, "--from-public-key", boundary.publicKey];
  const end = await anchor("maximum", events, { fromArgs });

  const oversized = await range(auditor, userId, "1", "1002");
  status(oversized, 400, "Error");
  const expected = { code: "validation_error", message: "Check the request fields.", request_id: oversized.requestId };
  assert.ok(oversized.raw === JSON.stringify({ error: expected }), "Oversized range must return only the validation error");
  const response = await range(auditor, userId, "2", "1002");
  assert.ok(isDeepStrictEqual(status(response, 200, "AuditEventRange"), events), "Maximum range must match the capture");
  const file = await save("maximum-export.json", response.raw);
  const args = [...fromArgs, "--public-key", end.publicKey, end.signed];

  return async function verifyMaximumRange() {
    const bundle = offline("withdrawal-audit-bundle", ["create", ...args, file]);
    const path = await save("maximum-bundle.json", bundle);
    const report = JSON.parse(offline("withdrawal-audit-bundle", ["verify", ...args, path]));
    assert.deepEqual(report.scope, { workspace_id: workspace, user_id: userId });
    assert.deepEqual(report.sequence_range, {
      from_exclusive: "2", through_inclusive: "1002", start_event_hash: events[0].previous_hash,
      end_event_hash: events.at(-1).event_hash,
    });
    assert.deepEqual(report.coverage, {
      event_count: 1_000, anchored_through: "1002", gaps_in_range: [], omitted_prefix_count: "2", after_range: "unverified",
    });
  };
}

async function proveScopedRecall(database, service, scopes, auditor, previous) {
  const callerId = previous?.callerId ?? randomUUID();
  const search = (key, userId) => request(service, endpoint + "/search", {
    method: "POST", key, headers: { "x-request-id": callerId },
    body: { user_id: userId, query: "auditparallel", mode: "lexical" },
  });
  const [denied, ...responses] = await Promise.all([
    search(auditor, scopes[0].userId),
    ...scopes.map(({ key, userId }) => search(key, userId)),
  ]);
  error(denied, 403, "forbidden");
  const requestIds = [...(previous?.requestIds ?? []), denied.requestId, ...responses.map(({ requestId }) => requestId)];
  assert.equal(new Set([callerId, ...requestIds]).size, requestIds.length + 1);

  // Account for every receipt across both rounds, preserving PostgreSQL timestamp precision.
  const { rows } = await database.query(`
    SELECT request_id, workspace_id, user_id, principal_id, revision_ids, occurred_at::text
    FROM lucid_memory.lexical_recall_receipts
  `);
  const prior = previous?.rows ?? [];
  assert.equal(rows.length, prior.length + scopes.length);
  for (const receipt of prior) {
    assert.deepEqual(rows.find((row) => row.request_id === receipt.request_id), receipt);
  }
  for (const [index, response] of responses.entries()) {
    const { workspace, userId, principal, records } = scopes[index];
    const { items } = status(response, 200, "SearchResult");
    assert.ok(items.every((item) => item.user_id === userId), "Search returned a different subject");
    // A create receipt's ID is also its initial revision.
    assert.deepEqual(items.map(({ id, revision }) => [id, revision]).toSorted(),
      records.map(({ id, revision = id }) => [id, revision]).toSorted());
    const receipt = rows.find((row) => row.request_id === response.requestId);
    assert.ok(receipt?.occurred_at, "Missing timestamped search receipt");
    const { occurred_at, ...identity } = receipt;
    assert.deepEqual(identity, {
      request_id: response.requestId, workspace_id: workspace, user_id: userId,
      principal_id: principal, revision_ids: items.map(({ revision }) => revision),
    });
  }
  return { callerId, requestIds, rows };
}

async function proveConsumer(database, base, workspace, writer, administrator) {
  const observations = [];
  const invocations = [];
  await verifyRecallReceipts({
    MEMORY_BASE_URL: base, MEMORY_API_KEY: writer, MEMORY_ERASE_API_KEY: administrator,
  }, (event) => observations.push(event), ({ id, memories }) => {
    invocations.push({ id, revisionIds: memories.map(({ revision }) => revision) });
  });

  assert.deepEqual(observations.map(({ event }) => event), ["service_response", "model_invocation", "revision_availability"]);
  const [returned, invoked, unavailable] = observations;
  const { request_id: requestId, user_id: userId, revision_ids: returnedRevisions } = returned;
  const readReceipt = async () => (await database.query(`
    SELECT request_id, workspace_id, user_id, principal_id, revision_ids, occurred_at
    FROM lucid_memory.lexical_recall_receipts
    WHERE request_id = $1
  `, [requestId])).rows;
  const original = await readReceipt();
  assert.equal(original.length, 1);
  const { occurred_at: recalledAt, ...identity } = original[0];
  assert.deepEqual(identity, { request_id: requestId, workspace_id: workspace, user_id: userId,
    principal_id: "conformance-writer", revision_ids: returnedRevisions });
  assert.equal(returnedRevisions.length, 2);
  assert.equal(invoked.user_id, userId);
  assert.equal(invoked.request_id, requestId);
  assert.deepEqual(invocations, [{ id: invoked.invocation_id, revisionIds: [unavailable.revision] }]);
  assert.deepEqual(invoked.revision_ids, invocations[0].revisionIds);
  assert.ok(returnedRevisions.includes(unavailable.revision));
  assert.equal(unavailable.user_id, userId);
  assert.equal(unavailable.request_id, requestId);
  assert.equal(unavailable.status, "unavailable");

  // The other result was returned by search but never passed to the model.
  const caller = createMemoryClient({ baseUrl: base, apiKey: writer });
  const operator = createMemoryClient({ baseUrl: base, apiKey: administrator });
  const { items } = await caller.list({ userId });
  assert.equal(items.length, 1);
  const [{ id, revision }] = items;
  assert.deepEqual(returnedRevisions.filter((value) => value !== unavailable.revision), [revision]);
  const target = { userId, id };
  const historical = { ...target, asOf: recalledAt.toISOString() };
  const replacement = await caller.update({
    ...target, patch: { ifRevision: revision, text: "Synthetic replacement reminder" },
  });
  assert.notEqual(replacement.revision, revision);
  assert.equal((await caller.get(historical)).revision, revision);

  // Advance only the disposable predecessor's deadline instead of waiting a day.
  const scope = [workspace, userId, id, revision];
  const snapshot = "workspace_id = $1 AND user_id = $2 AND memory_id = $3 AND revision = $4";
  // The millisecond deadline must be strictly later than the edit's history_until.
  await database.query("SELECT pg_sleep(0.004)");
  const expired = await database.query(`
    UPDATE lucid_memory.memory_revisions
    SET history_expires_at = date_trunc('milliseconds', statement_timestamp())
    WHERE ${snapshot} AND history_expires_at = history_until + interval '24 hours'
  `, scope);
  assert.equal(expired.rowCount, 1);
  const verifyUnavailable = async () => {
    await assert.rejects(caller.get(historical), { status: 404, code: "not_found" });
    assert.equal((await caller.get(target)).revision, replacement.revision);
    assert.deepEqual(await readReceipt(), original);
  };
  await verifyUnavailable();
  assert.deepEqual(await operator.pruneHistory({ userId, idempotencyKey: "conformance-prune" }), { prunedCount: 1 });
  const remaining = await database.query(`SELECT 1 FROM lucid_memory.memory_revisions WHERE ${snapshot}`, scope);
  assert.equal(remaining.rowCount, 0);
  await verifyUnavailable();
}

export async function proveAuditConformance(t) {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const directory = await mkdtemp(join(tmpdir(), "lucid-audit-conformance-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const save = async (name, data) => {
    const path = join(directory, name);
    await writeFile(path, data, { mode: 0o600, flag: "wx" });
    return path;
  };
  const json = (name, data) => save(name, JSON.stringify(data));
  const userId = "audit-conformance-subject";
  const { container, database, service, workspace, adminEnv } = await fixture.initialize();
  const credentials = [];
  function credential(role, principal, scope = workspace, subject) {
    const token = randomBytes(32).toString("hex");
    credentials.push({
      key_sha256: createHash("sha256").update(token).digest("hex"), role, workspace_id: scope, principal_id: principal,
      ...(subject === undefined ? {} : { user_id: subject }),
    });
    return token;
  }
  const administrator = credential("admin", "conformance-admin");
  const writer = credential("write", "conformance-writer");
  const auditor = credential("auditor", "conformance-auditor", workspace, userId);
  const otherWriter = credential("write", "conformance-other-writer", otherWorkspace);
  const otherAuditor = credential("auditor", "conformance-other-auditor", otherWorkspace, userId);
  const subjectAuditor = credential("auditor", "conformance-subject-auditor", workspace, otherUser);
  const keysFile = await json("credentials.json", credentials);
  const { MEMORY_API_KEY: _key, MEMORY_WORKSPACE_ID: _workspace, ...serviceEnv } = adminEnv;
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  await fixture.start({ ...serviceEnv, MEMORY_API_KEYS_FILE: keysFile,
    MEMORY_LEXICAL_RECALL_RECEIPTS: "true", MEMORY_POINT_IN_TIME_READS: "true", MEMORY_HISTORY_RETENTION_DAYS: "1" });

  const client = createMemoryClient({ baseUrl: service, apiKey: administrator });
  const evidenceRef = "Fixture.WithdrawalConformance";
  const stableRef = "Fixture.IndependentConformance";
  const canary = "conformance-private-memory";
  const add = (text, evidenceRefs) => client.add({ userId, text, evidenceRefs });
  const removed = await add(`${canary} auditparallel auditremovable`, [evidenceRef]);
  const kept = await add(`${canary} auditparallel auditconformance`, [evidenceRef, stableRef]);

  // Capture and sign each independent boundary before retrieving the HTTP export.
  async function anchor(label, events, {
    fromArgs = [], candidate = checkpointFor(events.at(-1)), key = signingKey(),
  } = {}) {
    const checkpoint = await json(`${label}.json`, candidate);
    const eventFile = await json(`${label}-capture.json`, events);
    const privateKey = await save(`${label}.pkcs8.pem`, key.privateKey);
    const publicKey = await save(`${label}.spki.pem`, key.publicKey);
    const signed = await save(`${label}-signed.json`,
      offline("sign-withdrawal-checkpoint", [...fromArgs, checkpoint, eventFile, privateKey]));
    return { signed, publicKey, eventFile };
  }

  // Match sequence numbers and the deployment signing key across three independently populated scopes.
  const remote = createMemoryClient({ baseUrl: service, apiKey: otherWriter });
  const otherUserRecords = [];
  const otherWorkspaceRecords = [];
  for (const text of ["Synthetic first auditparallel", "Synthetic second auditparallel"]) {
    otherUserRecords.push(await client.add({ userId: otherUser, text }));
    otherWorkspaceRecords.push(await remote.add({ userId, text }));
  }
  const recallScopes = [
    { workspace, userId, key: writer, principal: "conformance-writer", records: [removed, kept] },
    { workspace, userId: otherUser, key: administrator, principal: "conformance-admin", records: otherUserRecords },
    { workspace: otherWorkspace, userId, key: otherWriter, principal: "conformance-other-writer", records: otherWorkspaceRecords },
  ];
  const before = await proveScopedRecall(database, service, recallScopes, auditor);
  const sharedKey = signingKey();
  const scopes = [
    { label: "start", workspace, userId, auditor },
    { label: "other-user", workspace, userId: otherUser, auditor: subjectAuditor },
    { label: "other-workspace", workspace: otherWorkspace, userId, auditor: otherAuditor },
  ];
  const captures = await Promise.all(scopes.map(async (scope) => {
    const events = await captureRange(database, scope.workspace, scope.userId);
    assert.deepEqual(events.map(({ sequence }) => sequence), ["1", "2"]);
    const boundary = await anchor(scope.label, events, { key: sharedKey });
    return { ...scope, events, boundary };
  }));
  const range = (key, user = userId, after = "2", through = "4") => request(service, "/v1/audit/events?" +
    new URLSearchParams({ user_id: user, start_sequence: after, end_sequence: through }), { key });
  const scopedExports = await Promise.all(captures.map(async ({ label, workspace, userId, auditor, events, boundary }) => {
    const response = await range(auditor, userId, "0", "2");
    assert.deepEqual(status(response, 200, "AuditEventRange"), events);
    const file = await save(`${label}-export.json`, response.raw);
    return { workspace, userId, boundary, file };
  }));
  error(await range(auditor, otherUser, "0", "2"), 403, "forbidden");
  const [{ events: prefix, boundary: start }] = captures;
  const fromArgs = ["--from", start.signed, "--from-public-key", start.publicKey];

  const target = { userId, evidenceRef };
  const preview = await client.previewEvidenceWithdrawal(target);
  const approval = { ...target, reviewToken: preview.reviewToken, actor: "operator:conformance",
    items: preview.items.map(({ id, revision }) => ({ id, revision })) };
  const expected = { deletedIds: [removed.id], keptIds: [kept.id] };
  const reviewedPairs = approval.items.map(({ id, revision }) => [id, revision]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const approvalDigest = createHash("sha256").update(JSON.stringify([approval.reviewToken, reviewedPairs])).digest("hex");
  const receipts = await Promise.all([client.applyEvidenceWithdrawal(approval), client.applyEvidenceWithdrawal(approval)]);
  assert.deepEqual(receipts, [expected, expected]);
  const receiptFile = await json("receipt.json", {
    approval_digest: approvalDigest, deleted_ids: receipts[0].deletedIds, kept_ids: receipts[0].keptIds,
  });
  await assert.rejects(client.get({ userId, id: removed.id }), { status: 404, code: "not_found" });
  const survivor = await client.get({ userId, id: kept.id });
  assert.equal(survivor.id, kept.id);
  assert.notEqual(survivor.revision, kept.id);
  assert.deepEqual(survivor.evidenceRefs, [stableRef]);
  recallScopes[0].records = [survivor];
  await proveScopedRecall(database, service, recallScopes, auditor, before);
  const recall = await client.search({ userId, query: "auditconformance", mode: "lexical" });
  assert.deepEqual(recall.items.map(({ id, evidenceRefs }) => ({ id, evidenceRefs })), [{ id: kept.id, evidenceRefs: [stableRef] }]);
  const absent = await client.search({ userId, query: "auditremovable", mode: "lexical" });
  assert.deepEqual(absent.items, []);
  await add("Synthetic independent appendix", [stableRef]);

  const captured = await captureRange(database, workspace, userId, "2");
  assert.deepEqual(captured.map(({ sequence, operation, principal_id }) => [sequence, operation, principal_id]),
    [["3", "evidence.withdrawn", "conformance-admin"], ["4", "memory.created", "conformance-admin"]]);
  const [withdrawalRange, followingRange] = await proveGuideCaptures(container, prefix, captured, anchor, fromArgs);
  const end = await anchor("end", captured, { fromArgs });
  const full = await range(auditor, userId, "0");
  assert.deepEqual(status(full, 200, "AuditEventRange"), [...prefix, ...captured]);
  const exported = await range(auditor);
  for (const privateValue of [canary, evidenceRef, stableRef, approval.actor, approval.reviewToken, administrator,
    auditor, "auditparallel", "auditconformance", "auditremovable", "Synthetic independent appendix"]) {
    assert.ok(!exported.raw.includes(privateValue), "Export excludes private fixture data");
  }
  assert.deepEqual(status(exported, 200, "AuditEventRange"), captured);
  error(await range(administrator), 403, "forbidden");
  error(await range(auditor, otherUser), 403, "forbidden");
  error(await range(otherAuditor), 404, "not_found");
  error(await request(service, `/v1/memories/${kept.id}?${new URLSearchParams({ user_id: userId })}`,
    { key: auditor }), 403, "forbidden");

  await proveConsumer(database, service, workspace, writer, administrator);

  // Remove only the interior create in the disposable ledger. Both range endpoints still exist.
  const removedEvent = await database.query(`
    DELETE FROM lucid_memory.withdrawal_audit_events
    WHERE workspace_id = $1 AND user_id = $2 AND sequence = 2 AND operation = 'memory.created'
  `, [workspace, userId]);
  assert.equal(removedEvent.rowCount, 1);
  const incomplete = await captureRange(database, workspace, userId);
  assert.deepEqual(incomplete, [prefix[0], ...captured]);
  const incompleteFile = await json("incomplete-capture.json", incomplete);
  const missing = await range(auditor, userId, "0");
  status(missing, 404, "Error");
  const expectedError = { code: "not_found", message: "The resource was not found.", request_id: missing.requestId };
  assert.ok(missing.raw === JSON.stringify({ error: expectedError }), "No partial audit data in the error");
  assert.deepEqual(status(await range(auditor, userId, "0", "1"), 200, "AuditEventRange"), [prefix[0]]);
  assert.deepEqual(status(await range(auditor), 200, "AuditEventRange"), captured);
  for (const control of captures.slice(1)) {
    const response = await range(control.auditor, control.userId, "0", "2");
    assert.deepEqual(status(response, 200, "AuditEventRange"), control.events);
  }
  const verifyMaximumRange = await captureMaximumRange(client, database, captures[1], range, anchor, save);
  await fixture.close();

  await verifyMaximumRange();
  verifyScopedExports(scopedExports, start.publicKey);
  const proof = JSON.parse(offline("verify-withdrawal-audit", [...withdrawalRange, receiptFile]));
  assert.deepEqual(proof.receipt, { sequence: "3", principal_id: "conformance-admin" });
  offline("verify-withdrawal-audit", [...followingRange, receiptFile], 1);

  // Keep the HTTP evidence fixed while advancing the independently signed boundary.
  const fullFile = await save("full-export.json", full.raw);
  const fullArgs = (boundary, file = fullFile) => ["--public-key", boundary.publicKey, boundary.signed, file];
  offline("verify-withdrawal-audit", fullArgs(end, incompleteFile), 1);
  const pending = JSON.parse(offline("verify-withdrawal-audit", fullArgs(start)));
  assert.equal(pending.anchored_through, "2");
  assert.equal(pending.pending_count, 2);
  offline("verify-withdrawal-audit", [...fullArgs(start), receiptFile], 1);

  const anchored = JSON.parse(offline("verify-withdrawal-audit", [...fullArgs(end), receiptFile]));
  assert.equal(anchored.anchored_through, "4");
  assert.equal(anchored.pending_count, 0);
  assert.deepEqual(anchored.receipt, { sequence: "3", principal_id: "conformance-admin" });
  for (const result of [pending, anchored]) {
    assert.equal(result.workspace_id, workspace);
    assert.equal(result.user_id, userId);
    assert.equal(result.supplied_through, "4");
  }

  const exportFile = await save("export.json", exported.raw);
  const bundleArgs = [...fromArgs, "--public-key", end.publicKey, end.signed];
  const times = captured.map(({ occurred_at }) => occurred_at).sort();
  const metadata = {
    scope: { workspace_id: workspace, user_id: userId },
    sequence_range: {
      from_exclusive: "2", through_inclusive: "4", start_event_hash: captured[0].previous_hash,
      end_event_hash: captured[1].event_hash,
    },
    time_range: { earliest: times[0], latest: times[1] },
    coverage: {
      event_count: 2, anchored_through: "4", gaps_in_range: [], omitted_prefix_count: "2", after_range: "unverified",
    },
  };
  const bundle = offline("withdrawal-audit-bundle", ["create", ...bundleArgs, exportFile]);
  const expectedBundle = JSON.stringify({ format_version: 1, ...metadata, events: captured }) + "\n";
  assert.ok(bundle === expectedBundle, "Bundle must contain only the canonical metadata and captured events");
  const bundleFile = await save("bundle.json", bundle);
  const report = offline("withdrawal-audit-bundle", ["verify", ...bundleArgs, bundleFile]);
  // Check the entire line so parsing cannot hide duplicate keys and trimming cannot hide invalid framing.
  assert.ok(report === JSON.stringify(metadata) + "\n", "Verifier must report only the expected metadata");

  // Keep the original public keys and change only one checkpoint signature at a time.
  for (const [label, boundary] of [["start", start], ["end", end]]) {
    const signed = await readFile(boundary.signed, "utf8");
    const { signature } = JSON.parse(signed);
    const bytes = Buffer.from(signature, "base64url");
    assert.equal(bytes.length, 64);
    bytes[32] ^= 1;
    const damaged = await save(`${label}-damaged.json`, signed.replace(signature, bytes.toString("base64url")));
    const args = bundleArgs.map((arg) => arg === boundary.signed ? damaged : arg);
    offline("withdrawal-audit-bundle", ["create", ...args, exportFile], 1);
    offline("withdrawal-audit-bundle", ["verify", ...args, bundleFile], 1);
  }

  const changed = await save("changed-bundle.json", bundle.replace('"principal_id":"conformance-admin"',
    '"principal_id":"conformance-impostor"'));
  const gap = await json("gapped-export.json", captured.slice(1));
  offline("withdrawal-audit-bundle", ["verify", ...bundleArgs, changed], 1);
  offline("withdrawal-audit-bundle", ["create", ...bundleArgs, gap], 1);
  offline("withdrawal-audit-bundle", ["verify", ...fromArgs, "--public-key", start.publicKey, end.signed, bundleFile], 1);
}
