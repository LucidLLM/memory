import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request as socketRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { createMemoryClient } from "@lucidllm/memory";
import { createHostMemoryClient } from "@lucidllm/memory/browser";
import { schemas } from "@lucidllm/memory-contracts";
import { createCredentialRegistry, createMemoryApp, migrate } from "@lucidllm/memory-server";
import { verifyChain, verifyReceipt } from "../../scripts/withdrawal-audit.mjs";
import { createDemoApp } from "../../demo/server/dist/index.js";
import { exerciseInstalledSdks } from "./installed-sdks.mjs";
import { exerciseExamples } from "./example-clis.mjs";
import { exerciseExportUnavailable, exerciseScopedExport } from "./export-example.mjs";
import { proveFilteredLexical } from "./filtered-lexical.mjs";
import { proveBoundedLexical } from "./bounded-lexical.mjs";
import { exerciseLexicalEvaluation } from "./lexical-evaluation.mjs";
import { exerciseSemanticEvaluation } from "./semantic-evaluation.mjs";
import { exerciseEvidenceWithdrawal } from "./evidence-withdrawal.mjs";
import { proveHistoryHold, proveHoldRollback } from "./history-hold.mjs";
import { proveMemoryErase, proveMemoryEraseRollback } from "./memory-erase.mjs";
import { proveHistoryPrune, proveHistoryPruneRollback } from "./history-prune.mjs";
import { proveAssistantStorage } from "./assistant-storage.mjs";
import { proveAssistantCreate } from "./assistant-create.mjs";
import { proveAssistantCorrection } from "./assistant-correction.mjs";
import { proveAssistantDeletion } from "./assistant-deletion.mjs";
import { proveAssistantApply } from "./assistant-apply.mjs";
import { proveAssistantWriteLimits } from "./assistant-writes.mjs";
import { proveAuditConformance } from "./audit-conformance.mjs";
import { proveAuditRecallFaults } from "./audit-recall-faults.mjs";
import { proveLexicalRecallReceipts } from "./lexical-recall-receipts.mjs";
import { assertDeleteUsesOneTimestamp, prepareGuardedDelete } from "./guarded-delete.mjs";
import { proveStandaloneCliMatrix, proveStartupDrain } from "./standalone-cli-matrix.mjs";
import { unicodeCases } from "../fixtures/contracts/unicode-cases.mjs";

import {
  add as postMemory, byId, closeServer, createServiceFixture, endpoint, error, historyOf,
  listen, listing, request, sandboxDocker, search, status, until,
} from "./service-fixture.mjs";

const report = (step) => console.log(`Phase 1A verified: ${step}.`);
const reportSource = (step) => console.log(`E01 verified: ${step}.`);
const reportRevision = (step) => console.log(`E02 verified: ${step}.`);
const reportHistory = (step) => console.log(`E03 verified: ${step}.`);

const noRetainedRevisions = `NOT EXISTS (
  SELECT 1 FROM lucid_memory.memory_revisions AS retained
  WHERE retained.workspace_id = memories.workspace_id AND retained.user_id = memories.user_id AND retained.memory_id = memories.id
)`;

const revisionsOf = (base, key, user, id) => request(
  base, `${endpoint}/${id}/history?${new URLSearchParams({ user_id: user })}`, { key },
);

async function proveAuditorScope({ database, workspace, cursorSecret }) {
  const bearer = () => randomBytes(24).toString("hex");
  const subject = "audit-fixture +/青";
  const otherSubject = "other-audit-fixture";
  const otherWorkspace = "other-audit-workspace";
  const memory = { key: bearer(), principal: "fixture-mutation", workspace };
  const remoteMemory = { key: bearer(), principal: "fixture-other-mutation", workspace: otherWorkspace };
  const audit = { key: bearer(), principal: "fixture-auditor", workspace, user: subject };
  const auditRotation = { ...audit, key: bearer() };
  const remoteAudit = { ...audit, key: bearer(), workspace: otherWorkspace };
  const entry = ({ key, principal, workspace, user }) => ({
    key_sha256: createHash("sha256").update(key).digest("hex"), principal_id: principal, workspace_id: workspace,
    ...(user === undefined ? {} : { role: "auditor", user_id: user }),
  });
  const credentialRegistry = createCredentialRegistry([memory, remoteMemory, audit, remoteAudit].map(entry), cursorSecret);
  const server = createServer(createMemoryApp({ pool: database, cursorSecret, credentialRegistry }));
  const base = `http://127.0.0.1:${await listen(server)}`;
  const path = (userId, sequence = "1") => `/v1/audit/events/${sequence}?${new URLSearchParams({ user_id: userId })}`;
  try {
    const content = "Synthetic audit boundary content";
    const receipt = status(await postMemory(base, memory.key, subject, "audit-one", content), 201, "Receipt");
    status(await postMemory(base, memory.key, otherSubject, "audit-two", content), 201, "Receipt");
    status(await postMemory(base, remoteMemory.key, subject, "audit-three", content), 201, "Receipt");
    const read = (credential, selected = subject, sequence) => request(base, path(selected, sequence), { key: credential.key });
    const home = status(await read(audit), 200, "AuditEventHeader");
    const remote = status(await read(remoteAudit), 200, "AuditEventHeader");
    assert.deepEqual(Object.keys(home).sort(), ["event_hash", "format_version", "occurred_at", "operation", "previous_hash",
      "principal_id", "sequence", "user_id", "workspace_id"]);
    assert.equal(home.workspace_id, workspace);
    assert.equal(home.user_id, subject);
    assert.equal(home.sequence, "1");
    assert.equal(home.principal_id, memory.principal);
    assert.equal(home.occurred_at, receipt.created_at);
    assert.equal(home.operation, "memory.created");
    assert.equal(remote.workspace_id, otherWorkspace);
    assert.equal(remote.principal_id, remoteMemory.principal);
    assert.notEqual(remote.event_hash, home.event_hash);
    const sdk = createMemoryClient({ baseUrl: base, apiKey: audit.key });
    assert.equal((await sdk.getAuditEventHeader({ userId: subject, sequence: "1" })).eventHash, home.event_hash);
    error(await read(audit, otherSubject), 403, "forbidden");
    error(await read(audit, subject, "2"), 404, "not_found");
    error(await read(memory), 403, "forbidden");
    error(await byId(base, audit.key, subject, receipt.id), 403, "forbidden");
    const range = (credential, selected = subject, end = "2") => request(base, "/v1/audit/events?" +
      new URLSearchParams({ user_id: selected, start_sequence: "0", end_sequence: end }), { key: credential.key });
    status(await postMemory(base, memory.key, subject, "audit-four", content), 201, "Receipt");
    const terminal = status(await read(audit, subject, "2"), 200, "AuditEventHeader");
    const reply = await range(audit);
    const events = status(reply, 200, "AuditEventRange");
    assert.equal(reply.raw.includes(content), false);
    assert.deepEqual(verifyChain({
      workspace_id: workspace, user_id: subject, sequence: terminal.sequence, event_hash: terminal.event_hash,
    }, events), { anchored_through: "2", supplied_through: "2", pending_count: 0 });
    assert.deepEqual((await sdk.getAuditEventRange({ userId: subject, startSequence: "0", endSequence: "2" }))
      .map(({ eventHash }) => eventHash), [home.event_hash, terminal.event_hash]);
    assert.equal(status(await range(remoteAudit, subject, "1"), 200, "AuditEventRange")[0].event_hash, remote.event_hash);
    error(await range(remoteAudit), 404, "not_found");
    error(await range(audit, otherSubject), 403, "forbidden");
    error(await range(memory), 403, "forbidden");
    credentialRegistry.replace([memory, remoteMemory, audit, auditRotation, remoteAudit].map(entry));
    assert.deepEqual(status(await read(auditRotation), 200, "AuditEventHeader"), home);
    assert.deepEqual(status(await range(auditRotation), 200, "AuditEventRange"), events);
    credentialRegistry.replace([memory, remoteMemory, auditRotation, remoteAudit].map(entry));
    error(await read(audit), 401, "unauthenticated");
    error(await range(audit), 401, "unauthenticated");
    assert.deepEqual(status(await read(auditRotation), 200, "AuditEventHeader"), home);
    assert.deepEqual(status(await range(auditRotation), 200, "AuditEventRange"), events);
  } finally {
    await closeServer(server);
  }
}

async function provePointInTimeReads({ database, service, apiKey, workspace, workspaceBKey, cursorSecret }) {
  const userId = "point-in-time-fixture +/青";
  const principals = [{ key: apiKey, workspace }, { key: workspaceBKey, workspace: "timeline-other-workspace" }];
  const app = createMemoryApp({ pool: database, cursorSecret, principals, pointInTimeReads: true });
  const server = createServer(app);
  const baseUrl = `http://127.0.0.1:${await listen(server)}`;
  const sdk = createMemoryClient({ baseUrl, apiKey });
  const liveSdk = createMemoryClient({ baseUrl: service, apiKey });
  const boundary = async (id) => {
    const { rows: [row] } = await database.query(`
      SELECT history_at FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2 AND id = $3
    `, [workspace, userId, id]);
    return row.history_at.toISOString();
  };
  const later = () => database.query("SELECT pg_sleep(0.004)");
  const missing = { status: 404, code: "not_found" };
  const path = (id, asOf) => `${endpoint}/${id}?${new URLSearchParams({ user_id: userId, as_of: asOf })}`;
  try {
    const legacy = await liveSdk.add({ userId, text: "Synthetic legacy revision" });
    const legacyTarget = { userId, id: legacy.id };
    await assert.rejects(sdk.get({ ...legacyTarget, asOf: legacy.createdAt }), missing);
    error(await request(service, path(legacy.id, legacy.createdAt), { key: apiKey }), 400, "validation_error");
    await later();
    await sdk.update({ ...legacyTarget, patch: { text: "Synthetic first tracked revision", retainHistory: true, ifRevision: legacy.id } });
    await assert.rejects(sdk.get({ ...legacyTarget, asOf: legacy.createdAt }), missing);
    assert.equal((await sdk.history(legacyTarget)).items[0].text, "Synthetic legacy revision");

    // A future stored modification simulates a clock moving backwards before the first tracked edit.
    const regressed = await liveSdk.add({ userId, text: "Synthetic legacy clock fixture" });
    const regressedTarget = { userId, id: regressed.id };
    const { rows: [{ updated_at: future }] } = await database.query(`
      UPDATE lucid_memory.memories SET updated_at = clock_timestamp() + interval '1 minute'
      WHERE workspace_id = $1 AND user_id = $2 AND id = $3 RETURNING updated_at
    `, [workspace, userId, regressed.id]);
    await sdk.update({ ...regressedTarget, patch: { text: "Synthetic edit after clock drift", ifRevision: regressed.id } });
    assert.equal(await boundary(regressed.id), future.toISOString());
    await assert.rejects(sdk.get({ ...regressedTarget, asOf: new Date().toISOString() }), missing);

    const evidenceRef = "fixture.timeline.withdrawal";
    const safetyRef = "fixture.timeline.remaining";
    const created = await sdk.add({
      userId, text: "Synthetic first revision", metadata: { value: 1 }, sourceRef: "fixture.timeline.source",
      evidenceRefs: [evidenceRef, safetyRef],
    });
    const target = { id: created.id, userId };
    const start = await boundary(created.id);
    const original = await sdk.get(target);
    assert.deepEqual(await sdk.get({ ...target, asOf: start }), original);
    error(await request(baseUrl, path(created.id, "2026-01-01T00:00:00Z"), { key: apiKey }), 400, "validation_error");
    error(await request(baseUrl, path(created.id, start), { key: workspaceBKey }), 404, "not_found");
    await assert.rejects(sdk.get({ ...target, userId: "other-user", asOf: start }), missing);
    await assert.rejects(sdk.get({ ...target, asOf: "9999-01-01T00:00:00.000Z" }), missing);

    await later();
    const revised = await sdk.update({ ...target, patch: {
      text: "Synthetic revised memory", metadata: { value: 2 }, evidenceRefs: [evidenceRef, safetyRef],
      ifRevision: original.revision, retainHistory: true,
    } });
    const editAt = await boundary(created.id);
    assert.ok(editAt > start);
    assert.deepEqual(await sdk.get({ ...target, asOf: start }), original);
    assert.deepEqual(await sdk.get({ ...target, asOf: editAt }), revised);
    await assert.rejects(database.query(`
      UPDATE lucid_memory.memory_revisions SET history_until = history_from - interval '1 millisecond'
      WHERE workspace_id = $1 AND user_id = $2 AND memory_id = $3
    `, [workspace, userId, created.id]), { code: "23514", constraint: "memory_revision_history_interval" });
    assert.deepEqual(await sdk.get({ ...target, asOf: start }), original);

    // This intervening disabled write preserves the legacy history view but establishes no captured revision.
    await later();
    const disabled = await liveSdk.update({ ...target, patch: { text: "Synthetic untracked edit", ifRevision: revised.revision, retainHistory: true } });
    const gap = await boundary(created.id);
    await later();
    const resumed = await sdk.update({ ...target, patch: {
      text: "Synthetic resumed revision", evidenceRefs: [evidenceRef, safetyRef], ifRevision: disabled.revision, retainHistory: true,
    } });
    assert.deepEqual(await sdk.get({ ...target, asOf: start }), original);
    await assert.rejects(sdk.get({ ...target, asOf: editAt }), missing);
    await assert.rejects(sdk.get({ ...target, asOf: gap }), missing);
    assert.deepEqual(await sdk.get({ ...target, asOf: await boundary(created.id) }), resumed);

    const withdrawal = { userId, evidenceRef };
    const review = await sdk.previewEvidenceWithdrawal(withdrawal);
    await later();
    const receipt = await sdk.applyEvidenceWithdrawal({
      ...withdrawal, reviewToken: review.reviewToken, items: review.items.map(({ id, revision }) => ({ id, revision })),
    });
    assert.deepEqual(receipt, { deletedIds: [], keptIds: [created.id] });
    const withdrawnAt = await boundary(created.id);
    const surviving = await sdk.get({ ...target, asOf: withdrawnAt });
    assert.deepEqual(surviving.evidenceRefs, [safetyRef]);
    assert.equal(surviving.updatedAt, resumed.updatedAt);
    assert.notEqual(surviving.revision, resumed.revision);
    await assert.rejects(sdk.get({ ...target, asOf: start }), missing);

    await sdk.delete(target);
    await assert.rejects(sdk.get({ ...target, asOf: withdrawnAt }), missing);
    console.log("Point-in-time revision checks covered legacy adoption, boundaries, scope, interrupted coverage, withdrawal and deletion.");
  } finally {
    await closeServer(server);
  }
}

async function proveBffReceiptRecovery({ service, database, apiKey, workspace }) {
  const owner = "demo-riley";
  const key = "fixture-bff-receipt-recovery";
  const sourceRef = "Fixture.BffReceiptRecovery";
  const text = "Synthetic BFF receipt recovery";
  const invalidTimestamp = "synthetic-invalid-upstream-receipt";
  const payload = { user_id: owner, text, source_ref: sourceRef };
  const requests = [];
  const events = [];
  let committed;
  const client = createMemoryClient({ baseUrl: service, apiKey, fetch: async (url, init) => {
    const call = { url: String(url), method: init.method, key: init.headers.get("idempotency-key"), body: init.body };
    requests.push(call);
    if (call.url !== service + endpoint || call.method !== "POST") throw new Error("Unexpected fixture SDK request.");
    const first = requests.length === 1;
    const response = await fetch(url, init);
    if (!first) return response;
    const receipt = await response.json().catch(() => assert.fail("The real service must send JSON."));
    committed = { status: response.status, receipt, requestId: response.headers.get("x-request-id") };
    return Response.json({ ...receipt, created_at: invalidTimestamp }, {
      status: response.status, headers: { "X-Request-Id": committed.requestId },
    });
  } });

  async function assertPair(message) {
    const { rows: [persisted] } = await database.query(`
      WITH scoped AS (
        SELECT id, created_at, text, deleted_at FROM lucid_memory.memories
        WHERE workspace_id=$1 AND user_id=$2 AND source_ref=$3
      )
      SELECT (SELECT count(*)::integer FROM scoped) AS memories, count(*)::integer AS receipts,
        count(*) FILTER (WHERE receipt.idempotency_key=$4 AND receipt.memory_id=$5 AND receipt.created_at=$6 AND EXISTS (
          SELECT 1 FROM scoped WHERE id=receipt.memory_id AND created_at=$6 AND text=$7 AND deleted_at IS NULL
        ))::integer AS linked
      FROM lucid_memory.add_receipts AS receipt WHERE workspace_id=$1 AND user_id=$2
        AND (receipt.idempotency_key=$4 OR receipt.memory_id IN (SELECT id FROM scoped))
    `, [workspace, owner, sourceRef, key, committed.receipt.id, committed.receipt.created_at, text]);
    assert.deepEqual(persisted, { memories: 1, receipts: 1, linked: 1 }, message);
  }

  const bff = createServer();
  try {
    const origin = `http://127.0.0.1:${await listen(bff)}`;
    bff.on("request", createDemoApp({ origin, client, log: (event) => events.push(event) }));
    const sessionResponse = await fetch(origin + "/api/demo/session", {
      method: "POST", signal: AbortSignal.timeout(5_000), headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ alias: "Riley" }),
    });
    assert.equal(sessionResponse.status, 200);
    const cookie = sessionResponse.headers.get("set-cookie")?.split(";")[0];
    assert.ok(/^memory_demo_session=[a-f0-9]{64}$/.test(cookie ?? ""), "The BFF must issue a session cookie.");
    const { session } = await sessionResponse.json().catch(() => assert.fail("The BFF session must send JSON."));
    assert.ok(session?.userId === owner && /^[a-f0-9]{64}$/.test(session.csrf), "The BFF must issue a scoped session.");

    const route = "/api/memory" + endpoint;
    const submit = () => fetch(origin + route, {
      method: "POST", signal: AbortSignal.timeout(5_000),
      headers: { origin, cookie, "x-memory-csrf": session.csrf, "idempotency-key": key,
        "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const expectedRequest = { url: service + endpoint, method: "POST", key, body: JSON.stringify(payload) };

    const refused = await submit();
    const refusedText = await refused.text();
    assert.ok(isDeepStrictEqual(requests, [expectedRequest]), "The first BFF create dispatches once to the real scoped service");
    assert.equal(committed?.status, 201, "The upstream service commits before the response fixture changes the receipt");
    assert.ok(schemas.Receipt.safeParse(committed.receipt).success);
    assert.ok(isDeepStrictEqual(Object.keys(committed.receipt).sort(), ["created_at", "id"]), "The upstream receipt must be content-free.");
    assert.ok(schemas.RequestId.safeParse(committed.requestId).success);
    await assertPair("The malformed response leaves one original linked pair before retry");
    assert.equal(refused.status, 503, "The BFF must reject a malformed committed create receipt with HTTP 503");
    const redacted = refusedText + JSON.stringify(events);
    for (const marker of [invalidTimestamp, key, text, sourceRef, owner, committed.receipt.id, apiKey, cookie.split("=")[1], session.csrf]) {
      assert.ok(!redacted.includes(marker), "The refusal and host logs must omit receipt data and private values");
    }
    assert.ok(refused.headers.get("x-request-id") === committed.requestId && refused.headers.get("cache-control") === "no-store",
      "The refusal must preserve correlation and forbid caching.");
    let refusedBody;
    try {
      refusedBody = JSON.parse(refusedText);
    } catch {
      assert.fail("The BFF refusal must send JSON.");
    }
    assert.ok(isDeepStrictEqual(refusedBody, { error: {
      code: "unavailable", message: "The Memory service is unavailable.", request_id: committed.requestId,
    } }), "The BFF refusal must use the fixed unavailable envelope.");
    const correlated = events.filter((event) => event.request_id === committed.requestId);
    assert.equal(correlated.length, 1);
    const [{ duration_ms, ...diagnostic }] = correlated;
    assert.ok(Number.isInteger(duration_ms) && duration_ms >= 0);
    assert.ok(isDeepStrictEqual(diagnostic, { route, method: "POST", status: 503, request_id: committed.requestId }),
      "The BFF refusal must log only bounded metadata.");
    assert.ok(isDeepStrictEqual(requests, [expectedRequest]), "The BFF must not retry an ambiguous create automatically");

    const replay = await submit();
    assert.equal(replay.status, 201);
    assert.ok(replay.headers.get("cache-control") === "no-store", "The replay must forbid caching.");
    assert.ok(schemas.RequestId.safeParse(replay.headers.get("x-request-id")).success);
    const replayedReceipt = await replay.json().catch(() => assert.fail("The BFF replay must send JSON."));
    assert.ok(isDeepStrictEqual(replayedReceipt, committed.receipt), "Explicit same-key retry must return the original receipt");
    assert.ok(isDeepStrictEqual(requests, [expectedRequest, expectedRequest]), "Explicit retry dispatches the same scoped create and key once");
    await assertPair("Explicit replay preserves one original linked pair");
    console.log("BFF receipt recovery verified: malformed upstream 201 became correlated 503; explicit retry returned the original linked receipt.");
  } finally {
    if (bff.listening) {
      const closed = closeServer(bff);
      bff.closeAllConnections();
      await closed;
    }
  }
}

async function proveProfileRefresh({ baseUrl, apiKey, workspaceBKey, database }) {
  const client = createMemoryClient({ baseUrl, apiKey });
  const otherWorkspace = createMemoryClient({ baseUrl, apiKey: workspaceBKey });
  const userId = "demo-mira";
  const otherUser = "fixture-profile-other-user";
  const sourceRef = "Fixture.Profile";
  const evidenceRefs = ["Fixture.Profile-1", "Fixture.Profile-2"];
  const add = (profile, fields = {}, sdk = client) => sdk.add({
    userId, text: "Synthetic profile evidence", metadata: { profile }, ...fields,
  });
  const [first, second, unsupported, nonObject, foreignUser, foreignWorkspace] = await Promise.all([
    add({ format: "short", reminder: false, interval: 2.5, blank: "", bounded: "青".repeat(85) + "a", "0": 0 },
      { sourceRef, evidenceRefs }),
    add({ format: "detailed" }),
    add({ format: null, invalid: ["nested"], object: { value: 1 }, bounded: "青".repeat(86) }),
    add(["0", "format"]),
    add({ format: "other user" }, { userId: otherUser }),
    add({ format: "other workspace" }, {}, otherWorkspace),
  ]);
  const stamp = "2026-01-02T03:04:05.678Z";
  await database.query("UPDATE lucid_memory.memories SET updated_at=$1 WHERE id=ANY($2::uuid[])",
    [stamp, [first.id, second.id]]);
  await database.query("UPDATE lucid_memory.memories SET updated_at=$1 WHERE id=$2",
    ["2026-01-02T03:04:05.679Z", unsupported.id]);
  const keys = ["reminder", "Format", "format", "bounded", "none", "interval", "invalid", "object",
    ...Array.from({ length: 6 }, (_, index) => `missing_${index}`), "blank", "0"];
  const args = { userId, keys };
  const linked = { id: first.id, revision: first.id, sourceRef, evidenceRefs };
  const tie = [first.id, second.id].sort()[0];
  const expected = { attributes: [
    { key: "reminder", value: false, evidence: linked },
    { key: "format", value: tie === first.id ? "short" : "detailed",
      evidence: tie === first.id ? linked : { id: second.id, revision: second.id } },
    { key: "bounded", value: "青".repeat(85) + "a", evidence: linked },
    { key: "interval", value: 2.5, evidence: linked },
    { key: "blank", value: "", evidence: linked },
    { key: "0", value: 0, evidence: linked },
  ] };
  assert.deepEqual(await client.refreshProfile(args), expected);
  assert.deepEqual(await client.refreshProfile({ userId, keys: ["0"] }), { attributes: [expected.attributes.at(-1)] });
  assert.deepEqual(await client.refreshProfile({ userId, keys: ["Format"] }), { attributes: [] });
  const ownFormat = (id, value) => ({ attributes: [{ key: "format", value, evidence: { id, revision: id } }] });
  assert.deepEqual(await client.refreshProfile({ ...args, userId: otherUser }), ownFormat(foreignUser.id, "other user"));
  assert.deepEqual(await otherWorkspace.refreshProfile(args), ownFormat(foreignWorkspace.id, "other workspace"));
  assert.deepEqual(await client.refreshProfile({ ...args, userId: "fixture-profile-empty" }), { attributes: [] });
  const route = endpoint + "/profile/refresh";
  const body = { user_id: userId, keys };
  error(await request(baseUrl, route, { method: "POST", body }), 401, "unauthenticated");
  error(await request(baseUrl, route, { method: "POST", key: apiKey, body: { ...body, keys: ["format", "format"] } }),
    400, "validation_error");
  const reply = await request(baseUrl, route, { method: "POST", key: apiKey, body });
  assert.equal(status(reply, 200, "DerivedProfile").attributes.length, expected.attributes.length);

  const bff = createServer();
  try {
    const origin = `http://127.0.0.1:${await listen(bff)}`;
    bff.on("request", createDemoApp({ origin, client, log: () => {} }));
    const sessionResponse = await fetch(origin + "/api/demo/session", {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ alias: "Mira" }), signal: AbortSignal.timeout(5_000),
    });
    assert.equal(sessionResponse.status, 200);
    const cookie = sessionResponse.headers.get("set-cookie").split(";")[0];
    const { session } = await sessionResponse.json();
    assert.equal(session.userId, userId);
    const browser = createHostMemoryClient({
      basePath: "/api/memory", csrfToken: () => session.csrf,
      fetch(path, init) {
        const headers = new Headers(init.headers);
        headers.set("origin", origin);
        headers.set("cookie", cookie);
        return fetch(origin + path, { ...init, headers });
      },
    });
    assert.deepEqual(await browser.refreshProfile(args), expected);
    const evidenceLookup = { userId, evidenceRef: evidenceRefs[0] };
    assert.deepEqual(await browser.lookupEvidence(evidenceLookup), {
      items: [{ id: first.id, currentRevision: first.id, live: true, retained: false }], nextCursor: null,
    });
    const firstEvidencePage = await browser.lookupEvidence({ ...evidenceLookup, limit: 1 });
    assert.equal(typeof firstEvidencePage.nextCursor, "string");
    const restOfEvidence = await browser.lookupEvidence({ ...evidenceLookup, cursor: firstEvidencePage.nextCursor });
    assert.deepEqual([...firstEvidencePage.items, ...restOfEvidence.items], (await client.lookupEvidence(evidenceLookup)).items);
    assert.equal(restOfEvidence.nextCursor, null);
    await assert.rejects(browser.lookupEvidence({ ...evidenceLookup, userId: otherUser }), { status: 403, code: "scope_mismatch" });
    const createdThrough = [first, second, unsupported].map(({ createdAt }) => createdAt).sort().at(-1);
    const retention = { userId, createdThrough };
    const firstPage = await browser.previewRetention({ ...retention, cursor: null, limit: 1 });
    assert.equal(typeof firstPage.nextCursor, "string");
    const rest = await browser.previewRetention({ ...retention, cursor: firstPage.nextCursor });
    assert.equal(rest.nextCursor, null);
    assert.deepEqual([...firstPage.items, ...rest.items], (await client.previewRetention(retention)).items);
  } finally {
    if (bff.listening) {
      const closed = closeServer(bff);
      bff.closeAllConnections();
      await closed;
    }
  }

  const corrected = await client.update({ userId, id: first.id, patch: {
    metadata: { profile: { format: "agenda", reminder: true } }, ifRevision: first.id,
    retainHistory: true, evidenceRefs: ["Fixture.Profile-Correction"],
  } });
  const latestEvidence = { ...linked, revision: corrected.revision, evidenceRefs: ["Fixture.Profile-Correction"] };
  assert.deepEqual(await client.refreshProfile(args), { attributes: [
    { key: "reminder", value: true, evidence: latestEvidence },
    { key: "format", value: "agenda", evidence: latestEvidence },
  ] });
  assert.equal((await client.history({ userId, id: first.id })).items[0].metadata.profile.format, "short");
  await client.delete({ userId, id: first.id });
  assert.deepEqual(await client.refreshProfile(args), ownFormat(second.id, "detailed"));
  await client.applyRetention({ userId, createdThrough: second.createdAt, items: [{ id: second.id, revision: second.id }] });
  assert.deepEqual(await client.refreshProfile(args), { attributes: [] });
  await Promise.all([
    client.delete({ userId, id: unsupported.id }),
    client.delete({ userId, id: nonObject.id }),
    client.delete({ userId: otherUser, id: foreignUser.id }),
    otherWorkspace.delete({ userId, id: foreignWorkspace.id }),
  ]);
  console.log("Profile refresh verified: live typed attributes, current evidence, tie order, both scopes, correction, deletion and the browser host.");
}

async function proveEvidenceLookup({ baseUrl, apiKey, workspaceBKey, database, workspace }) {
  const client = createMemoryClient({ baseUrl, apiKey });
  const otherWorkspace = createMemoryClient({ baseUrl, apiKey: workspaceBKey });
  const userId = "fixture-evidence-lookup";
  const otherUser = userId + "-other";
  const evidenceRef = "Fixture.Lookup.Revoked";
  const refs = [evidenceRef];
  const add = (fields, sdk = client) => sdk.add({ userId, text: "Synthetic evidence lookup", ...fields });
  const [legacy, live, older, previous, caseVariant, deleted, foreignUser, foreignWorkspace] = await Promise.all([
    add({ sourceRef: evidenceRef }), add({ evidenceRefs: refs }), add({ evidenceRefs: refs }), add({ evidenceRefs: refs }),
    add({ evidenceRefs: [evidenceRef.toLowerCase()] }), add({ evidenceRefs: refs }),
    add({ userId: otherUser, evidenceRefs: refs }), add({ evidenceRefs: refs }, otherWorkspace),
  ]);
  for (const [record, time] of [
    [legacy, "05"], [live, "04"], [older, "03"], [previous, "03"], [caseVariant, "02"], [deleted, "06"],
  ]) {
    await database.query("UPDATE lucid_memory.memories SET created_at=$4 WHERE workspace_id=$1 AND user_id=$2 AND id=$3",
      [workspace, userId, record.id, `2026-01-02T03:04:${time}.678Z`]);
  }
  const edit = (id, patch) => client.update({ userId, id, patch });
  const firstOlder = await edit(older.id, { ifRevision: older.id, evidenceRefs: ["Fixture.Other"], retainHistory: true });
  const lastOlder = await edit(older.id, { ifRevision: firstOlder.revision, evidenceRefs: [], retainHistory: true });
  const lastPrevious = await edit(previous.id, { ifRevision: previous.id, evidenceRefs: [], retainPrevious: true });
  await edit(deleted.id, { ifRevision: deleted.id, evidenceRefs: refs, retainPrevious: true });
  await client.delete({ userId, id: deleted.id });

  const route = endpoint + "/evidence/lookup";
  const body = { user_id: userId, evidence_ref: evidenceRef, limit: 1 };
  error(await request(baseUrl, route, { method: "POST", body }), 401, "unauthenticated");
  error(await request(baseUrl, route, { method: "POST", key: apiKey, body: { ...body, workspace_id: workspace } }),
    400, "validation_error");
  const args = { userId, evidenceRef, limit: 1 };
  const start = status(await request(baseUrl, route, { method: "POST", key: apiKey, body }), 200, "EvidenceLookupPage");
  assert.deepEqual(start.items, []);
  assert.equal(typeof start.next_cursor, "string");
  assert.deepEqual(await client.lookupEvidence(args), { items: [], nextCursor: start.next_cursor });
  const cursor = start.next_cursor;
  for (const change of [{ userId: otherUser }, { evidenceRef: evidenceRef.toLowerCase() }, { cursor: cursor + "X" }]) {
    await assert.rejects(client.lookupEvidence({ ...args, cursor, ...change }), { status: 400, code: "invalid_cursor" });
  }
  await assert.rejects(otherWorkspace.lookupEvidence({ ...args, cursor }), { status: 400, code: "invalid_cursor" });
  const list = await client.list({ userId, limit: 1 });
  await assert.rejects(client.lookupEvidence({ ...args, cursor: list.nextCursor }), { status: 400, code: "invalid_cursor" });

  await client.delete({ userId, id: legacy.id });
  const changed = await edit(live.id, { ifRevision: live.id, evidenceRefs: refs, retainHistory: true });
  const next = await client.lookupEvidence({ ...args, cursor });
  const expectedLive = { id: live.id, currentRevision: changed.revision, live: true, retained: true };
  assert.deepEqual(next.items, [expectedLive]);
  const matchingHistory = [
    { id: older.id, currentRevision: lastOlder.revision, live: false, retained: true },
    { id: previous.id, currentRevision: lastPrevious.revision, live: false, retained: true },
  ].sort((a, b) => b.id.localeCompare(a.id));
  const third = await client.lookupEvidence({ ...args, cursor: next.nextCursor, limit: 2 });
  assert.deepEqual(third.items, matchingHistory);
  assert.equal(typeof third.nextCursor, "string");
  assert.deepEqual(await client.lookupEvidence({ ...args, cursor: third.nextCursor }), { items: [], nextCursor: null });
  const wire = status(await request(baseUrl, route, { method: "POST", key: apiKey, body: { ...body, cursor } }),
    200, "EvidenceLookupPage");
  assert.deepEqual(wire.items, [{ id: live.id, current_revision: changed.revision, live: true, retained: true }]);
  assert.deepEqual(await client.lookupEvidence({ userId, evidenceRef }), {
    items: [expectedLive, ...matchingHistory], nextCursor: null,
  });
  const liveOnly = (id) => ({ items: [{ id, currentRevision: id, live: true, retained: false }], nextCursor: null });
  assert.deepEqual(await client.lookupEvidence({ userId, evidenceRef: evidenceRef.toLowerCase() }), liveOnly(caseVariant.id));
  assert.deepEqual(await client.lookupEvidence({ userId: otherUser, evidenceRef }), liveOnly(foreignUser.id));
  assert.deepEqual(await otherWorkspace.lookupEvidence({ userId, evidenceRef }), liveOnly(foreignWorkspace.id));

  await assert.rejects(edit(live.id, { ifRevision: live.id, evidenceRefs: [] }), { status: 409, code: "revision_conflict" });
  await edit(live.id, { ifRevision: next.items[0].currentRevision, evidenceRefs: [] });
  await client.delete({ userId, id: older.id });
  await client.delete({ userId, id: previous.id });
  assert.deepEqual(await client.lookupEvidence({ userId, evidenceRef }), { items: [], nextCursor: null });
  console.log("Evidence lookup verified: empty continuation, both retention forms, scoped signed paging, guarded correction and deletion.");
}

async function proveRetentionPreview({ baseUrl, apiKey, workspaceBKey, database }) {
  const client = createMemoryClient({ baseUrl, apiKey });
  const otherWorkspace = createMemoryClient({ baseUrl, apiKey: workspaceBKey });
  const userId = "fixture-retention-preview";
  const otherUser = "fixture-retention-other";
  const sourceRef = "Fixture.Retention";
  const metadataEquals = { key: "Fixture.Class", value: "" };
  const metadata = { "Fixture.Class": "" };
  const oldest = "2026-01-02T03:04:05.677Z";
  const cutoff = "2026-01-02T03:04:05.678Z";
  const newer = "2026-01-02T03:04:05.679Z";
  const add = (fields = {}, sdk = client) => sdk.add({
    userId, text: "Synthetic retention candidate", sourceRef, metadata, ...fields,
  });
  const [first, tieOne, tieTwo, future, removed, caseMismatch, number, foreignUser, foreignWorkspace] = await Promise.all([
    add(), add(), add(), add(), add(), add({ sourceRef: "fixture.Retention" }),
    add({ metadata: { "Fixture.Class": false } }), add({ userId: otherUser }), add({}, otherWorkspace),
  ]);
  const dated = [[oldest, [first, removed, caseMismatch, number, foreignUser, foreignWorkspace]],
    [cutoff, [tieOne, tieTwo]], [newer, [future]]];
  for (const [stamp, receipts] of dated) {
    const ids = receipts.map(({ id }) => id);
    await database.query("UPDATE lucid_memory.memories SET created_at=$1 WHERE id=ANY($2::uuid[])", [stamp, ids]);
    await database.query("UPDATE lucid_memory.add_receipts SET created_at=$1 WHERE memory_id=ANY($2::uuid[])", [stamp, ids]);
  }

  const edited = await client.update({ userId, id: first.id, patch: {
    metadata, ifRevision: first.id, retainHistory: true, evidenceRefs: ["Fixture.Retention-Evidence"],
  } });
  await client.delete({ userId, id: removed.id });
  const args = { userId, createdThrough: cutoff, sourceRef, metadataEquals };
  const expected = [
    { id: first.id, revision: edited.revision, createdAt: oldest },
    ...[tieOne.id, tieTwo.id].sort().map((id) => ({ id, revision: id, createdAt: cutoff })),
  ];
  const before = await client.history({ userId, id: first.id });
  assert.deepEqual(await client.previewRetention(args), { items: expected, hasMore: false });
  assert.deepEqual(await client.previewRetention({ ...args, limit: 3 }), { items: expected, hasMore: false });
  assert.deepEqual(await client.previewRetention({ ...args, limit: 2 }), { items: expected.slice(0, 2), hasMore: true });
  assert.deepEqual(await client.previewRetention({ ...args, createdThrough: oldest }), { items: expected.slice(0, 1), hasMore: false });
  assert.deepEqual(await client.previewRetention({ ...args, createdThrough: "2026-01-02T03:04:05.676Z" }),
    { items: [], hasMore: false });
  assert.deepEqual(await client.previewRetention({ ...args, userId: otherUser }),
    { items: [{ id: foreignUser.id, revision: foreignUser.id, createdAt: oldest }], hasMore: false });
  assert.deepEqual(await otherWorkspace.previewRetention(args),
    { items: [{ id: foreignWorkspace.id, revision: foreignWorkspace.id, createdAt: oldest }], hasMore: false });

  const route = endpoint + "/retention/preview";
  const body = { user_id: userId, created_through: cutoff };
  error(await request(baseUrl, route, { method: "POST", body }), 401, "unauthenticated");
  error(await request(baseUrl, route, { method: "POST", key: apiKey, body: { ...body, workspace_id: "untrusted" } }),
    400, "validation_error");
  const wire = status(await request(baseUrl, route, { method: "POST", key: apiKey, body }), 200, "RetentionPreview");
  assert.ok(wire.items.every((item) => Object.keys(item).sort().join(",") === "created_at,id,revision"));
  assert.deepEqual(wire.items.map(({ id }) => id), [
    ...[first.id, caseMismatch.id, number.id].sort(), ...[tieOne.id, tieTwo.id].sort(),
  ]);
  assert.deepEqual(await client.history({ userId, id: first.id }), before);
  assert.deepEqual(await client.get({ userId, id: first.id }), edited);

  const start = await client.previewRetention({ ...args, cursor: null, limit: 2 });
  assert.deepEqual(start.items, expected.slice(0, 2));
  assert.equal(start.hasMore, true);
  assert.equal(typeof start.nextCursor, "string");
  const continuation = { ...args, cursor: start.nextCursor };
  const invalid = { status: 400, code: "invalid_cursor" };
  const { nextCursor: listCursor } = await client.list({ userId, limit: 1 });
  assert.equal(typeof listCursor, "string");
  const [payload, signature] = start.nextCursor.split(".");
  const tampered = payload + "." + (signature.startsWith("A") ? "B" : "A") + signature.slice(1);
  for (const change of [
    { userId: otherUser }, { createdThrough: newer }, { sourceRef: "fixture.Retention" },
    { metadataEquals: { key: "Fixture.Class", value: "changed" } },
    { cursor: listCursor }, { cursor: tampered },
  ]) await assert.rejects(client.previewRetention({ ...continuation, ...change }), invalid);
  await assert.rejects(otherWorkspace.previewRetention(continuation), invalid);
  await assert.rejects(client.list({ userId, cursor: start.nextCursor }), invalid);

  await client.delete({ userId, id: start.items.at(-1).id });
  const [last] = expected.slice(2);
  const finalEdit = await client.update({ userId, id: last.id, patch: { metadata, ifRevision: last.revision } });
  const final = { ...last, revision: finalEdit.revision };
  assert.deepEqual(await client.previewRetention(continuation),
    { items: [final], hasMore: false, nextCursor: null });
  assert.deepEqual(await client.previewRetention({ ...args, cursor: null, createdThrough: "2026-01-02T03:04:05.676Z" }),
    { items: [], hasMore: false, nextCursor: null });
  console.log("Retention preview verified: inclusive age, ordered bounded candidates, exact filters, both scopes, current revisions and unchanged history.");
  console.log("Retention pagination verified: UUID ties, deleted boundary and fresh revision, selector and scope binding, and the real Express browser proxy.");
}

async function proveRetentionApply({ baseUrl, apiKey, workspaceBKey, database, workspace }) {
  const client = createMemoryClient({ baseUrl, apiKey });
  const other = createMemoryClient({ baseUrl, apiKey: workspaceBKey });
  const userId = "fixture-retention-apply";
  const text = "Synthetic expiry batch";
  const sourceRef = "Fixture.Expiring";
  const metadataEquals = { key: "Fixture.Class", value: "" };
  const metadata = { "Fixture.Class": "" };
  const idempotencyKey = "fixture-retention-replay";
  const initialEvidence = ["Fixture.Original"];
  const addInput = { userId, text, sourceRef, metadata, evidenceRefs: initialEvidence };
  const [first, second, untouched] = await Promise.all([
    client.add(addInput, { idempotencyKey }), client.add(addInput), client.add(addInput),
  ]);
  const edited = await client.update({ userId, id: first.id, patch: {
    ifRevision: first.id, retainHistory: true, evidenceRefs: ["Fixture.Current"], changeReason: "Synthetic retention reason",
  } });
  await database.query(`
    UPDATE lucid_memory.memories SET embedding_revision=$4, embedding_identity=$5, embedding=ARRAY[1, 0]
    WHERE workspace_id=$1 AND user_id=$2 AND id=$3
  `, [workspace, userId, first.id, edited.revision, "e".repeat(64)]);
  const selector = { userId, createdThrough: "9999-01-01T00:00:00.000Z", sourceRef, metadataEquals };
  const preview = await client.previewRetention(selector);
  assert.equal(preview.items.length, 3);
  const items = preview.items.filter(({ id }) => id !== untouched.id).map(({ id, revision }) => ({ id, revision }));
  const approval = { ...selector, items };
  const current = await client.history({ userId, id: first.id });
  const missing = { status: 404, code: "not_found" };
  const stale = { status: 409, code: "revision_conflict" };
  const ineligible = { status: 409, code: "retention_conflict" };

  const path = endpoint + "/retention/apply";
  const body = { user_id: userId, created_through: selector.createdThrough, items };
  error(await request(baseUrl, path, { method: "POST", body }), 401, "unauthenticated");
  error(await request(baseUrl, path, { method: "POST", key: apiKey, body: { ...body, items: [] } }), 400, "validation_error");

  await assert.rejects(other.applyRetention(approval), missing);
  await assert.rejects(client.applyRetention({ ...approval, userId: "fixture-retention-other" }), missing);
  const unknown = randomUUID();
  await assert.rejects(client.applyRetention({ ...approval, items: [...items, { id: unknown, revision: unknown }] }), missing);
  await assert.rejects(client.applyRetention({ ...approval, items: [{ id: first.id, revision: first.id }, items.find(({ id }) => id === second.id)] }), stale);
  for (const selectorChange of [
    { createdThrough: "2026-01-01T00:00:00.000Z" },
    { sourceRef: sourceRef.toLowerCase() },
    { metadataEquals: { key: "Fixture.Missing", value: "" } },
    { metadataEquals: { key: metadataEquals.key, value: "different" } },
  ]) await assert.rejects(client.applyRetention({ ...approval, ...selectorChange }), ineligible);

  const countBatches = async () => (await database.query(`
    SELECT count(*)::int AS count FROM lucid_memory.retention_batches WHERE workspace_id=$1 AND user_id=$2
  `, [workspace, userId])).rows[0].count;
  const readEvents = async () => (await database.query(`
    SELECT format_version, operation, principal_id, approval_digest, effects, occurred_at, event_hash
    FROM lucid_memory.withdrawal_audit_events
    WHERE workspace_id=$1 AND user_id=$2 AND operation='retention.applied' ORDER BY sequence
  `, [workspace, userId])).rows;
  const verifyUnchanged = async () => {
    assert.deepEqual(await client.previewRetention(selector), preview);
    assert.deepEqual(await client.history({ userId, id: first.id }), current);
    assert.equal(await countBatches(), 0);
    assert.deepEqual(await readEvents(), []);
  };
  await verifyUnchanged();
  for (const [table, condition, failure] of [
    ["retention_batches", "true", "RAISE EXCEPTION 'Synthetic retention marker failure'"],
    ["retention_batches", "true", "RETURN NULL"],
    ["withdrawal_audit_events", "NEW.operation = 'retention.applied'", "RAISE EXCEPTION 'Synthetic retention ledger failure'"],
    ["withdrawal_audit_events", "NEW.operation = 'retention.applied'", "RETURN NULL"],
  ]) {
    await database.query(`
      CREATE FUNCTION lucid_memory.reject_fixture_retention() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.user_id = 'fixture-retention-apply' AND ${condition} THEN
          ${failure};
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER reject_fixture_retention BEFORE INSERT ON lucid_memory.${table}
        FOR EACH ROW EXECUTE FUNCTION lucid_memory.reject_fixture_retention()
    `);
    try {
      await assert.rejects(client.applyRetention(approval), { status: 500, code: "internal_error" });
      await verifyUnchanged();
    } finally {
      await database.query(`DROP TRIGGER reject_fixture_retention ON lucid_memory.${table}; DROP FUNCTION lucid_memory.reject_fixture_retention()`);
    }
  }

  await database.query(`
    CREATE FUNCTION lucid_memory.skip_fixture_retention_row() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.user_id = 'fixture-retention-apply' AND OLD.id = '${first.id}'::uuid AND NEW.deleted_at IS NOT NULL THEN
        RETURN NULL;
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER skip_fixture_retention_row BEFORE UPDATE ON lucid_memory.memories
      FOR EACH ROW EXECUTE FUNCTION lucid_memory.skip_fixture_retention_row()
  `);
  try {
    await assert.rejects(client.applyRetention(approval), { status: 500, code: "internal_error" });
    await verifyUnchanged();
  } finally {
    await database.query("DROP TRIGGER skip_fixture_retention_row ON lucid_memory.memories; DROP FUNCTION lucid_memory.skip_fixture_retention_row()");
  }

  const [receipt, replay] = await Promise.all([
    client.applyRetention(approval),
    client.applyRetention({ ...approval, items: items.slice().reverse().map(({ id, revision }) => ({
      id: id.toUpperCase(), revision: revision.toUpperCase(),
    })) }),
  ]);
  assert.deepEqual(receipt, { deletedIds: items.map(({ id }) => id).sort() });
  assert.deepEqual(replay, receipt);
  assert.equal(await countBatches(), 1);
  const retainedEvents = await readEvents();
  const { rows: [tombstone] } = await database.query(`
    SELECT max(deleted_at) AS occurred_at FROM lucid_memory.memories
    WHERE workspace_id=$1 AND user_id=$2 AND id=ANY($3::uuid[])
  `, [workspace, userId, receipt.deletedIds]);
  const byReviewedId = new Map(items.map(({ id, revision }) => [id, revision]));
  const effects = receipt.deletedIds.map((id) => [id, byReviewedId.get(id)]);
  assert.equal(retainedEvents.length, 1);
  const [{ event_hash, ...recorded }] = retainedEvents;
  assert.deepEqual(recorded, {
    format_version: 2, operation: "retention.applied", principal_id: "legacy", approval_digest: null,
    effects, occurred_at: tombstone.occurred_at,
  });
  assert.match(event_hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(await client.applyRetention({ ...approval, createdThrough: "0001-01-01T00:00:00.000Z" }), receipt);
  for (const { id } of items) {
    await assert.rejects(client.get({ userId, id }), missing);
    await assert.rejects(client.previous({ userId, id }), missing);
    await assert.rejects(client.history({ userId, id }), missing);
  }
  await assert.rejects(other.applyRetention(approval), missing);
  await assert.rejects(client.applyRetention({ ...approval, items: items.slice(0, 1) }), missing);
  assert.deepEqual(await client.add(addInput, { idempotencyKey }), first);
  assert.deepEqual((await client.previewRetention(selector)).items.map(({ id }) => id), [untouched.id]);
  assert.deepEqual((await client.search({ userId, query: "expiry", sourceRef })).items.map(({ id }) => id), [untouched.id]);
  const { rows: [purged] } = await database.query(`
    SELECT count(*)::int AS count, bool_and(deleted_at IS NOT NULL AND text IS NULL AND metadata IS NULL AND source_ref IS NULL
      AND evidence_refs IS NULL AND ${noRetainedRevisions}
      AND embedding_revision IS NULL AND embedding_identity IS NULL AND embedding IS NULL) AS content_free
    FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2 AND id=ANY($3::uuid[])
  `, [workspace, userId, receipt.deletedIds]);
  assert.deepEqual(purged, { count: 2, content_free: true });
  await assert.rejects(database.query(
    "INSERT INTO lucid_memory.retention_batches VALUES ($1, $2, 'invalid')", [workspace, userId]), { code: "23514" });
  for (const malformed of [
    [], [effects[0], effects[0]], effects.slice().reverse(), [[effects[0][0], null]],
    [["AAAAAAAA-0000-4000-8000-000000000000", effects[0][1]]], [[...effects[0], sourceRef]], [{ 0: effects[0][0], 1: effects[0][1] }],
  ]) {
    await assert.rejects(database.query(`
      INSERT INTO lucid_memory.withdrawal_audit_events
        (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id, effects, previous_hash, event_hash)
      VALUES ($1, $2, 1000, 2, 'retention.applied', now(), 'legacy', $3::jsonb, $4, $4)
    `, [workspace, userId, JSON.stringify(malformed), "0".repeat(64)]), {
      code: "23514", constraint: "withdrawal_audit_events_mutation_check",
    });
  }

  const writer = await database.connect();
  try {
    await writer.query("BEGIN");
    const revision = randomUUID();
    await writer.query(`
      UPDATE lucid_memory.memories SET edit_revision=$4 WHERE workspace_id=$1 AND user_id=$2 AND id=$3
    `, [workspace, userId, untouched.id, revision]);
    const approvalWhileEditing = assert.rejects(client.applyRetention({
      ...selector, items: [{ id: untouched.id, revision: untouched.id }],
    }), stale);
    void approvalWhileEditing.catch(() => {});
    await until(async () => (await database.query(`
      SELECT EXISTS (SELECT FROM pg_stat_activity WHERE wait_event_type='Lock'
        AND query LIKE '%created_at <= $4::timestamptz%'
        AND query LIKE '%ORDER BY id FOR NO KEY UPDATE%') AS blocked
    `)).rows[0].blocked, "Retention apply did not wait for the controlled edit");
    await writer.query("COMMIT");
    await approvalWhileEditing;
    assert.equal((await client.get({ userId, id: untouched.id })).revision, revision);
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
  }
  const assertAuditReplay = async () => assert.deepEqual(await readEvents(), retainedEvents);
  await assertAuditReplay();
  console.log("Retention audit verified: the whole scoped batch commits one event with all reviewed revisions, and denied, rolled-back and replayed batches append none.");
  console.log("Retention apply verified: scope, exact selector, reviewed-only deletion, atomic rollback and purge, and concurrent revision guards.");
  return { approval, receipt, assertAuditReplay };
}

async function proveConsolidationPreview({ baseUrl, apiKey, workspaceBKey }) {
  const client = createMemoryClient({ baseUrl, apiKey });
  const otherWorkspace = createMemoryClient({ baseUrl, apiKey: workspaceBKey });
  const userId = "fixture-consolidation";
  const text = "Synthetic duplicate for consolidation";
  const metadata = { MixedCase: { labels: [true, 2], check: "same" }, group: 1 };
  const sourceRef = "Fixture.Source";
  const add = (label, fields = {}) => client.add({ userId, text, metadata, ...fields }, { idempotencyKey: label });
  const [keep, remove, differentOwner, differentWorkspace] = await Promise.all([
    add("consolidate-keep", { evidenceRefs: ["Fixture.First", "Fixture.Shared"] }),
    add("consolidate-remove", { metadata: { group: 1, MixedCase: { check: "same", labels: [true, 2] } },
      sourceRef, evidenceRefs: ["Fixture.Shared", "Fixture.Second"] }),
    add("consolidate-other", { userId: "fixture-consolidation-other" }),
    otherWorkspace.add({ userId, text, metadata }),
  ]);
  const args = { userId, keepId: keep.id.toUpperCase(), removeId: remove.id };
  const read = (id) => client.get({ userId, id });
  const original = await read(keep.id);
  const edited = await client.update({ userId, id: keep.id, patch: {
    ifRevision: original.revision, retainHistory: true, evidenceRefs: original.evidenceRefs,
  } });
  const beforeHistory = await client.history({ userId, id: keep.id });
  const other = await read(remove.id);
  const expected = {
    keep: { id: keep.id, revision: edited.revision, evidenceRefs: ["Fixture.First", "Fixture.Shared"] },
    remove: { id: remove.id, revision: other.revision, sourceRef, evidenceRefs: ["Fixture.Shared", "Fixture.Second"] },
    replacement: { text, metadata, sourceRef, evidenceRefs: ["Fixture.First", "Fixture.Shared", "Fixture.Second"] },
  };
  assert.notEqual(edited.revision, original.revision);
  assert.deepEqual(await client.previewConsolidation(args), expected);
  assert.deepEqual(await client.previewConsolidation(args), expected);
  assert.deepEqual(await read(keep.id), edited);
  assert.deepEqual(await read(remove.id), other);
  assert.deepEqual(await client.history({ userId, id: keep.id }), beforeHistory);
  assert.deepEqual(await add("consolidate-keep", { evidenceRefs: original.evidenceRefs }), keep);
  assert.deepEqual((await client.search({ userId, query: "consolidation" })).items.map(({ id }) => id).sort(),
    [keep.id, remove.id].sort());

  const reverse = await client.previewConsolidation({ userId, keepId: remove.id, removeId: keep.id });
  assert.deepEqual(reverse, { keep: expected.remove, remove: expected.keep,
    replacement: { ...expected.replacement, evidenceRefs: ["Fixture.Shared", "Fixture.Second", "Fixture.First"] } });
  const missing = { status: 404, code: "not_found" };
  await assert.rejects(client.previewConsolidation({ ...args, userId: "fixture-consolidation-other" }), missing);
  await assert.rejects(otherWorkspace.previewConsolidation(args), missing);
  await assert.rejects(client.previewConsolidation({ ...args, keepId: differentOwner.id }), missing);
  await assert.rejects(client.previewConsolidation({ ...args, removeId: differentWorkspace.id }), missing);
  await assert.rejects(client.previewConsolidation({ ...args, removeId: randomUUID() }), missing);

  const conflict = { status: 409, code: "consolidation_conflict", retryable: false };
  const cases = [
    { text: text + " " },
    { metadata: { ...metadata, MixedCase: { labels: [2, true], check: "same" } } },
    { sourceRef: "fixture.Source" },
    { evidenceRefs: Array.from({ length: 7 }, (_, number) => "Fixture.More-" + number) },
  ];
  for (const [index, input] of cases.entries()) {
    const issue = await add("consolidate-conflict-" + index, input);
    const pair = { userId, keepId: index === 2 ? remove.id : keep.id, removeId: issue.id };
    await assert.rejects(client.previewConsolidation(pair), conflict);
  }
  const maximum = await add("consolidate-limit", {
    sourceRef, evidenceRefs: Array.from({ length: 6 }, (_, number) => "Fixture.Max-" + number),
  });
  assert.equal((await client.previewConsolidation({ userId, keepId: remove.id, removeId: maximum.id }))
    .replacement.evidenceRefs.length, 8);
  const noEvidence = await add("consolidate-no-evidence");
  const noSource = await add("consolidate-no-source");
  assert.deepEqual((await client.previewConsolidation({ userId, keepId: noEvidence.id, removeId: noSource.id }))
    .replacement, { text, metadata });

  const route = endpoint + "/consolidation/preview";
  const body = { user_id: userId, keep_id: keep.id.toUpperCase(), remove_id: remove.id };
  error(await request(baseUrl, route, { key: apiKey, method: "POST", body: { ...body, remove_id: keep.id } }), 400, "validation_error");
  error(await request(baseUrl, route, { method: "POST", body }), 401, "unauthenticated");
  const newRevision = await client.update({ userId, id: remove.id, patch: { metadata, ifRevision: other.revision } });
  assert.notEqual(newRevision.revision, other.revision);
  assert.equal((await client.previewConsolidation(args)).remove.revision, newRevision.revision);
  await client.delete({ userId, id: remove.id });
  await assert.rejects(client.previewConsolidation(args), missing);
  console.log("Consolidation preview verified: current scoped revisions, exact duplicate rules, unchanged reads and receipts, and deleted-pair denial.");
}

async function proveConsolidationDiscovery({ baseUrl, apiKey, workspaceBKey, database, workspace }) {
  const client = createMemoryClient({ baseUrl, apiKey });
  const otherWorkspace = createMemoryClient({ baseUrl, apiKey: workspaceBKey });
  const userId = "fixture-duplicate-discovery";
  const otherUser = "fixture-duplicate-discovery-other";
  const text = "Synthetic exact duplicate discovery fact";
  const padding = "x".repeat(1024);
  const ids = [];
  for (let index = 0; index < 102; index++) {
    const edition = index === 101 ? 0 : index;
    const metadata = index === 101 ? { padding, edition } : { edition, padding };
    ids.push((await client.add({ userId, text, metadata })).id);
  }
  const [keepId, removeId] = [ids[0], ids[101]];
  const group = [keepId, removeId].sort();
  const exact = { groups: [group], scannedCount: 102, truncated: false };
  const path = endpoint + "/consolidation/candidates";
  const query = path + "?" + new URLSearchParams({ user_id: userId });
  const raw = await request(baseUrl, query, { key: apiKey });
  assert.deepEqual(status(raw, 200, "ConsolidationCandidates"), { groups: [group], scanned_count: 102, truncated: false });
  assert.deepEqual(await client.discoverConsolidationCandidates({ userId }), exact);
  const first = await listing(baseUrl, apiKey, userId, 100);
  const second = await listing(baseUrl, apiKey, userId, 100, first.body.next_cursor);
  assert.equal(first.body.items.length, 100);
  assert.equal(second.body.items.length, 2);
  assert.ok(first.body.items.every(({ id }) => id !== keepId));
  assert.ok(Buffer.byteLength(raw.raw) * 100 < Buffer.byteLength(first.raw) + Buffer.byteLength(second.raw));

  const duplicate = { userId, text, metadata: { edition: 0, padding } };
  await client.add({ ...duplicate, userId: otherUser });
  await otherWorkspace.add(duplicate);
  const scopedSingleton = { groups: [], scannedCount: 1, truncated: false };
  assert.deepEqual(await otherWorkspace.discoverConsolidationCandidates({ userId }), scopedSingleton);
  assert.deepEqual(await client.discoverConsolidationCandidates({ userId: otherUser }), scopedSingleton);
  assert.deepEqual(await client.discoverConsolidationCandidates({ userId }), exact);
  error(await request(baseUrl, query), 401, "unauthenticated");
  error(await request(baseUrl, path, { key: apiKey }), 400, "validation_error");
  error(await request(baseUrl, query + "&workspace_id=fixture-workspace-b", { key: apiKey }), 400, "validation_error");

  const preview = await client.previewConsolidation({ userId, keepId, removeId });
  assert.deepEqual([preview.keep.revision, preview.remove.revision], [keepId, removeId]);
  await client.update({ userId, id: removeId, patch: { text: text + " " } });
  assert.deepEqual(await client.discoverConsolidationCandidates({ userId }), { ...exact, groups: [] });
  await client.update({ userId, id: removeId, patch: { text } });
  assert.deepEqual(await client.discoverConsolidationCandidates({ userId }), exact);
  await client.delete({ userId, id: removeId });
  assert.deepEqual(await client.discoverConsolidationCandidates({ userId }), { groups: [], scannedCount: 101, truncated: false });

  const tiedUser = "fixture-duplicate-discovery-ties";
  const inserted = await database.query(`
    INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
    SELECT $1, $2, ('deadbeef-1000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
      $3, jsonb_build_object('edition', CASE WHEN n <= 2 THEN 1 WHEN n <= 4 THEN 2 ELSE n END),
      '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'
    FROM generate_series(1, 256) AS n RETURNING id
  `, [workspace, tiedUser, text]);
  const [oldest, next, third, fourth] = inserted.rows.map(({ id }) => id).sort();
  assert.deepEqual(await client.discoverConsolidationCandidates({ userId: tiedUser }), {
    groups: [[oldest, next], [third, fourth]], scannedCount: 256, truncated: false,
  });
  await database.query(`
    INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
    VALUES ($1, $2, 'deadbeef-1000-4000-8000-000000000257', $3, '{"edition":257}',
      '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')
  `, [workspace, tiedUser, text]);
  assert.deepEqual(await client.discoverConsolidationCandidates({ userId: tiedUser }), {
    groups: [[third, fourth]], scannedCount: 256, truncated: true,
  });
  await client.delete({ userId: tiedUser, id: "deadbeef-1000-4000-8000-000000000257" });
  assert.deepEqual(await client.discoverConsolidationCandidates({ userId: tiedUser }), {
    groups: [[oldest, next], [third, fourth]], scannedCount: 256, truncated: false,
  });
  console.log("Consolidation discovery verified: compact groups, scope, current edits, tombstones, timestamp ties, exact scan ceiling and overflow.");
}

async function proveConsolidationDecision({ baseUrl, apiKey, workspaceBKey, database, workspace }) {
  const client = createMemoryClient({ baseUrl, apiKey });
  const other = createMemoryClient({ baseUrl, apiKey: workspaceBKey });
  const userId = "fixture-consolidation-decision";
  const text = "Synthetic reviewed policy";
  const add = (fields, idempotencyKey) => client.add({ userId, text, ...fields }, { idempotencyKey });
  const read = (id) => client.get({ userId, id });
  const review = async (keep, remove) => {
    const { keep: left, remove: right } = await client.previewConsolidation({ userId, keepId: keep.id, removeId: remove.id });
    return { userId, keepId: left.id, removeId: right.id, keepRevision: left.revision, removeRevision: right.revision };
  };
  const missing = { status: 404, code: "not_found" };
  const stale = { status: 409, code: "revision_conflict" };
  const conflict = { status: 409, code: "consolidation_conflict" };
  const readEvents = async () => (await database.query(`
    SELECT format_version, operation, principal_id, approval_digest, effects
    FROM lucid_memory.withdrawal_audit_events
    WHERE workspace_id = $1 AND user_id = $2 AND operation IN ('consolidation.applied', 'consolidation.rejected')
    ORDER BY sequence
  `, [workspace, userId])).rows;
  const [keep, remove] = await Promise.all([
    add({ evidenceRefs: ["Fixture.Keep"] }, "fixture-decision-keep"),
    add({ evidenceRefs: ["Fixture.Remove"], sourceRef: "Fixture.Transferred" }, "fixture-decision-remove"),
  ]);
  const beforeKeep = await read(keep.id);
  const beforeRemove = await read(remove.id);
  const rejected = { ...await review(keep, remove), decision: "reject" };
  assert.deepEqual(await client.decideConsolidation(rejected), {
    keepId: keep.id, removeId: remove.id, keepRevision: beforeKeep.revision, decision: "reject",
  });
  await assert.rejects(client.decideConsolidation({ ...rejected, decision: "approve" }), conflict);
  assert.deepEqual(await read(keep.id), beforeKeep);
  assert.deepEqual(await read(remove.id), beforeRemove);
  assert.deepEqual((await client.history({ userId, id: keep.id })).items, []);
  const rejectionEvent = {
    format_version: 2, operation: "consolidation.rejected", principal_id: "legacy", approval_digest: null,
    effects: [[keep.id, rejected.keepRevision, rejected.keepRevision], [remove.id, rejected.removeRevision, rejected.removeRevision]],
  };
  assert.deepEqual(await readEvents(), [rejectionEvent]);

  const reviewUpdate = await client.update({ userId, id: keep.id, patch: {
    ifRevision: beforeKeep.revision, retainHistory: true, evidenceRefs: beforeKeep.evidenceRefs, changeReason: "Synthetic review",
  } });
  const approve = { ...await review(keep, remove), decision: "approve" };
  assert.equal(approve.keepRevision, reviewUpdate.revision);
  const unlinked = await add({});
  const unlinkedPair = { ...await review(keep, unlinked), decision: "reject" };
  const ineligible = await client.update({ userId, id: unlinked.id, patch: { text: "Synthetic changed duplicate" } });
  assert.notEqual(ineligible.revision, unlinkedPair.removeRevision);
  await assert.rejects(client.decideConsolidation(unlinkedPair), stale);
  for (const outdated of [
    { ...approve, keepRevision: beforeKeep.revision, removeRevision: randomUUID() },
    { ...approve, removeRevision: randomUUID() },
  ]) await assert.rejects(client.decideConsolidation(outdated), stale);
  await assert.rejects(client.decideConsolidation({ ...approve, userId: "fixture-other-decision-owner" }), missing);
  await assert.rejects(other.decideConsolidation(approve), missing);

  const mismatched = await add({ text: "Synthetic unrelated policy" });
  await assert.rejects(client.decideConsolidation({ ...approve, removeId: mismatched.id, removeRevision: mismatched.id }), conflict);
  const route = endpoint + "/consolidation/decision";
  const body = { user_id: userId, keep_id: keep.id, remove_id: remove.id,
    keep_revision: approve.keepRevision, remove_revision: approve.removeRevision, decision: "approve" };
  error(await request(baseUrl, route, { method: "POST", body }), 401, "unauthenticated");
  error(await request(baseUrl, route, { key: apiKey, method: "POST", body: { ...body, keep_revision: null } }), 400, "validation_error");

  const beforeHistory = await client.history({ userId, id: keep.id });
  const verifyNoApproval = async () => {
    assert.deepEqual(await read(keep.id), reviewUpdate);
    assert.deepEqual(await read(remove.id), beforeRemove);
    assert.deepEqual(await client.history({ userId, id: keep.id }), beforeHistory);
    const receipts = await database.query("SELECT decision FROM lucid_memory.consolidation_decisions WHERE workspace_id=$1 AND user_id=$2",
      [workspace, userId]);
    assert.deepEqual(receipts.rows, [{ decision: "reject" }]);
    assert.deepEqual(await readEvents(), [rejectionEvent]);
  };
  await verifyNoApproval();
  await database.query(`
    CREATE FUNCTION lucid_memory.reject_fixture_approval() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.user_id = 'fixture-consolidation-decision' AND NEW.decision = 'approve' THEN
        RAISE EXCEPTION 'Synthetic approval receipt failure';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER reject_fixture_approval BEFORE INSERT ON lucid_memory.consolidation_decisions
    FOR EACH ROW EXECUTE FUNCTION lucid_memory.reject_fixture_approval()
  `);
  try {
    await assert.rejects(client.decideConsolidation(approve), { status: 500, code: "internal_error" });
    await verifyNoApproval();
  } finally {
    await database.query("DROP TRIGGER reject_fixture_approval ON lucid_memory.consolidation_decisions; DROP FUNCTION lucid_memory.reject_fixture_approval()");
  }

  for (const [table, field, action] of [
    ["consolidation_decisions", "decision", "approve"],
    ["withdrawal_audit_events", "operation", "consolidation.applied"],
  ]) {
    await database.query(`
      CREATE FUNCTION lucid_memory.suppress_fixture_approval() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.user_id = 'fixture-consolidation-decision' AND NEW.${field} = '${action}' THEN
          RETURN NULL;
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER suppress_fixture_approval BEFORE INSERT ON lucid_memory.${table}
      FOR EACH ROW EXECUTE FUNCTION lucid_memory.suppress_fixture_approval()
    `);
    try {
      await assert.rejects(client.decideConsolidation(approve), { status: 500, code: "internal_error" });
      await verifyNoApproval();
    } finally {
      await database.query(`
        DROP TRIGGER suppress_fixture_approval ON lucid_memory.${table};
        DROP FUNCTION lucid_memory.suppress_fixture_approval()
      `);
    }
  }

  for (const phase of ["survivor", "duplicate"]) {
    await database.query(`
      CREATE FUNCTION lucid_memory.suppress_fixture_approval() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.user_id = 'fixture-consolidation-decision' AND OLD.deleted_at IS NULL AND (
          ('${phase}' = 'survivor' AND NEW.id = '${keep.id}' AND NEW.edit_revision <> OLD.edit_revision) OR
          ('${phase}' = 'duplicate' AND NEW.deleted_at IS NOT NULL)
        ) THEN
          RETURN NULL;
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER suppress_fixture_approval BEFORE UPDATE ON lucid_memory.memories
      FOR EACH ROW EXECUTE FUNCTION lucid_memory.suppress_fixture_approval()
    `);
    try {
      await assert.rejects(client.decideConsolidation(approve), { status: 500, code: "internal_error" });
      await verifyNoApproval();
    } finally {
      await database.query("DROP TRIGGER suppress_fixture_approval ON lucid_memory.memories; DROP FUNCTION lucid_memory.suppress_fixture_approval()");
    }
  }

  const [receipt, replay] = await Promise.all([
    client.decideConsolidation(approve),
    client.decideConsolidation({ ...approve, keepId: keep.id.toUpperCase(), removeRevision: approve.removeRevision.toUpperCase() }),
  ]);
  assert.deepEqual(receipt, replay);
  assert.deepEqual(Object.keys(receipt).sort(), ["decision", "keepId", "keepRevision", "removeId"]);
  assert.notEqual(receipt.keepRevision, reviewUpdate.revision);
  const approvalEvent = {
    format_version: 2, operation: "consolidation.applied", principal_id: "legacy", approval_digest: null,
    effects: [[keep.id, approve.keepRevision, receipt.keepRevision], [remove.id, approve.removeRevision, null]],
  };
  assert.deepEqual(await readEvents(), [rejectionEvent, approvalEvent]);
  for (const [operation, effects] of [
    ["consolidation.applied", [approvalEvent.effects[0]]],
    ["consolidation.applied", [approvalEvent.effects[0], rejectionEvent.effects[1]]],
    ["consolidation.applied", rejectionEvent.effects],
    ["consolidation.applied", [approvalEvent.effects[0], [keep.id, approve.removeRevision, null]]],
    ["consolidation.rejected", approvalEvent.effects],
  ]) {
    await assert.rejects(database.query(`
      UPDATE lucid_memory.withdrawal_audit_events SET effects = $4
      WHERE workspace_id = $1 AND user_id = $2 AND operation = $3
    `, [workspace, userId, operation, JSON.stringify(effects)]), {
      code: "23514", constraint: "withdrawal_audit_events_mutation_check",
    });
  }
  const after = await read(keep.id);
  assert.deepEqual(after, { ...reviewUpdate, updatedAt: after.updatedAt, revision: receipt.keepRevision,
    evidenceRefs: ["Fixture.Keep", "Fixture.Remove"], sourceRef: "Fixture.Transferred" });
  assert.deepEqual((await client.search({ userId, query: "reviewed", sourceRef: after.sourceRef })).items.map(({ id }) => id), [keep.id]);
  await assert.rejects(read(remove.id), missing);
  await assert.rejects(client.history({ userId, id: remove.id }), missing);
  assert.deepEqual(await add({ evidenceRefs: ["Fixture.Remove"], sourceRef: after.sourceRef }, "fixture-decision-remove"), remove);
  await assert.rejects(read(remove.id), missing);
  assert.deepEqual(await add({ evidenceRefs: ["Fixture.Keep"] }, "fixture-decision-keep"), keep);
  const history = await client.history({ userId, id: keep.id });
  const lineage = { id: remove.id, revision: beforeRemove.revision };
  assert.deepEqual(history.items, [{
    revision: reviewUpdate.revision, text, metadata: {}, updatedAt: reviewUpdate.updatedAt,
    evidenceRefs: ["Fixture.Keep"], consolidatedFrom: lineage,
  }, ...beforeHistory.items]);
  assert.equal(Object.hasOwn((await client.previous({ userId, id: keep.id })).previous, "consolidatedFrom"), false);
  await assert.rejects(database.query(
    `UPDATE lucid_memory.memory_revisions SET consolidated_from_revision=NULL
     WHERE workspace_id=$1 AND user_id=$2 AND memory_id=$3 AND consolidated_from_id IS NOT NULL`,
    [workspace, userId, keep.id]), { code: "23514", constraint: "memory_revision_consolidation_complete" });
  assert.deepEqual(await client.history({ userId, id: keep.id }), history);
  const corrected = await client.update({ userId, id: keep.id, patch: {
    ifRevision: after.revision, retainHistory: true, text: "Synthetic correction",
  } });
  assert.deepEqual((await client.history({ userId, id: keep.id })).items[1].consolidatedFrom, lineage);
  const cleared = await client.update({ userId, id: keep.id, patch: { ifRevision: corrected.revision, text } });
  assert.deepEqual(await client.history({ userId, id: keep.id }), { currentRevision: cleared.revision, items: [] });
  await client.delete({ userId, id: keep.id });
  assert.deepEqual(await client.decideConsolidation(approve), receipt);
  assert.deepEqual(await client.decideConsolidation(rejected), {
    keepId: keep.id, removeId: remove.id, keepRevision: beforeKeep.revision, decision: "reject",
  });
  await assert.rejects(other.decideConsolidation(approve), missing);
  assert.deepEqual(await readEvents(), [rejectionEvent, approvalEvent]);

  const [left, right] = await Promise.all([add({}), add({})]);
  const forward = { ...await review(left, right), decision: "approve" };
  const reverse = { ...await review(right, left), decision: "approve" };
  const outcomes = await Promise.allSettled([client.decideConsolidation(forward), client.decideConsolidation(reverse)]);
  const accepted = outcomes.find(({ status }) => status === "fulfilled");
  const denied = outcomes.find(({ status }) => status === "rejected");
  assert.equal(accepted?.value.decision, "approve");
  assert.equal(denied?.reason.code, "not_found");
  const survivingId = accepted.value.keepId;
  const vanishedId = accepted.value.removeId;
  const loser = survivingId === left.id ? reverse : forward;
  await assert.rejects(client.decideConsolidation(loser), missing);
  assert.deepEqual(await readEvents(), [rejectionEvent, approvalEvent, {
    ...approvalEvent, effects: [[survivingId, survivingId, accepted.value.keepRevision], [vanishedId, vanishedId, null]],
  }]);
  await client.delete({ userId, id: survivingId });
  const { rows: [purged] } = await database.query(`
    SELECT count(*)::int AS count, bool_and(text IS NULL AND metadata IS NULL AND source_ref IS NULL
      AND evidence_refs IS NULL AND ${noRetainedRevisions}) AS content_free
    FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2 AND id IN ($3, $4, $5, $6)
  `, [workspace, userId, keep.id, remove.id, survivingId, vanishedId]);
  assert.deepEqual(purged, { count: 4, content_free: true });
  const expectedEvents = await readEvents();
  console.log("Consolidation decision verified: both scoped guards, terminal rejection, same and reversed retries, late rollback, lineage, and purge.");
  return {
    approve, receipt, rejected, rejectedReceipt: {
      decision: "reject", keepId: keep.id, removeId: remove.id, keepRevision: rejected.keepRevision,
    },
    assertAuditReplay: async () => assert.deepEqual(await readEvents(), expectedEvents),
  };
}

async function proveDefaultPageSize({ service, database, apiKey, workspace }) {
  const owner = "fixture-default-page-size";
  const text = "Synthetic default page record";
  const created = Date.UTC(2026, 0, 2, 3, 4, 5, 40);
  const positions = Array.from({ length: 21 }, (_, index) => ({
    workspace, owner, id: randomUUID(), time: new Date(created - index).toISOString(),
  }));
  const neighbors = [
    { ...positions[0], owner: "fixture-default-page-neighbor", id: randomUUID() },
    { ...positions[0], workspace: "fixture-workspace-b", id: randomUUID() },
  ];
  const rows = [...positions, ...neighbors];
  const fixture = [rows.map((row) => row.workspace), rows.map((row) => row.owner), rows.map((row) => row.id)];
  const keys = "unnest($1::text[], $2::text[], $3::uuid[])";
  let inserted = 0;
  try {
    const added = await database.query(`INSERT INTO lucid_memory.memories
      (workspace_id, user_id, id, text, metadata, created_at, updated_at)
      SELECT workspace_id, user_id, id, $5, '{}'::jsonb, stamp, stamp
      FROM unnest($1::text[], $2::text[], $3::uuid[], $4::timestamptz[]) AS fixture(workspace_id, user_id, id, stamp)
    `, [...fixture, rows.map((row) => row.time), text]);
    inserted = added.rowCount;
    assert.equal(inserted, 23);
    const page = async (cursor) => status(await request(service, endpoint + "?" +
      new URLSearchParams({ user_id: owner, ...(cursor === undefined ? {} : { cursor }) }), { key: apiKey }), 200, "ListResult");
    const observed = (items) => items.map(({ id, user_id, created_at }) => [id, user_id, created_at]);
    const expected = (items) => items.map(({ id, owner, time }) => [id, owner, time]);
    const first = await page();
    assert.ok(isDeepStrictEqual(observed(first.items), expected(positions.slice(0, 20))),
      "An omitted limit must return exactly the first 20 scoped records in order.");
    assert.ok(typeof first.next_cursor === "string" && first.next_cursor.length > 0);
    const last = await page(first.next_cursor);
    assert.ok(isDeepStrictEqual(observed(last.items), expected(positions.slice(20))),
      "The omitted-limit continuation must return exactly the remaining scoped record.");
    assert.equal(last.next_cursor, null);
  } finally {
    const deleted = await database.query(`DELETE FROM lucid_memory.memories
      WHERE (workspace_id, user_id, id) IN (SELECT * FROM ${keys})`, fixture);
    assert.equal(deleted.rowCount, inserted, "Remove exactly the owned pagination fixtures.");
    const { rows: [remaining] } = await database.query(`SELECT
      (SELECT count(*)::integer FROM lucid_memory.memories WHERE
        (workspace_id, user_id, id) IN (SELECT * FROM ${keys})) AS memories,
      (SELECT count(*)::integer FROM lucid_memory.add_receipts WHERE
        (workspace_id, user_id, memory_id) IN (SELECT * FROM ${keys})) AS receipts`, fixture);
    assert.deepEqual(remaining, { memories: 0, receipts: 0 });
  }
  console.log("Default page verified: omitted limit returned 20 scoped records and one terminal record, then cleanup left no rows or receipts.");
}

const runBrowser = process.env.LUCID_TEST_BROWSER === "1";
const serviceTimeout = 270_000;
// Chromium exercises the same service and database through additional sequential scenarios.
const browserAllowance = 180_000;
const timeout = serviceTimeout + (runBrowser ? browserAllowance : 0);

test("assistant storage upgrades schema 26 and enforces scoped bindings and receipts", { timeout }, proveAssistantStorage);

test("assistant create serializes scoped claims and commits one replayable audited result", { timeout }, proveAssistantCreate);

test("assistant correction guards one live revision and replays its attributed result", { timeout }, proveAssistantCorrection);
test("assistant deletion retires one bound revision and replays its attributed result", { timeout }, proveAssistantDeletion);

test("assistant apply binds reviewed HTTP writes and replay to current authority", { timeout }, proveAssistantApply);

test("assistant write limits cover keyed creates, correction retries and direct deletion", { timeout }, proveAssistantWriteLimits);

test("reviewed memory erasure removes active and historical projections and preserves authorized replay", { timeout }, proveMemoryErase);

test("reviewed memory erasure rolls back failed projections, audit or receipt writes", { timeout }, proveMemoryEraseRollback);

test("scoped history pruning batches expired revisions and preserves authorized replay", { timeout }, proveHistoryPrune);

test("history pruning rolls back incomplete deletes, audit or receipt writes", { timeout }, proveHistoryPruneRollback);
test("audit conformance joins reviewed withdrawal, durable recall and independently verified export", { timeout }, proveAuditConformance);
test("audit conformance verifies lexical recall through interrupted commit, outage and response loss", { timeout }, proveAuditRecallFaults);
test("bounded English lexical evaluation compares a scoped challenge with default search", { timeout }, proveBoundedLexical);
test("filtered English ranking matches ordered default recall receipts on equivalent terms", { timeout }, proveFilteredLexical);
test("opt-in lexical recall receipts record exactly the scoped response before success", { timeout }, proveLexicalRecallReceipts);

test("scoped history hold protects destructive writes and survives restart", { timeout }, proveHistoryHold);

test("history hold rolls back on failed audit or receipt insertion", { timeout }, proveHoldRollback);

test("operator history retention captures unflagged edits and hides expired predecessors in PostgreSQL", { timeout }, async (t) => {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, apiKey, workspaceBKey, cursorSecret, service, workspace, adminEnv, version } = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  const historyEnv = { ...adminEnv, MEMORY_POINT_IN_TIME_READS: "true" };
  const retaining = await fixture.start({ ...historyEnv, MEMORY_HISTORY_RETENTION_DAYS: "2" });
  await until(async () => (await request(service, "/ready")).status === 200, "retaining service readiness");
  const sdk = createMemoryClient({ baseUrl: service, apiKey });
  const userId = "fixture-retention-history +/青";
  const evidenceRef = "fixture.history.expiring";
  const independentRef = "fixture.history.independent";
  const selectors = { userId, evidenceRef };
  const input = { userId, text: "synthetic revision zero", sourceRef: "fixture.history.source", evidenceRefs: [evidenceRef] };
  const addOptions = { idempotencyKey: "fixture-retention-history-key" };
  const receipt = await sdk.add(input, addOptions);
  const target = { userId, id: receipt.id };
  const scope = [workspace, userId, receipt.id];
  const liveScope = "workspace_id = $1 AND user_id = $2 AND id = $3";
  const revisionScope = "workspace_id = $1 AND user_id = $2 AND memory_id = $3";
  const start = await database.query(`SELECT history_at FROM lucid_memory.memories WHERE ${liveScope}`, scope);
  const at = start.rows[0].history_at.toISOString();
  await database.query("SELECT pg_sleep(0.004)");
  const initial = await sdk.get(target);
  const edits = [initial];
  for (let i = 1; i <= 7; i += 1) {
    const flags = i === 1 ? { retainPrevious: false, evidenceRefs: [evidenceRef] } : {};
    const evidence = i === 7 ? { evidenceRefs: [evidenceRef, independentRef] } : {};
    edits.push(await sdk.update({
      ...target, patch: { ...flags, ...evidence, text: `synthetic revision ${i}`, ifRevision: edits.at(-1).revision },
    }));
  }
  const current = edits.at(-1);
  await assert.rejects(sdk.update({ ...target, patch: { text: "stale edit", ifRevision: initial.revision } }),
    { status: 409, code: "revision_conflict" });
  const stored = (await database.query(`
    SELECT revision, extract(epoch FROM history_expires_at - history_until)::integer AS lifetime
    FROM lucid_memory.memory_revisions WHERE ${revisionScope} ORDER BY position
  `, scope)).rows;
  assert.deepEqual(stored, edits.slice(0, -1).map(({ revision }) => ({ revision, lifetime: 172800 })));
  const listed = async () => (await sdk.history(target)).items.map(({ revision }) => revision);
  assert.deepEqual(await listed(), edits.slice(2, 7).reverse().map(({ revision }) => revision));
  assert.deepEqual(await sdk.get({ ...target, asOf: at }), initial);

  const other = createServer(createMemoryApp({
    pool: database, cursorSecret, principals: [{ key: workspaceBKey, workspace: "fixture-history-peer" }],
    pointInTimeReads: true, historyRetentionDays: 2,
  }));
  const otherUrl = `http://127.0.0.1:${await listen(other)}`;
  t.after(() => closeServer(other));
  const foreign = createMemoryClient({ baseUrl: otherUrl, apiKey: workspaceBKey });
  const missing = { status: 404, code: "not_found" };
  await assert.rejects(foreign.get({ ...target, asOf: at }), missing);
  await assert.rejects(foreign.previous(target), missing);
  await assert.rejects(sdk.history({ ...target, userId: "fixture-history-peer" }), missing);
  await assert.rejects(sdk.get({ ...target, userId: "fixture-history-peer", asOf: at }), missing);

  const embeddedReceipt = await foreign.add({ userId, text: "embedded predecessor" },
    { idempotencyKey: "fixture-embedded-history-key" });
  const embeddedTarget = { userId, id: embeddedReceipt.id };
  const embeddedInitial = await foreign.get(embeddedTarget);
  await foreign.update({ ...embeddedTarget, patch: { text: "embedded replacement", ifRevision: embeddedInitial.revision } });
  assert.equal((await foreign.previous(embeddedTarget)).previous.revision, embeddedInitial.revision);
  await assert.rejects(sdk.previous(embeddedTarget), missing);
  await foreign.delete(embeddedTarget);

  await assert.rejects(database.query(`
    UPDATE lucid_memory.memory_revisions SET history_expires_at = history_until WHERE ${revisionScope}
  `, scope), { code: "23514", constraint: "memory_revision_history_expiry" });
  await assert.rejects(database.query(`
    UPDATE lucid_memory.memory_revisions SET history_expires_at = 'infinity' WHERE ${revisionScope}
  `, scope), { code: "23514", constraint: "memory_revision_history_expiry" });
  // Set fixture deadlines explicitly rather than waiting for the configured two days.
  await database.query("SELECT pg_sleep(0.004)");
  const expired = [initial.revision, edits[6].revision];
  const aged = await database.query(`
    UPDATE lucid_memory.memory_revisions
    SET history_expires_at = date_trunc('milliseconds', statement_timestamp())
    WHERE ${revisionScope} AND revision = ANY($4::uuid[])
  `, [...scope, expired]);
  assert.equal(aged.rowCount, expired.length);
  await assert.rejects(sdk.get({ ...target, asOf: at }), missing);
  assert.equal((await sdk.previous(target)).previous.revision, edits[5].revision);
  assert.deepEqual(await listed(), edits.slice(1, 6).reverse().map(({ revision }) => revision));
  assert.deepEqual(await sdk.get(target), current);
  assert.deepEqual((await sdk.list({ userId })).items, [current]);
  assert.equal((await sdk.search({ userId, query: "synthetic" })).items[0].id, current.id);
  assert.deepEqual(await sdk.add(input, addOptions), receipt);

  const exited = once(retaining, "exit", { signal: AbortSignal.timeout(8_000) });
  assert.ok(retaining.kill("SIGTERM"));
  assert.deepEqual(await exited, [0, null]);
  await fixture.start(historyEnv);
  await until(async () => (await request(service, "/ready")).status === 200, "legacy retention readiness");
  await assert.rejects(sdk.get({ ...target, asOf: at }), missing);
  assert.equal((await sdk.previous(target)).previous.revision, edits[5].revision);
  const sibling = await foreign.add({ userId, text: "Synthetic independent workspace", evidenceRefs: [evidenceRef] },
    { idempotencyKey: "fixture-retention-history-sibling" });
  const siblingReview = await foreign.previewEvidenceWithdrawal(selectors);
  const review = await sdk.previewEvidenceWithdrawal(selectors);
  assert.deepEqual(review.items, [{ id: target.id, revision: current.revision, action: "keep",
    remainingEvidenceRefs: [independentRef], retainedRemoved: 2, retainedUpdated: 0 }]);
  const approval = ({ reviewToken, items }) => ({
    ...selectors, reviewToken, items: items.map(({ id, revision }) => ({ id, revision })),
  });
  const legacyToken = (evidence, id, revision) => createHmac("sha256", cursorSecret).update(JSON.stringify([
    "evidence-withdrawal-review-v1", workspace, userId, evidence, [[id, revision]],
  ])).digest("hex");
  const conflict = { status: 409, code: "evidence_withdrawal_conflict" };
  await assert.rejects(sdk.applyEvidenceWithdrawal({
    ...approval(review), reviewToken: legacyToken(evidenceRef, target.id, current.revision),
  }), conflict);
  await assert.rejects(sdk.applyEvidenceWithdrawal({ ...approval(review), userId: "fixture-history-peer" }), conflict);
  await assert.rejects(foreign.applyEvidenceWithdrawal(approval(review)), conflict);

  // Simulate independent expiry pruning without changing the live revision.
  const removeSnapshot = (revision) => database.query(`
    DELETE FROM lucid_memory.memory_revisions WHERE ${revisionScope} AND revision = $4
  `, [...scope, revision]);
  assert.equal((await removeSnapshot(edits[6].revision)).rowCount, 1);
  assert.deepEqual(await sdk.previewEvidenceWithdrawal(selectors), review);
  const replacement = randomUUID();
  const changed = await database.query(`
    UPDATE lucid_memory.memory_revisions SET revision = $5 WHERE ${revisionScope} AND revision = $4
  `, [...scope, initial.revision, replacement]);
  assert.equal(changed.rowCount, 1);
  const substituted = await sdk.previewEvidenceWithdrawal(selectors);
  assert.deepEqual(substituted.items, review.items);
  assert.notEqual(substituted.reviewToken, review.reviewToken);
  await assert.rejects(sdk.applyEvidenceWithdrawal(approval(review)), conflict);
  assert.equal((await removeSnapshot(replacement)).rowCount, 1);
  const refreshed = await sdk.previewEvidenceWithdrawal(selectors);
  assert.deepEqual(refreshed.items, [{ ...review.items[0], retainedRemoved: 1 }]);
  await assert.rejects(sdk.applyEvidenceWithdrawal(approval(substituted)), conflict);
  assert.deepEqual(await sdk.get(target), current);
  assert.deepEqual(await foreign.previewEvidenceWithdrawal(selectors), siblingReview);
  const withdrawalEvents = async () => (await database.query(`
    SELECT effects FROM lucid_memory.withdrawal_audit_events
    WHERE workspace_id = $1 AND user_id = $2 AND operation = 'evidence.withdrawn'
  `, [workspace, userId])).rows;
  assert.deepEqual(await withdrawalEvents(), []);

  const apply = approval(refreshed);
  const withdrawal = await sdk.applyEvidenceWithdrawal(apply);
  assert.deepEqual(withdrawal, { deletedIds: [], keptIds: [target.id] });
  assert.deepEqual(await sdk.applyEvidenceWithdrawal(apply), withdrawal);
  const surviving = await sdk.get(target);
  assert.deepEqual(surviving.evidenceRefs, [independentRef]);
  assert.deepEqual(await withdrawalEvents(), [{ effects: [[target.id, current.revision, surviving.revision, 1, 0]] }]);
  assert.deepEqual((await foreign.get({ userId, id: sibling.id })).evidenceRefs, [evidenceRef]);
  const remains = (await database.query(`
    SELECT revision FROM lucid_memory.memory_revisions WHERE ${revisionScope} ORDER BY position
  `, scope)).rows.map(({ revision }) => revision);
  assert.deepEqual(remains, edits.slice(2, 6).map(({ revision }) => revision));
  await sdk.delete(target);
  assert.equal((await database.query(`SELECT 1 FROM lucid_memory.memory_revisions WHERE ${revisionScope}`, scope)).rowCount, 0);
  await assert.rejects(sdk.history(target), missing);
  assert.deepEqual(await sdk.add(input, addOptions), receipt);

  const soleEvidence = "fixture.history.delete";
  const { id } = await sdk.add({ userId, text: "Synthetic predecessor without evidence" });
  const live = await sdk.update({ userId, id, patch: { ifRevision: id, retainPrevious: true, evidenceRefs: [soleEvidence] } });
  const deleteReview = await sdk.previewEvidenceWithdrawal({ userId, evidenceRef: soleEvidence });
  assert.deepEqual(deleteReview.items, [{ id, revision: live.revision, action: "delete",
    remainingEvidenceRefs: [], retainedRemoved: 1, retainedUpdated: 0 }]);
  assert.equal((await database.query(`DELETE FROM lucid_memory.memory_revisions WHERE ${revisionScope}`,
    [workspace, userId, id])).rowCount, 1);
  const deleteApproval = { ...approval(deleteReview), evidenceRef: soleEvidence };
  await assert.rejects(sdk.applyEvidenceWithdrawal(deleteApproval), conflict);
  await assert.rejects(sdk.applyEvidenceWithdrawal({ ...deleteApproval, reviewToken: legacyToken(soleEvidence, id, live.revision) }), conflict);
  assert.deepEqual(await sdk.get({ userId, id }), live);
  const emptyHistoryReview = await sdk.previewEvidenceWithdrawal({ userId, evidenceRef: soleEvidence });
  assert.deepEqual(emptyHistoryReview.items, [{ ...deleteReview.items[0], retainedRemoved: 0 }]);
  assert.deepEqual(await sdk.applyEvidenceWithdrawal({ ...deleteApproval, reviewToken: emptyHistoryReview.reviewToken }),
    { deletedIds: [id], keptIds: [] });
  console.log(`History retention deadline, scope, restart and reviewed snapshot effects verified on PostgreSQL ${version.version.split(" ")[0]}.`);
});

test("compiled service and migration commands use a real isolated PostgreSQL 16 database", { timeout }, async (t) => {
  const fixture = createServiceFixture();
  t.after(fixture.close);
  const { database, container, dbPassword, apiKey, workspaceBKey, cursorSecret, logs, connectionString,
    mapping, version, service, workspace, adminEnv } = await fixture.initialize();
  const { start, runCommand } = fixture;
  const stopStandalone = async (child) => {
    const closed = once(child, "close", { signal: AbortSignal.timeout(8_000) });
    void closed.catch(() => {}); // Preserve the signal assertion if the child has already exited.
    assert.equal(child.kill("SIGTERM"), true);
    assert.deepEqual(await closed, [0, null]);
  };
  report(`loopback PostgreSQL ${version.version.split(" ")[0]}`);

  const user = "fixture-user-a";
  const otherUser = "fixture-user-b";
  const content = "synthetic-marker-unique  Café 日本語";
  const add = (base, key, owner, replay, text = content, metadata, sourceRef) =>
    postMemory(base, key, owner, replay, text, metadata, sourceRef);

  await database.query("CREATE DATABASE phase1a_non_utf8 TEMPLATE template0 ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C'");
  const incompatibleUrl = new URL(connectionString);
  incompatibleUrl.pathname = "/phase1a_non_utf8";
  const incompatibleEnv = { ...adminEnv, MEMORY_DATABASE_URL: incompatibleUrl.toString() };
  await runCommand("status", 1, '"status":"incompatible"', incompatibleEnv);
  await runCommand("migrate", 1, "Migration failed", incompatibleEnv);
  const incompatibleDatabase = new pg.Pool({
    connectionString: incompatibleUrl.toString(), connectionTimeoutMillis: 800, statement_timeout: 4_000,
  });
  try {
    const { rows } = await incompatibleDatabase.query(
      "SELECT current_setting('server_encoding') AS encoding, to_regnamespace('lucid_memory') IS NULL AS no_schema",
    );
    assert.deepEqual(rows, [{ encoding: "LATIN1", no_schema: true }], "Refused LATIN1 migration leaves no application schema");
    const incompatibleHost = await start(incompatibleEnv);
    try {
      status(await request(service, "/health"), 200, "Status");
      error(await request(service, "/ready"), 503, "unavailable");
      error(await listing(service, apiKey, user), 503, "unavailable");
    } finally {
      await stopStandalone(incompatibleHost);
    }
    await proveStandaloneCliMatrix({ database, connectionString, adminEnv, incompatibleUrl, service });
    const { rows: afterMatrix } = await incompatibleDatabase.query(
      "SELECT current_setting('server_encoding') AS encoding, to_regnamespace('lucid_memory') IS NULL AS no_schema",
    );
    assert.deepEqual(afterMatrix, rows, "Imported status and refused migration leave the incompatible database untouched.");
  } finally {
    await incompatibleDatabase.end();
  }
  console.log("PostgreSQL engine verified: rejected LATIN1 migration left no application schema.");
  await runCommand("start", 1, "Set MEMORY_API_KEY", { ...adminEnv, MEMORY_API_KEY: "invalid" });
  const occupied = createServer();
  try {
    const occupiedPort = await listen(occupied);
    await runCommand("start", 1, "Service could not bind the configured address.",
      { ...adminEnv, MEMORY_PORT: String(occupiedPort) });
  } finally {
    if (occupied.listening) await closeServer(occupied);
  }
  console.log("Standalone startup verified: occupied loopback port failed cleanly with the bounded bind diagnostic.");
  await runCommand("status", 1, '"status":"unmigrated"');
  const readinessStatus = async (expected, description) => {
    let reply;
    await until(async () => {
      reply = await request(service, "/ready");
      return reply.status === expected;
    }, description, 10_750);
    if (expected === 200) status(reply, 200, "Status");
    else error(reply, 503, "unavailable");
  };
  let child = await start();
  status(await request(service, "/health"), 200, "Status");
  error(await request(service, "/health?extra=yes"), 400, "validation_error");
  error(await request(service, "/ready?extra=yes"), 400, "validation_error");
  error(await request(service, "/ready"), 503, "unavailable");
  error(await listing(service, apiKey, user), 503, "unavailable");
  await runCommand("migrate", 0, '"status":"ready"');
  await runCommand("migrate", 0, '"status":"ready"');
  await runCommand("status", 0, '"status":"ready"');
  await readinessStatus(200, "the monitor to observe explicit migrations");
  const { rows: schema } = await database.query("SELECT version FROM lucid_memory.schema_migrations ORDER BY version");
  assert.deepEqual(schema.map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27]);
  report("fresh and repeat migrations, readiness and invalid startup");
  await assertDeleteUsesOneTimestamp({ database, workspace });

  {
    let startedProbes = 0;
    let completedProbes = 0;
    const pool = {
      async query(...args) {
        startedProbes += 1;
        const result = await database.query(...args);
        completedProbes += 1;
        return result;
      },
    };
    const app = createMemoryApp({ pool, principals: [{ key: apiKey, workspace }], cursorSecret });
    let framed;
    const monitoring = createServer((incoming, outgoing) => {
      if (incoming.method === "POST") {
        framed = Object.hasOwn(incoming.headersDistinct, "content-length") ||
          Object.hasOwn(incoming.headersDistinct, "transfer-encoding");
      }
      app(incoming, outgoing);
    });
    try {
      const base = `http://127.0.0.1:${await listen(monitoring)}`;
      const readyUrl = base + "/ready";
      const head = await fetch(readyUrl, { method: "HEAD", signal: AbortSignal.timeout(3_000) });
      assert.equal(head.status, 404, "HEAD readiness must return HTTP 404");
      assert.equal(await head.text(), "");
      assert.equal(head.headers.get("cache-control"), "no-store");
      assert.ok(schemas.RequestId.safeParse(head.headers.get("x-request-id")).success);
      assert.equal(startedProbes, 0, "HEAD readiness must not start PostgreSQL probes");

      const incomplete = await request(base, endpoint + "?user_id", { key: apiKey });
      assert.equal(error(incomplete, 400, "validation_error"), "Check the request fields.");
      const url = new URL(base + endpoint);
      const empty = socketRequest(url, {
        method: "POST", setDefaultHeaders: false, signal: AbortSignal.timeout(3_000),
        headers: { host: url.host, authorization: `Bearer ${apiKey}`,
          "idempotency-key": "fixture-missing-json", "content-type": "application/json" },
      });
      const received = once(empty, "response");
      const closed = new Promise((resolve) => empty.once("close", resolve));
      let requestFailed = false;
      empty.on("error", () => { requestFailed = true; });
      empty.end();
      const chunks = [];
      let emptyReply;
      try {
        [emptyReply] = await received;
        for await (const chunk of emptyReply) chunks.push(chunk);
      } finally {
        empty.destroy();
        await closed;
      }
      assert.equal(requestFailed, false, "The empty JSON response must complete without a socket error.");
      assert.equal(framed, false, "The empty JSON request must not carry body framing.");
      const emptyRaw = Buffer.concat(chunks).toString("utf8");
      assert.ok(!emptyRaw.includes(apiKey), "The error must omit the fixture credential.");
      const correlation = emptyReply.headers["x-request-id"];
      assert.ok(schemas.RequestId.safeParse(correlation).success);
      assert.equal(emptyReply.headers["cache-control"], "no-store");
      assert.equal(emptyReply.statusCode, 400, "JSON type without a body must be rejected.");
      let emptyError;
      try {
        emptyError = JSON.parse(emptyRaw);
      } catch {
        assert.fail("The empty JSON refusal must send a valid error envelope.");
      }
      assert.ok(isDeepStrictEqual(emptyError, {
        error: { code: "validation_error", message: "Check the request fields.", request_id: correlation },
      }), "The empty JSON refusal must expose only its safe error and correlation.");
      assert.equal(startedProbes, 0, "Invalid read and empty JSON must not touch PostgreSQL.");
      console.log("Ingress guards verified: missing query value and empty JSON returned safe 400 responses before PostgreSQL.");

      const get = await fetch(readyUrl, { signal: AbortSignal.timeout(3_000) });
      assert.equal(get.status, 200);
      assert.deepEqual(await get.json(), { status: "ok" });
      assert.equal(get.headers.get("cache-control"), "no-store");
      assert.ok(schemas.RequestId.safeParse(get.headers.get("x-request-id")).success);
      assert.ok(startedProbes > 0, "GET readiness must start real PostgreSQL probes");
      assert.equal(completedProbes, startedProbes, "GET readiness must complete every started PostgreSQL probe");
      console.log(`Readiness method verified: HEAD returned 404 without PostgreSQL probes, and GET returned 200 after ${completedProbes} real probes.`);
    } finally {
      if (monitoring.listening) {
        const closed = closeServer(monitoring);
        monitoring.closeAllConnections();
        await closed;
      }
    }
  }

  const receiptScope = "fixture-migration-receipt";
  const linkedId = randomUUID();
  const receiptObserver = await database.connect();
  try {
    await receiptObserver.query("BEGIN");
    await receiptObserver.query(`
      INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
      VALUES ($1, $2, $3, 'synthetic migration fixture', '{}', now(), now())
    `, [workspace, receiptScope, linkedId]);
    await receiptObserver.query(`
      INSERT INTO lucid_memory.add_receipts (workspace_id, user_id, idempotency_key, fingerprint, memory_id, created_at)
      VALUES ($1, $2, 'synthetic-boundary-key', 'synthetic-fingerprint', $3, now())
    `, [workspace, "fixture-migration-other-owner", linkedId]);
    await assert.rejects(receiptObserver.query("SET CONSTRAINTS ALL IMMEDIATE"),
      (failure) => failure.code === "23503" && failure.constraint === "add_receipts_workspace_id_user_id_memory_id_fkey",
      "Migration 001 rejects a deferred receipt linked outside its owner scope");
  } finally {
    const rollbackFailure = await receiptObserver.query("ROLLBACK").then(() => undefined, (failure) => failure);
    receiptObserver.release(rollbackFailure);
    if (rollbackFailure) throw rollbackFailure;
  }
  console.log("Migration boundary verified: the deferred receipt stayed in its owner scope.");

  await database.query("CREATE DATABASE fixture_e01_legacy");
  const legacyUrl = new URL(connectionString);
  legacyUrl.pathname = "/fixture_e01_legacy";
  const legacyEnv = { ...adminEnv, MEMORY_DATABASE_URL: legacyUrl.toString() };
  const legacy = new pg.Pool({
    connectionString: legacyUrl.toString(), connectionTimeoutMillis: 800, statement_timeout: 4_000,
  });
  const legacyHost = createServer(createMemoryApp({
    pool: legacy, principals: [{ key: apiKey, workspace }], cursorSecret,
    log: (event) => logs.push(JSON.stringify(event)),
  }));
  try {
    const revisionOne = await readFile("packages/server/migrations/001_memory.sql", "utf8");
    const expectedChecksum = "219ba2688eb439b48750b264be3555b40c606e2d02760423c4b64e4593ec9bf2";
    assert.equal(createHash("sha256").update(revisionOne).digest("hex"), expectedChecksum);
    const legacyBase = `http://127.0.0.1:${await listen(legacyHost)}`;
    const owner = "fixture-e01-legacy";
    const time = "2026-01-02T03:04:05.000Z";
    const fixtures = [
      { text: "legacy active source base", deleted: false, fingerprint: "f986c7048aa7135861af3f2956e5aea8ba21d9cdfc4d834087b2e018d8f571c1" },
      { text: "legacy deleted source base", deleted: true, fingerprint: "7a14d2713958e44fa0d25cde526a5c8df8855117204cfd39390aa2d360f4159d" },
    ].map((item) => ({ ...item, id: randomUUID(), key: randomUUID() }));
    await legacy.query("CREATE SCHEMA lucid_memory");
    await legacy.query(`CREATE TABLE lucid_memory.schema_migrations (
      version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    await legacy.query(revisionOne);
    await legacy.query("INSERT INTO lucid_memory.schema_migrations VALUES (1, $1, $2)", [expectedChecksum, time]);
    for (const fixture of fixtures) {
      await legacy.query(`
        INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at, deleted_at)
        VALUES ($1, $2, $3, $4, $5, $6, $6, $7)
      `, [workspace, owner, fixture.id, fixture.deleted ? null : fixture.text, fixture.deleted ? null : {}, time,
        fixture.deleted ? time : null]);
      await legacy.query("INSERT INTO lucid_memory.add_receipts VALUES ($1, $2, $3, $4, $5, $6)",
        [workspace, owner, fixture.key, fixture.fingerprint, fixture.id, time]);
    }
    const receiptSnapshot = (await legacy.query("SELECT * FROM lucid_memory.add_receipts ORDER BY memory_id")).rows;
    await runCommand("status", 1, '"status":"unmigrated"', legacyEnv);
    error(await request(legacyBase, "/ready"), 503, "unavailable");
    const memorySnapshot = (await legacy.query("SELECT * FROM lucid_memory.memories ORDER BY id")).rows;
    const wrongChecksum = "f".repeat(64);
    assert.notEqual(wrongChecksum, expectedChecksum);
    try {
      await legacy.query("UPDATE lucid_memory.schema_migrations SET checksum = $1 WHERE version = 1", [wrongChecksum]);
      await runCommand("status", 1, '"status":"incompatible"', legacyEnv);
      await runCommand("migrate", 1, "Migration failed. Check the database connection, role and migration ledger.", legacyEnv);
      const { rows: refusedLedger } = await legacy.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version");
      const expectedLedger = [{ version: 1, checksum: wrongChecksum, applied_at: new Date(time) }];
      assert.ok(isDeepStrictEqual(refusedLedger, expectedLedger),
        "Rejected migration preserves the exact revision-1 ledger");
      const { rows: [schema] } = await legacy.query(
        "SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'lucid_memory' " +
        "AND table_name = 'memories' AND column_name = 'source_ref') AS has_source_ref",
      );
      assert.equal(schema.has_source_ref, false, "Rejected migration leaves the revision-2 column absent");
      assert.ok(isDeepStrictEqual((await legacy.query("SELECT * FROM lucid_memory.memories ORDER BY id")).rows, memorySnapshot),
        "Rejected migration preserves revision-1 memory rows");
      assert.ok(isDeepStrictEqual((await legacy.query("SELECT * FROM lucid_memory.add_receipts ORDER BY memory_id")).rows, receiptSnapshot),
        "Rejected migration preserves revision-1 receipts");
      console.log("Migration ledger verified: checksum mismatch preserved revision 1 and left pending revisions unapplied.");
    } finally {
      await legacy.query("UPDATE lucid_memory.schema_migrations SET checksum = $1 WHERE version = 1", [expectedChecksum]);
    }
    await runCommand("migrate", 0, '"status":"ready"', legacyEnv);
    await runCommand("migrate", 0, '"status":"ready"', legacyEnv);
    status(await request(legacyBase, "/ready"), 200, "Status");
    const ledger = (await legacy.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version")).rows;
    assert.deepEqual(ledger.map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27]);
    assert.deepEqual(ledger[0], { version: 1, checksum: expectedChecksum, applied_at: new Date(time) });
    const { rows: [checks] } = await legacy.query(`
      SELECT count(*) = 2 AND bool_and(NOT convalidated) AS no_legacy_scan
      FROM pg_constraint WHERE conrelid = 'lucid_memory.memories'::regclass
        AND conname IN ('memory_source_reference_format', 'deleted_memory_has_no_source_reference')
    `);
    assert.equal(checks.no_legacy_scan, true);
    for (const fixture of fixtures) {
      const replay = status(await add(legacyBase, apiKey, owner, fixture.key, fixture.text), 201, "Receipt");
      assert.deepEqual(replay, { id: fixture.id, created_at: time });
      error(await add(legacyBase, apiKey, owner, fixture.key, fixture.text, {}, "new.ref"), 409, "idempotency_conflict");
      const lookup = await byId(legacyBase, apiKey, owner, fixture.id);
      if (fixture.deleted) error(lookup, 404, "not_found");
      else assert.equal(Object.hasOwn(status(lookup, 200, "Memory"), "source_ref"), false);
    }
    assert.deepEqual((await legacy.query("SELECT * FROM lucid_memory.add_receipts ORDER BY memory_id")).rows, receiptSnapshot);
    await legacy.query("DELETE FROM lucid_memory.schema_migrations WHERE version = 1");
    await runCommand("status", 1, '"status":"incompatible"', legacyEnv);
    await runCommand("migrate", 1, "Migration failed", legacyEnv);
    assert.deepEqual((await legacy.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version")).rows, ledger.slice(1));
    reportSource("real revision-1 upgrade preserved live and deleted receipts and refused a gapped ledger");
  } finally {
    if (legacyHost.listening) await closeServer(legacyHost);
    await legacy.end();
  }


  for (const baselineVersion of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]) {
    const dbName = `fixture_previous_${baselineVersion}`;
    await database.query(`CREATE DATABASE ${dbName}`);
    const previousUrl = new URL(connectionString);
    previousUrl.pathname = "/" + dbName;
    const previousEnv = { ...adminEnv, MEMORY_DATABASE_URL: previousUrl.toString() };
    const previous = new pg.Pool({ connectionString: previousUrl.toString() });
    const embeddingIdentity = "9".repeat(64);
    const previousHost = createServer(createMemoryApp({
      pool: previous, principals: [{ key: apiKey, workspace }, { key: workspaceBKey, workspace: "fixture-workspace-b" }],
      cursorSecret,
      log: (event) => logs.push(JSON.stringify(event)),
      embedding: { identity: embeddingIdentity, dimensions: 2, async embed() { return [1, 0]; } },
    }));
    try {
      const path = "packages/server/migrations/";
      const revisions = [
        ["001_memory.sql", "219ba2688eb439b48750b264be3555b40c606e2d02760423c4b64e4593ec9bf2"],
        ["002_source_reference.sql", "791c452b4fe1fcf7cb1063283cb7622dcbf769656cab041e1708a5fdd046559d"],
        ["003_edit_revision.sql", "41e4a754ebc0f523dc066a5c8a7eb2e21878a1c398f677117923067fcea6de04"],
        ["004_previous_version.sql", "bdc045db353468e64caadc62452f628be14d18a9da175deee1e30d8299ad17d7"],
        ["005_revision_history.sql", "d870ae3b5af78820088b470392783cac966a3b50e4297d35b5d5f373cd4c14d1"],
        ["006_history_change_reason.sql", "210572de1d452f49003fd1b906a0c2ef5da06e0d8bf9c190886a393cd33fce9c"],
        ["007_revision_evidence.sql", "5be65bc738953c1b69f4f52e182a9d22ce6d2d3bb1a46fbf9b698c92daf04f34"],
        ["008_consolidation_decisions.sql", "e21b1ddb684f309a90db701655986b4da02bf23a97f3944afefe55f3a2acd985"],
        ["009_semantic_index.sql", "cca1d5c5cf8ea87dc59130a4a5c78f15100cd3aa0ab948d826e77d3da8b7f8f7"],
        ["010_retention_batches.sql", "a6258166efd987386d586c374564ab65703eb20704be346a6aa43afa54d00c74"],
        ["011_evidence_withdrawals.sql", "fe0c8d588e20bce5666ac4d5516865278ec9e55b52583e735e753ba2d5bb36df"],
        ["012_withdrawal_attribution.sql", "e2dee91983324d955a919681675a2bad0487ddb82e8389618a2463e03105f566"],
        ["013_withdrawal_audit.sql", "e6a1c3e437452f08b724a1ab378e0e924270ae1192e5050948db163358cbc07a"],
        ["014_create_audit.sql", "8559dd70e0cb35ccf77e04b18c822d5781c51712baadc0c530441beda01797bd"],
        ["015_guarded_patch_audit.sql", "f84b8de4149b1a8de729cb1a138f4959f6a76db1fb03b22f2bae2064db80df91"],
        ["016_delete_audit.sql", "1f300c28f5b8898bc02d70c05b7d2402dae35844705fb0bd2f77524fc606cc58"],
        ["017_index_audit.sql", "cdb551c4a264620338cc49b0bd61f932efe5b1eff3b3fe3223bdb0d5a0a5b55a"],
        ["018_consolidation_audit.sql", "d7cc75a7a6d08d7407ae3cdecfdc9365acda1999145e4f40aabf6c2eb260138a"],
        ["019_retention_audit.sql", "68235259afbf2d4afc61b2bad4c401fa8746ac835b16ca2867c35208d64982de"],
      ].slice(0, baselineVersion);
      const previousBase = `http://127.0.0.1:${await listen(previousHost)}`;
      const owner = "fixture-e02-legacy";
      const time = "2026-02-03T04:05:06.000Z";
      const fixtures = [
        { text: "legacy live reference", source: "Old.Live-Source", deleted: false, fingerprint: "f1f8c8048d112eb4757159670a00651355f297295e4ba7d10edc4f4148b1a515" },
        { text: "legacy deleted reference", source: "Old.Deleted-Source", deleted: true, fingerprint: "8fdcd8ec3bd02985fc8b702de140e4f785be40a30a857f7a23b8418b310d789f" },
      ].map((item) => ({ ...item, id: randomUUID(), key: randomUUID() }));
      await previous.query("CREATE SCHEMA lucid_memory");
      await previous.query(`CREATE TABLE lucid_memory.schema_migrations (
        version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      for (const [index, [file, checksum]] of revisions.entries()) {
        const sql = await readFile(path + file, "utf8");
        assert.equal(createHash("sha256").update(sql).digest("hex"), checksum);
        await previous.query(sql);
        await previous.query("INSERT INTO lucid_memory.schema_migrations VALUES ($1, $2, $3)", [index + 1, checksum, time]);
      }
      for (const item of fixtures) {
        await previous.query(`
          INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, source_ref, created_at, updated_at, deleted_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
        `, [workspace, owner, item.id, item.deleted ? null : item.text, item.deleted ? null : {},
          item.deleted ? null : item.source, time, item.deleted ? time : null]);
        await previous.query("INSERT INTO lucid_memory.add_receipts VALUES ($1, $2, $3, $4, $5, $6)",
          [workspace, owner, item.key, item.fingerprint, item.id, time]);
      }
      const existingToken = randomUUID();
      if (baselineVersion === 3) {
        await previous.query("UPDATE lucid_memory.memories SET edit_revision = $2 WHERE id = $1", [fixtures[0].id, existingToken]);
      }
      const olderSnapshot = { revision: randomUUID(), text: "schema four retained text", metadata: { fixture: "legacy" }, updated_at: time };
      const retainedOnlyEvidence = "Legacy.Retained-Only";
      const oldestSnapshot = {
        ...olderSnapshot, revision: randomUUID(), text: "schema five older retained text",
        ...(baselineVersion === 11 ? {
          change_reason: "Archived schema-11 correction",
          evidence_refs: [retainedOnlyEvidence],
          consolidated_from: { id: fixtures[1].id, revision: fixtures[1].id },
        } : {}),
      };
      if (baselineVersion >= 4) {
        await previous.query(`
          UPDATE lucid_memory.memories SET edit_revision = $2, previous_revision = $3, previous_text = $4,
            previous_metadata = $5, previous_updated_at = $6 WHERE id = $1
        `, [fixtures[0].id, existingToken, olderSnapshot.revision, olderSnapshot.text, olderSnapshot.metadata, time]);
      }
      if (baselineVersion >= 5) {
        await previous.query("UPDATE lucid_memory.memories SET older_versions = $2::jsonb WHERE id = $1",
          [fixtures[0].id, JSON.stringify([oldestSnapshot])]);
      }
      if (baselineVersion >= 6) {
        await previous.query("UPDATE lucid_memory.memories SET previous_change_reason = $2 WHERE id = $1",
          [fixtures[0].id, "Pre-upgrade correction"]);
      }
      const previousEvidence = ["Legacy.Reviewed"];
      const currentEvidence = ["Legacy.Current"];
      if (baselineVersion >= 7) {
        await previous.query("UPDATE lucid_memory.memories SET evidence_refs=$2, previous_evidence_refs=$3 WHERE id=$1",
          [fixtures[0].id, currentEvidence, previousEvidence]);
      }
      if (baselineVersion === 4) {
        await assert.rejects(previous.query("UPDATE lucid_memory.memories SET previous_text = NULL WHERE id = $1", [fixtures[0].id]),
          { code: "23514", constraint: "memory_previous_version_complete" });
      }
      if (baselineVersion === 5) {
        await assert.rejects(previous.query("UPDATE lucid_memory.memories SET older_versions = $2::jsonb WHERE id = $1",
          [fixtures[0].id, JSON.stringify(Array.from({ length: 5 }, () => oldestSnapshot))]),
        { code: "23514", constraint: "memory_older_versions_bounded" });
      }
      if (baselineVersion === 6) {
        await assert.rejects(previous.query("UPDATE lucid_memory.memories SET previous_change_reason = $2 WHERE id = $1",
          [fixtures[0].id, "é".repeat(257)]), { code: "23514", constraint: "memory_previous_reason_bounded" });
      }
      if (baselineVersion === 7) {
        await assert.rejects(previous.query("UPDATE lucid_memory.memories SET previous_evidence_refs = $2 WHERE id = $1",
          [fixtures[0].id, Array.from({ length: 9 }, (_, index) => "Fixture.OverCap-" + index)]),
        { code: "23514", constraint: "memory_previous_evidence_refs_bounded" });
      }
      if (baselineVersion === 8) {
        await assert.rejects(previous.query("UPDATE lucid_memory.memories SET previous_consolidated_id = $2 WHERE id = $1",
          [fixtures[0].id, fixtures[1].id]), { code: "23514", constraint: "memory_previous_consolidation_complete" });
      }
      if (baselineVersion >= 9) {
        await previous.query(`
          UPDATE lucid_memory.memories SET embedding_revision=edit_revision, embedding_identity=$2, embedding=ARRAY[1, 0]
          WHERE id=$1
        `, [fixtures[0].id, embeddingIdentity]);
      }
      const digest = (value) => createHash("sha256").update(value).digest("hex");
      const deletedId = fixtures[1].id;
      const retainedBatch = { workspace_id: workspace, user_id: owner, batch: digest(JSON.stringify([[deletedId, deletedId]])) };
      if (baselineVersion >= 10) {
        await previous.query("INSERT INTO lucid_memory.retention_batches VALUES ($1, $2, $3)",
          [retainedBatch.workspace_id, retainedBatch.user_id, retainedBatch.batch]);
      }
      const evidenceRef = "Legacy.Withdrawn";
      const reviewed = [[fixtures[1].id, fixtures[1].id]];
      const reviewToken = createHmac("sha256", cursorSecret)
        .update(JSON.stringify(["evidence-withdrawal-review-v1", workspace, owner, evidenceRef, reviewed])).digest("hex");
      const withdrawn = {
        workspace_id: workspace, user_id: owner, evidence_hash: digest(evidenceRef),
        review_hash: digest(JSON.stringify([reviewToken, reviewed])), deleted_ids: [fixtures[1].id], kept_ids: [],
      };
      const principalId = baselineVersion >= 12 ? "fixture-legacy-withdrawal-principal" : null;
      const actor = baselineVersion >= 12 ? "operator:legacy-review" : null;
      const historicalEvents = [];
      let historicalAnchor;
      const historicalDecisions = [];
      if (baselineVersion >= 11) {
        await previous.query(`
          INSERT INTO lucid_memory.evidence_withdrawals
            (workspace_id, user_id, evidence_hash, review_hash, deleted_ids, kept_ids)
          VALUES ($1, $2, $3, $4, $5, $6)
        `, Object.values(withdrawn));
        if (baselineVersion >= 12) {
          await previous.query("UPDATE lucid_memory.evidence_withdrawals SET principal_id = $1, actor = $2", [principalId, actor]);
        }
        if (baselineVersion >= 13) {
          const effects = [[fixtures[1].id, fixtures[1].id, null, 0, 0]];
          const previousHash = "0".repeat(64);
          const eventHash = digest(JSON.stringify([
            "lucid-memory-audit", 1, "evidence.withdrawn", workspace, owner, "1", previousHash,
            time, principalId, withdrawn.review_hash, effects,
          ]));
          const { rows: [event] } = await previous.query(`
            INSERT INTO lucid_memory.withdrawal_audit_events
              (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
                approval_digest, effects, previous_hash, event_hash)
            VALUES ($1, $2, 1, 1, 'evidence.withdrawn', $3, $4, $5, $6, $7, $8) RETURNING *
          `, [workspace, owner, time, principalId, withdrawn.review_hash, JSON.stringify(effects), previousHash, eventHash]);
          historicalEvents.push(event);
          await previous.query("UPDATE lucid_memory.evidence_withdrawals SET audit_sequence = 1");
        }
        if (baselineVersion >= 14) {
          const effects = [[fixtures[0].id, fixtures[0].id]];
          const previousHash = historicalEvents[0].event_hash;
          const eventHash = digest(JSON.stringify([
            "lucid-memory-audit", 2, "memory.created", workspace, owner, "2", previousHash,
            time, principalId, null, effects,
          ]));
          const { rows: [event] } = await previous.query(`
            INSERT INTO lucid_memory.withdrawal_audit_events
              (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
                effects, previous_hash, event_hash)
            VALUES ($1, $2, 2, 2, 'memory.created', $3, $4, $5, $6, $7) RETURNING *
          `, [workspace, owner, time, principalId, JSON.stringify(effects), previousHash, eventHash]);
          historicalEvents.push(event);
        }
        if (baselineVersion >= 15) {
          const effects = [[fixtures[0].id, fixtures[0].id, existingToken]];
          const previousHash = historicalEvents.at(-1).event_hash;
          const eventHash = digest(JSON.stringify([
            "lucid-memory-audit", 2, "memory.patched", workspace, owner, "3", previousHash,
            time, principalId, null, effects,
          ]));
          const { rows: [event] } = await previous.query(`
            INSERT INTO lucid_memory.withdrawal_audit_events
              (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
                effects, previous_hash, event_hash)
            VALUES ($1, $2, 3, 2, 'memory.patched', $3, $4, $5, $6, $7) RETURNING *
          `, [workspace, owner, time, principalId, JSON.stringify(effects), previousHash, eventHash]);
          historicalEvents.push(event);
        }
        if (baselineVersion >= 16) {
          const id = randomUUID();
          const effects = [[id, id]];
          const previousHash = historicalEvents.at(-1).event_hash;
          const eventHash = digest(JSON.stringify([
            "lucid-memory-audit", 2, "memory.deleted", workspace, owner, "4", previousHash, time, principalId, null, effects,
          ]));
          await previous.query(`
            INSERT INTO lucid_memory.memories (workspace_id, user_id, id, created_at, updated_at, deleted_at)
            VALUES ($1, $2, $3, $4, $4, $4)
          `, [workspace, owner, id, time]);
          const { rows: [event] } = await previous.query(`
            INSERT INTO lucid_memory.withdrawal_audit_events
              (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
                effects, previous_hash, event_hash)
            VALUES ($1, $2, 4, 2, 'memory.deleted', $3, $4, $5, $6, $7) RETURNING *
          `, [workspace, owner, time, principalId, JSON.stringify(effects), previousHash, eventHash]);
          historicalEvents.push(event);
        }
        if (baselineVersion >= 17) {
          const [keep, remove] = fixtures;
          const effects = [[keep.id, existingToken]];
          const previousHash = historicalEvents.at(-1).event_hash;
          const eventHash = digest(JSON.stringify([
            "lucid-memory-audit", 2, "memory.indexed", workspace, owner, "5", previousHash, time, principalId, null, effects,
          ]));
          const { rows: [event] } = await previous.query(`
            INSERT INTO lucid_memory.withdrawal_audit_events
              (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
                effects, previous_hash, event_hash)
            VALUES ($1, $2, 5, 2, 'memory.indexed', $3, $4, $5, $6, $7) RETURNING *
          `, [workspace, owner, time, principalId, JSON.stringify(effects), previousHash, eventHash]);
          historicalEvents.push(event);
          historicalDecisions.push(["reject", keep.id, keep.id], ["approve", olderSnapshot.revision, existingToken]);
          for (const [decision, reviewed, resulting] of historicalDecisions) {
            await previous.query(`
              INSERT INTO lucid_memory.consolidation_decisions
                (workspace_id, user_id, keep_id, remove_id, reviewed_keep_revision, reviewed_remove_revision, decision, keep_revision)
              VALUES ($1, $2, $3, $4, $5, $4, $6, $7)
            `, [workspace, owner, keep.id, remove.id, reviewed, decision, resulting]);
          }
        }
        if (baselineVersion === 18) {
          const [keep, remove] = fixtures;
          const effects = [[keep.id, keep.id, keep.id], [remove.id, remove.id, remove.id]];
          const previousHash = historicalEvents.at(-1).event_hash;
          const eventHash = digest(JSON.stringify([
            "lucid-memory-audit", 2, "consolidation.rejected", workspace, owner, "6", previousHash, time, principalId, null, effects,
          ]));
          const { rows: [event] } = await previous.query(`
            INSERT INTO lucid_memory.withdrawal_audit_events
              (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
                effects, previous_hash, event_hash)
            VALUES ($1, $2, 6, 2, 'consolidation.rejected', $3, $4, $5, $6, $7) RETURNING *
          `, [workspace, owner, time, principalId, JSON.stringify(effects), previousHash, eventHash]);
          historicalEvents.push(event);
        }
      }
      if (historicalEvents.length) {
        const { sequence, event_hash } = historicalEvents.at(-1);
        historicalAnchor = { workspace_id: workspace, user_id: owner, sequence, event_hash };
      }
      if (baselineVersion >= 20) {
        const normalized = await readFile(path + "020_normalized_revisions.sql", "utf8");
        const checksum = "eae9e2f478e22c0864d0c2c89ceb78f904c3d9ad3cd5b0c26231518d75d2198b";
        assert.equal(createHash("sha256").update(normalized).digest("hex"), checksum);
        await previous.query(normalized);
        await previous.query("INSERT INTO lucid_memory.schema_migrations VALUES (20, $1, $2)", [checksum, time]);
      }
      if (baselineVersion === 21) {
        const intervals = await readFile(path + "021_point_in_time.sql", "utf8");
        const checksum = "2b7c1c7dfb50d77d2c60a31ba476b5d0714b78127f5663c605f3eeb4ff6d8634";
        assert.equal(createHash("sha256").update(intervals).digest("hex"), checksum);
        await previous.query(intervals);
        await previous.query("INSERT INTO lucid_memory.schema_migrations VALUES (21, $1, $2)", [checksum, time]);
      }
      const before = (await previous.query("SELECT * FROM lucid_memory.add_receipts ORDER BY memory_id")).rows;
      const ledgerBefore = (await previous.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version")).rows;
      await runCommand("status", 1, '"status":"unmigrated"', previousEnv);
      error(await request(previousBase, "/ready"), 503, "unavailable");
      if (baselineVersion === 19) {
        const [{ id }] = fixtures;
        const marker = "synthetic-private-malformed-timestamp";
        for (const malformed of [{ text: false }, { updated_at: marker }]) {
          const source = [{ ...oldestSnapshot, ...malformed }];
          await previous.query("UPDATE lucid_memory.memories SET older_versions = $2::jsonb WHERE id = $1", [id, JSON.stringify(source)]);
          await assert.rejects(migrate(previous), (failure) =>
            failure.message === "Retained revision data must be repaired before migration." &&
            failure.detail === undefined && !JSON.stringify(failure).includes(marker));
          const { rows: [witness] } = await previous.query(`
            SELECT older_versions, to_regclass('lucid_memory.memory_revisions') IS NULL AS absent
            FROM lucid_memory.memories WHERE id = $1
          `, [id]);
          assert.deepEqual(witness, { older_versions: source, absent: true });
          assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version")).rows, ledgerBefore);
        }
        await previous.query("UPDATE lucid_memory.memories SET older_versions = $2::jsonb WHERE id = $1", [id, JSON.stringify([oldestSnapshot])]);
      }
      if (baselineVersion === 19) {
        await previous.query(`
          CREATE FUNCTION lucid_memory.delay_fixture_cutover() RETURNS event_trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF current_query() LIKE '%CREATE TABLE lucid_memory.memory_revisions%' THEN
              PERFORM pg_sleep(3.6);
            END IF;
          END $$;
          CREATE EVENT TRIGGER delay_fixture_cutover ON ddl_command_start WHEN TAG IN ('CREATE TABLE')
          EXECUTE FUNCTION lucid_memory.delay_fixture_cutover();
        `);
        try {
          const bounded = new URL(previousUrl);
          bounded.searchParams.set("options", "-c statement_timeout=400ms");
          await runCommand("migrate", 1, "Migration failed", { ...previousEnv, MEMORY_DATABASE_URL: bounded.href });
          assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version")).rows, ledgerBefore);
          await runCommand("migrate", 0, '"status":"ready"', previousEnv);
        } finally {
          await previous.query("DROP EVENT TRIGGER delay_fixture_cutover; DROP FUNCTION lucid_memory.delay_fixture_cutover()");
        }
        console.log("Revision 20 migration verified: malformed data and the configured SQL timeout rolled back, then a slow cutover succeeded.");
      }
      await runCommand("migrate", 0, '"status":"ready"', previousEnv);
      await runCommand("migrate", 0, '"status":"ready"', previousEnv);
      status(await request(previousBase, "/ready"), 200, "Status");
      const ledgerAfter = (await previous.query("SELECT * FROM lucid_memory.schema_migrations ORDER BY version")).rows;
      assert.deepEqual(ledgerAfter.map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27]);
      assert.deepEqual(ledgerAfter.slice(0, baselineVersion), ledgerBefore);
      if (baselineVersion === 21) {
        const { rows: [history] } = await previous.query(`
          SELECT count(*)::integer AS snapshots, count(history_expires_at)::integer AS with_deadline
          FROM lucid_memory.memory_revisions WHERE workspace_id = $1 AND user_id = $2
        `, [workspace, owner]);
        assert.deepEqual(history, { snapshots: 2, with_deadline: 0 });
      }
      if (baselineVersion >= 9) {
        assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.retention_batches")).rows,
          baselineVersion >= 10 ? [retainedBatch] : []);
        if (baselineVersion >= 11) {
          const previousClient = createMemoryClient({ baseUrl: previousBase, apiKey });
          const replay = await previousClient.applyEvidenceWithdrawal({
            userId: owner, evidenceRef, reviewToken, actor: "service:fixture-replay",
            items: reviewed.map(([id, revision]) => ({ id, revision })),
          });
          assert.deepEqual(replay, { deletedIds: withdrawn.deleted_ids, keptIds: [] });
          if (baselineVersion === 11) {
            await assert.rejects(previous.query("UPDATE lucid_memory.evidence_withdrawals SET actor = $1", ["service:fixture"]), {
              code: "23514", constraint: "evidence_withdrawal_attribution_format",
            });
          }
          assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.evidence_withdrawals")).rows, [
            { ...withdrawn, principal_id: principalId, actor, audit_sequence: historicalEvents[0]?.sequence ?? null },
          ]);
          assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.withdrawal_audit_events ORDER BY sequence")).rows,
            historicalEvents);
          console.log(`Withdrawal audit migration verified: a schema-${baselineVersion} receipt replayed without an audit backfill.`);
        } else {
          assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.evidence_withdrawals")).rows, []);
        }
        const { rows } = await previous.query(`
          SELECT embedding_revision, embedding_identity, embedding FROM lucid_memory.memories WHERE id=$1
        `, [fixtures[0].id]);
        assert.deepEqual(rows, [{ embedding_revision: existingToken, embedding_identity: embeddingIdentity, embedding: [1, 0] }]);
      }
      if (baselineVersion === 16) {
        const [{ id }] = fixtures;
        const existing = createMemoryClient({ baseUrl: previousBase, apiKey });
        assert.deepEqual(await existing.indexMemory({ userId: owner, id, ifRevision: existingToken }), {
          id, revision: existingToken,
        });
        assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.withdrawal_audit_events ORDER BY sequence")).rows,
          historicalEvents);
        console.log("Semantic audit upgrade verified: schema-16 projections and historical delete events carry forward without a backfill.");
      }
      if (baselineVersion === 17) {
        const [keep, remove] = fixtures;
        const client = createMemoryClient({ baseUrl: previousBase, apiKey });
        for (const [decision, keepRevision, resulting] of historicalDecisions) {
          assert.deepEqual(await client.decideConsolidation({
            userId: owner, keepId: keep.id, removeId: remove.id, keepRevision, removeRevision: remove.id, decision,
          }), { decision, keepId: keep.id, removeId: remove.id, keepRevision: resulting });
        }
        assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.withdrawal_audit_events ORDER BY sequence")).rows,
          historicalEvents);
        console.log("Consolidation audit upgrade verified: schema-17 approval and rejection receipts replay without a backfill.");
      }
      if (baselineVersion === 18) {
        const client = createMemoryClient({ baseUrl: previousBase, apiKey });
        assert.deepEqual(await client.applyRetention({
          userId: owner, createdThrough: "0001-01-01T00:00:00.000Z", items: [{ id: deletedId, revision: deletedId }],
        }), { deletedIds: [deletedId] });
        assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.retention_batches")).rows, [retainedBatch]);
        assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.withdrawal_audit_events ORDER BY sequence")).rows,
          historicalEvents);
        console.log("Retention audit upgrade verified: a schema-18 retention receipt and historical consolidation event survived without an audit backfill.");
      }
      const { rows: [unwritten] } = await previous.query(`
        SELECT count(*) = 2 AND bool_and(edit_revision IS NULL) AS no_backfill FROM lucid_memory.memories
      `);
      if (baselineVersion === 2) assert.equal(unwritten.no_backfill, true);
      if (baselineVersion === 8) {
        const { rows: [embedding] } = await previous.query(`
          SELECT count(*)::integer AS rows, bool_and(embedding IS NULL AND embedding_revision IS NULL AND
            embedding_identity IS NULL) AS unindexed FROM lucid_memory.memories
        `);
        const { rows: [constraint] } = await previous.query(`
          SELECT convalidated FROM pg_constraint WHERE conrelid = 'lucid_memory.memories'::regclass
            AND conname = 'memory_embedding_is_current'
        `);
        assert.deepEqual(embedding, { rows: 2, unindexed: true });
        assert.equal(constraint.convalidated, false);
        console.log("Semantic index verified: schema-8 upgrade left existing live and deleted records unindexed.");
      }
      const { rows: [constraint] } = await previous.query(`
        SELECT convalidated FROM pg_constraint WHERE conrelid = 'lucid_memory.memories'::regclass
          AND conname = 'deleted_memory_has_no_edit_revision'
      `);
      assert.equal(constraint.convalidated, false);
      let migratedEdit;
      for (const item of fixtures) {
        const replay = status(await add(previousBase, apiKey, owner, item.key, item.text, undefined, item.source), 201, "Receipt");
        assert.deepEqual(replay, { id: item.id, created_at: time });
        const lookup = await byId(previousBase, apiKey, owner, item.id);
        if (item.deleted) {
          error(lookup, 404, "not_found");
          status(await byId(previousBase, apiKey, owner, item.id, "DELETE"), 204);
        } else {
          const record = status(lookup, 200, "Memory");
          assert.equal(record.source_ref, item.source);
          assert.deepEqual(record.evidence_refs, baselineVersion >= 7 ? currentEvidence : undefined);
          assert.equal(record.revision, baselineVersion >= 3 ? existingToken : item.id);
          const prior = baselineVersion >= 7 ? { ...olderSnapshot, evidence_refs: previousEvidence }
            : baselineVersion >= 4 ? olderSnapshot : null;
          const migratedItems = prior ? [prior] : [];
          if (baselineVersion >= 6) migratedItems[0] = { ...prior, change_reason: "Pre-upgrade correction" };
          if (baselineVersion >= 5) migratedItems.push(oldestSnapshot);
          assert.deepEqual(status(await historyOf(previousBase, apiKey, owner, item.id), 200, "PreviousResult"),
            { current_revision: record.revision, previous: prior });
          assert.deepEqual(status(await revisionsOf(previousBase, apiKey, owner, item.id), 200, "RevisionHistoryResult"),
            { current_revision: record.revision, items: migratedItems });
          if (prior) {
            const evidence = baselineVersion >= 6 ? { evidence_refs: ["Legacy.New-Evidence"] } : {};
            const changeReason = "Checked the legacy fixture.";
            const updated = status(await byId(previousBase, apiKey, owner, item.id, "PATCH",
              { text: "revision six correction", if_revision: record.revision, retain_history: true, change_reason: changeReason, ...evidence }),
            200, "Memory");
            migratedEdit = updated;
            const history = status(await revisionsOf(previousBase, apiKey, owner, item.id), 200, "RevisionHistoryResult");
            assert.equal(history.current_revision, updated.revision);
            assert.deepEqual(updated.evidence_refs, evidence.evidence_refs);
            assert.deepEqual(history.items, [{
              revision: record.revision, text: record.text, metadata: record.metadata, updated_at: time, change_reason: changeReason,
              ...(baselineVersion >= 7 ? { evidence_refs: currentEvidence } : {}),
            }, ...migratedItems]);
          }
        }
      }
      assert.deepEqual((await previous.query("SELECT * FROM lucid_memory.add_receipts ORDER BY memory_id")).rows, before);
      if (baselineVersion === 11) {
        const [live] = fixtures;
        const args = { userId: owner, evidenceRef: retainedOnlyEvidence };
        const client = createMemoryClient({ baseUrl: previousBase, apiKey });
        const otherWorkspace = createMemoryClient({ baseUrl: previousBase, apiKey: workspaceBKey });
        const noMatches = { items: [], nextCursor: null };
        assert.deepEqual(await client.lookupEvidence(args), {
          items: [{ id: live.id, currentRevision: migratedEdit.revision, live: false, retained: true }], nextCursor: null,
        });
        assert.deepEqual(await client.lookupEvidence({ ...args, userId: `${owner}-other` }), noMatches);
        assert.deepEqual(await otherWorkspace.lookupEvidence(args), noMatches);
        const cleared = status(await byId(previousBase, apiKey, owner, live.id, "PATCH",
          { if_revision: migratedEdit.revision, text: "Synthetic edit without history retention" }), 200, "Memory");
        assert.deepEqual(status(await historyOf(previousBase, apiKey, owner, live.id), 200, "PreviousResult"),
          { current_revision: cleared.revision, previous: null });
        assert.deepEqual(status(await revisionsOf(previousBase, apiKey, owner, live.id), 200, "RevisionHistoryResult"),
          { current_revision: cleared.revision, items: [] });
        assert.deepEqual(await client.lookupEvidence(args), noMatches);
        console.log("Schema-11 history upgrade verified: revision order, evidence, change reason, consolidation lineage, scope isolation and clearing.");
      }
      if (historicalAnchor) {
        const auditRows = () => previous.query("SELECT * FROM lucid_memory.withdrawal_audit_events ORDER BY sequence");
        const created = status(await add(previousBase, apiKey, owner, "fixture-post-upgrade-create", "Synthetic post-upgrade create"),
          201, "Receipt");
        const currentClient = createMemoryClient({ baseUrl: previousBase, apiKey });
        assert.deepEqual(await currentClient.indexMemory({ userId: owner, id: created.id, ifRevision: created.id }), {
          id: created.id, revision: created.id,
        });
        status(await byId(previousBase, apiKey, owner, created.id.toUpperCase(), "DELETE"), 204);
        const { rows: [tombstone] } = await previous.query(`
          SELECT deleted_at FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2 AND id = $3
        `, [workspace, owner, created.id]);
        const { rows } = await auditRows();
        assert.deepEqual(rows.slice(0, historicalEvents.length), historicalEvents);
        const events = rows.map((event) => ({ ...event, occurred_at: event.occurred_at.toISOString() }));
        const suffix = events.slice(historicalEvents.length);
        assert.equal(suffix.length, 4, "One edit, one create, one index and one direct delete extend the original checkpoint.");
        const [edit, create, indexed, deletion] = suffix;
        assert.equal(indexed.operation, "memory.indexed");
        assert.equal(indexed.approval_digest, null);
        assert.equal(indexed.principal_id, "legacy");
        assert.deepEqual(indexed.effects, [[created.id, created.id]]);
        assert.equal(edit.operation, "memory.patched");
        assert.equal(edit.approval_digest, null);
        assert.deepEqual(edit.effects, [[migratedEdit.id, existingToken, migratedEdit.revision]]);
        assert.equal(edit.occurred_at, migratedEdit.updated_at);
        assert.equal(edit.principal_id, "legacy");
        assert.equal(create.operation, "memory.created");
        assert.deepEqual(create.effects, [[created.id, created.id]]);
        assert.equal(create.occurred_at, created.created_at);
        assert.equal(create.principal_id, "legacy");
        assert.equal(deletion.operation, "memory.deleted");
        assert.equal(deletion.approval_digest, null);
        assert.deepEqual(deletion.effects, [[created.id, created.id]]);
        assert.equal(deletion.occurred_at, tombstone.deleted_at.toISOString());
        assert.equal(deletion.principal_id, "legacy");
        const head = { ...historicalAnchor, sequence: deletion.sequence, event_hash: deletion.event_hash };
        assert.deepEqual(verifyChain(head, suffix, historicalAnchor), {
          from_exclusive: historicalAnchor.sequence, anchored_through: deletion.sequence, supplied_through: deletion.sequence,
          pending_count: 0,
        });
        const anchored = verifyChain(head, events);
        assert.equal(anchored.anchored_through, deletion.sequence);
        assert.deepEqual(verifyReceipt({
          approval_digest: withdrawn.review_hash, deleted_ids: withdrawn.deleted_ids, kept_ids: [],
        }, events, events.length), { sequence: "1", principal_id: principalId });
        const [memoryId, previousRevision, resultingRevision] = edit.effects[0];
        for (const [sequence, version, operation, digestValue, effects] of [
          ["1", 1, "evidence.withdrawn", null, events[0].effects],
          [create.sequence, 1, "memory.created", null, create.effects],
          [create.sequence, 2, "memory.created", withdrawn.review_hash, create.effects],
          [create.sequence, 2, "memory.created", null, []],
          [create.sequence, 2, "memory.created", null, [[created.id, fixtures[0].id]]],
          [edit.sequence, 1, "memory.patched", null, edit.effects],
          [edit.sequence, 2, "memory.patched", withdrawn.review_hash, edit.effects],
          [edit.sequence, 2, "memory.patched", null, [[memoryId, previousRevision, previousRevision]]],
          [edit.sequence, 2, "memory.patched", null, [[memoryId, "9E363A78-6EA8-43D2-A807-91F33D497431", resultingRevision]]],
          [edit.sequence, 2, "memory.patched", null, [[memoryId, previousRevision, null]]],
          [edit.sequence, 2, "memory.patched", null, [[memoryId, previousRevision, resultingRevision, "extra"]]],
          [edit.sequence, 2, "memory.patched", null, [...edit.effects, ...edit.effects]],
          [indexed.sequence, 1, "memory.indexed", null, indexed.effects],
          [indexed.sequence, 2, "memory.indexed", withdrawn.review_hash, indexed.effects],
          [indexed.sequence, 2, "memory.indexed", null, []],
          [indexed.sequence, 2, "memory.indexed", null, [[created.id, null]]],
          [indexed.sequence, 2, "memory.indexed", null, [[created.id, "9E363A78-6EA8-43D2-A807-91F33D497431"]]],
          [indexed.sequence, 2, "memory.indexed", null, [[created.id, created.id, "embedding"]]],
          [indexed.sequence, 2, "memory.indexed", null, [...indexed.effects, ...indexed.effects]],
          [deletion.sequence, 1, "memory.deleted", null, deletion.effects],
          [deletion.sequence, 2, "memory.deleted", withdrawn.review_hash, deletion.effects],
          [deletion.sequence, 2, "memory.deleted", null, []],
          [deletion.sequence, 2, "memory.deleted", null, [[created.id]]],
          [deletion.sequence, 2, "memory.deleted", null, [[created.id, created.id, "extra"]]],
          [deletion.sequence, 2, "memory.deleted", null, [[created.id, "9E363A78-6EA8-43D2-A807-91F33D497431"]]],
          [deletion.sequence, 2, "memory.deleted", null, [[created.id, null]]],
          [deletion.sequence, 2, "memory.deleted", null, [...deletion.effects, ...deletion.effects]],
        ]) {
          await assert.rejects(previous.query(`
            UPDATE lucid_memory.withdrawal_audit_events
            SET format_version = $2, operation = $3, approval_digest = $4, effects = $5
            WHERE sequence = $1
          `, [sequence, version, operation, digestValue, JSON.stringify(effects)]),
          { code: "23514", constraint: "withdrawal_audit_events_mutation_check" });
        }
        assert.deepEqual((await auditRows()).rows, rows);
        console.log(`Audit migration verified: schema-${baselineVersion} checkpoint, retained revisions and receipts survive the upgrade.`);
      }
      if (baselineVersion === 2) {
        const [legacy] = fixtures;
        const updated = status(await byId(previousBase, apiKey, owner, legacy.id, "PATCH",
          { text: "Synthetic unguarded edit of pre-revision memory" }), 200, "Memory");
        assert.notEqual(updated.revision, legacy.id);
        const { rows } = await previous.query(`
          SELECT sequence::text, operation, principal_id, effects FROM lucid_memory.withdrawal_audit_events
          WHERE workspace_id = $1 AND user_id = $2
        `, [workspace, owner]);
        assert.deepEqual(rows, [{ sequence: "1", operation: "memory.patched", principal_id: "legacy",
          effects: [[legacy.id, legacy.id, updated.revision]] }]);
        reportRevision("revision-2 upgrade preserved preexisting records and receipts without a rewrite");
        console.log("Mutation audit verified: unguarded edit audited the initial revision of a migrated legacy record.");
      } else if (baselineVersion === 3) {
        const { rows: [snapshot] } = await previous.query(`
          SELECT count(*) = 2 AND bool_and(${noRetainedRevisions}) AS empty FROM lucid_memory.memories
        `);
        assert.equal(snapshot.empty, true);
        error(await historyOf(previousBase, apiKey, owner, fixtures[1].id), 404, "not_found");
        reportHistory("revision-3 upgrade preserved edit tokens and receipts without inventing history");
      } else if (baselineVersion === 6) {
        console.log("Provenance verified: schema-6 upgrade preserved correction reasons, legacy sources and original receipts.");
      } else if (baselineVersion === 7) {
        const decisions = await previous.query("SELECT keep_id FROM lucid_memory.consolidation_decisions");
        assert.deepEqual(decisions.rows, []);
        console.log("Consolidation decision verified: schema-7 upgrade preserved existing evidence, history and receipts.");
      } else {
        error(await revisionsOf(previousBase, apiKey, owner, fixtures[1].id), 404, "not_found");
        console.log(`Revision history verified: schema-${baselineVersion} snapshots stayed readable without invented reasons after upgrade.`);
      }
    } finally {
      if (previousHost.listening) await closeServer(previousHost);
      await previous.end();
    }
  }

  error(await request(service, endpoint), 401, "unauthenticated");
  error(await request(service, endpoint + "/%FF?user_id=a"), 401, "unauthenticated");
  error(await request(service, endpoint + "/%FF?user_id=a", { key: apiKey }), 400, "validation_error");
  error(await request(service, endpoint, { method: "POST", key: workspaceBKey, body: "invalid", raw: true }), 401, "unauthenticated");
  error(await request(service, endpoint, { method: "POST", key: apiKey, body: { user_id: user, text: content } }), 400, "validation_error");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "invalid-body", body: '{"oops"', raw: true }), 400, "validation_error");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "invalid-utf8", body: Buffer.from([255]), raw: true }), 400, "validation_error");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "wrong-media",
    headers: { "content-type": "application/json; charset=latin1" }, body: {} }), 415, "unsupported_media_type");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "compressed",
    headers: { "content-encoding": "gzip" }, body: {} }), 415, "unsupported_media_type");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "oversized", body: "x".repeat(65537), raw: true }), 413, "payload_too_large");
  error(await request(service, endpoint, { method: "POST", key: apiKey, replay: "caller-workspace",
    body: { user_id: user, text: content, workspace_id: workspace } }), 400, "validation_error");
  error(await request(service, endpoint + "?user_id=a&user_id=b", { key: apiKey }), 400, "validation_error");
  error(await request(service, endpoint + "?user_id=%FF", { key: apiKey }), 400, "validation_error");
  error(await request(service, endpoint + "?user_id=a&limit=01", { key: apiKey }), 400, "validation_error");
  error(await request(service, endpoint + "/wrong?user_id=a", { key: apiKey }), 400, "validation_error");
  error(await request(service, "/missing"), 404, "not_found");
  assert.equal((await database.query("SELECT count(*)::integer AS count FROM lucid_memory.memories")).rows[0].count, 0);
  report("bounded inputs, safe errors and request correlation");

  const first = status(await add(service, apiKey, user, "fixture-key", content, { z: [1, 2], a: true }), 201, "Receipt");
  assert.deepEqual(Object.keys(first).sort(), ["created_at", "id"]);
  const replay = status(await add(service, apiKey, user, "fixture-key", content, { a: true, z: [1, 2] }), 201, "Receipt");
  assert.deepEqual(replay, first);
  error(await add(service, apiKey, user, "fixture-key", content, { a: true, z: [2, 1] }), 409, "idempotency_conflict");
  assert.equal(status(await byId(service, apiKey, user, first.id), 200, "Memory").text, content);
  assert.deepEqual(status(await search(service, apiKey, user, "Café"), 200, "SearchResult").items.map((item) => item.id), [first.id]);
  assert.deepEqual(status(await search(service, apiKey, user, "!!!"), 200, "SearchResult").items, []);
  error(await byId(service, apiKey, user, first.id, "PATCH", {}), 400, "validation_error");
  const replacement = "syntheticupdated";
  const patched = status(await byId(service, apiKey, user, first.id, "PATCH", { text: replacement }), 200, "Memory");
  assert.equal(patched.id, first.id);
  assert.equal(patched.created_at, first.created_at);
  assert.deepEqual(patched.metadata, { a: true, z: [1, 2] });
  assert.deepEqual(status(await byId(service, apiKey, user, first.id, "PATCH", { metadata: { replace: true } }), 200, "Memory").metadata, { replace: true });
  assert.deepEqual(status(await search(service, apiKey, user, "Café"), 200, "SearchResult").items, []);
  assert.equal(status(await search(service, apiKey, user, replacement), 200, "SearchResult").items[0].id, first.id);
  report("CRUD, canonical replay, Unicode search and patch consistency");

  const unicodeUsers = ["scope-nfc", "scope-nfd"].map((id) => unicodeCases.find((entry) => entry.id === id).value);
  const unicodeTexts = [" Synthetic exact Caf\u00e9 🌱", " Synthetic exact Cafe\u0301 🌱"];
  const unicodeMetadata = { "Caf\u00e9": { spelling: "composed" }, "Cafe\u0301": { spelling: "decomposed" } };
  const unicodeKey = "quality-unicode-replay";
  assert.ok(unicodeUsers[0] !== unicodeUsers[1] && unicodeUsers[0].normalize() === unicodeUsers[1].normalize(),
    "Unicode fixture owners are canonically equivalent and exact-value distinct");
  assert.ok(unicodeTexts[0] !== unicodeTexts[1] && unicodeTexts[0].normalize() === unicodeTexts[1].normalize(),
    "Unicode fixture texts are canonically equivalent and exact-value distinct");
  const unicodeReceipts = [];
  for (const [index, owner] of unicodeUsers.entries()) {
    const created = status(await add(service, apiKey, owner, unicodeKey, unicodeTexts[index], unicodeMetadata), 201, "Receipt");
    unicodeReceipts.push(created);
    error(await add(service, apiKey, owner, unicodeKey, unicodeTexts[1 - index], unicodeMetadata), 409, "idempotency_conflict");
  }
  assert.notEqual(unicodeReceipts[0].id, unicodeReceipts[1].id, "canonically equivalent owner spellings remain separate");
  async function assertUnicodeRoundTrip() {
    for (const [index, owner] of unicodeUsers.entries()) {
      const { items } = status(await listing(service, apiKey, owner), 200, "ListResult");
      const expected = unicodeReceipts[index];
      assert.ok(items.length === 1 && items[0].id === expected.id, "exact Unicode owner lists only its own synthetic record");
      const record = status(await byId(service, apiKey, owner, expected.id), 200, "Memory");
      assert.ok(record.user_id === owner && record.text === unicodeTexts[index] && record.created_at === expected.created_at &&
        isDeepStrictEqual(record.metadata, unicodeMetadata), "exact Unicode owner, record text and metadata round trip");
      const replay = status(await add(service, apiKey, owner, unicodeKey, unicodeTexts[index], unicodeMetadata), 201, "Receipt");
      assert.ok(isDeepStrictEqual(replay, expected), "the exact Unicode request preserves its original receipt");
      error(await byId(service, apiKey, owner, unicodeReceipts[1 - index].id), 404, "not_found");
    }
  }
  await assertUnicodeRoundTrip();
  error(await listing(service, apiKey, unicodeUsers[0], 1, "opaque\0value"), 400, "validation_error");

  const scoped = await fixture.startScoped();
  error(await request(scoped, endpoint + "/search", {
    key: apiKey, method: "POST", body: { user_id: user, query: "synthetic semantic request", mode: "semantic" },
  }), 503, "semantic_unavailable");
  await proveAuditorScope({ database, workspace, cursorSecret });
  await provePointInTimeReads({ database, service, apiKey, workspace, workspaceBKey, cursorSecret });
  await proveConsolidationDiscovery({ baseUrl: scoped, apiKey, workspaceBKey, database, workspace });
  await proveConsolidationPreview({ baseUrl: scoped, apiKey, workspaceBKey });
  await proveEvidenceLookup({ baseUrl: scoped, apiKey, workspaceBKey, database, workspace });
  const withdrawalReplay = await exerciseEvidenceWithdrawal({ database, apiKey, workspace, workspaceBKey, cursorSecret, logs });
  await proveRetentionPreview({ baseUrl: scoped, apiKey, workspaceBKey, database });
  await proveProfileRefresh({ baseUrl: scoped, apiKey, workspaceBKey, database });
  const retentionReplay = await proveRetentionApply({ baseUrl: scoped, apiKey, workspaceBKey, database, workspace });
  const decisionReplay = await proveConsolidationDecision({ baseUrl: scoped, apiKey, workspaceBKey, database, workspace });
  const sameWorkspace = status(await add(scoped, apiKey, otherUser, "fixture-key", replacement), 201, "Receipt");
  const other = status(await add(scoped, workspaceBKey, user, "fixture-key", replacement), 201, "Receipt");
  assert.equal(new Set([first.id, sameWorkspace.id, other.id]).size, 3);
  for (const [key, owner, expected] of [[apiKey, user, first.id], [apiKey, otherUser, sameWorkspace.id], [workspaceBKey, user, other.id]]) {
    assert.deepEqual(status(await listing(scoped, key, owner), 200, "ListResult").items.map((item) => item.id), [expected]);
    assert.deepEqual(status(await search(scoped, key, owner, replacement), 200, "SearchResult").items.map((item) => item.id), [expected]);
  }
  for (const [key, owner] of [[apiKey, otherUser], [workspaceBKey, user]]) {
    const nonexisting = error(await byId(scoped, key, owner, randomUUID()), 404, "not_found");
    assert.equal(error(await byId(scoped, key, owner, first.id), 404, "not_found"), nonexisting);
    error(await byId(scoped, key, owner, first.id, "PATCH", { text: "synthetic forbidden edit" }), 404, "not_found");
    error(await byId(scoped, key, owner, first.id, "DELETE"), 404, "not_found");
  }
  assert.equal(status(await byId(scoped, apiKey, user, first.id), 200, "Memory").text, replacement);
  report("workspace and user scoping in each operation");

  const reference = "synthetic.Ref-Original_01~A";
  const sourceUser = "fixture-e01-reference";
  for (const invalid of [null, "", "a".repeat(129), "unsafe/reference", "trailing\n", "é"]) {
    error(await add(scoped, apiKey, sourceUser, "source-key", "sourcefixture", {}, invalid), 400, "validation_error");
  }
  const sourced = status(await add(scoped, apiKey, sourceUser, "source-key", "sourcefixture", {}, reference), 201, "Receipt");
  assert.deepEqual(Object.keys(sourced).sort(), ["created_at", "id"]);
  assert.deepEqual(status(await add(scoped, apiKey, sourceUser, "source-key", "sourcefixture", undefined, reference), 201, "Receipt"), sourced);
  for (const changed of [undefined, "synthetic.Ref-Changed"]) {
    error(await add(scoped, apiKey, sourceUser, "source-key", "sourcefixture", {}, changed), 409, "idempotency_conflict");
  }
  await assert.rejects(database.query("UPDATE lucid_memory.memories SET source_ref=$2 WHERE id=$1", [sourced.id, "bad\n"]),
    (failure) => failure.code === "23514" && failure.constraint === "memory_source_reference_format",
    "Migration 002 rejects a malformed source reference");
  const getScoped = (key, owner) => byId(scoped, key, owner, sourced.id);
  assert.equal(status(await getScoped(apiKey, sourceUser), 200, "Memory").source_ref, reference);
  assert.equal(status(await listing(scoped, apiKey, sourceUser), 200, "ListResult").items[0].source_ref, reference);
  assert.equal(status(await search(scoped, apiKey, sourceUser, "sourcefixture"), 200, "SearchResult").items[0].source_ref, reference);
  assert.deepEqual(status(await search(scoped, apiKey, sourceUser, reference), 200, "SearchResult").items, []);
  error(await getScoped(apiKey, otherUser), 404, "not_found");
  error(await getScoped(workspaceBKey, sourceUser), 404, "not_found");
  assert.deepEqual(status(await listing(scoped, workspaceBKey, sourceUser), 200, "ListResult").items, []);
  assert.deepEqual(status(await search(scoped, apiKey, otherUser, "sourcefixture"), 200, "SearchResult").items, []);
  error(await byId(scoped, apiKey, sourceUser, sourced.id, "PATCH", { source_ref: "replacement" }), 400, "validation_error");
  assert.equal(status(await byId(scoped, apiKey, sourceUser, sourced.id, "PATCH", { text: "editedsourcefixture" }), 200, "Memory").source_ref, reference);
  status(await byId(scoped, apiKey, sourceUser, sourced.id, "DELETE"), 204);
  const cleared = await database.query("SELECT source_ref, deleted_at FROM lucid_memory.memories WHERE id = $1", [sourced.id]);
  assert.equal(cleared.rows[0].source_ref, null);
  assert.ok(cleared.rows[0].deleted_at);
  await assert.rejects(database.query("UPDATE lucid_memory.memories SET source_ref=$2 WHERE id=$1", [sourced.id, reference]),
    (failure) => failure.code === "23514" && failure.constraint === "deleted_memory_has_no_source_reference");
  assert.deepEqual(status(await add(scoped, apiKey, sourceUser, "source-key", "sourcefixture", undefined, reference), 201, "Receipt"), sourced);
  error(await getScoped(apiKey, sourceUser), 404, "not_found");
  assert.deepEqual(status(await search(scoped, apiKey, sourceUser, "editedsourcefixture"), 200, "SearchResult").items, []);
  reportSource("scoped immutable source reference, unchanged receipts and scrubbed tombstone");

  const filterUser = "fixture-e04-source-filter";
  const exactRef = "Collection.Source-1";
  const variantRef = "collection.Source-1";
  const filterText = "syntheticsourcefilter";
  const addFilter = async (replay, source, { key = apiKey, owner = filterUser, text = filterText } = {}) =>
    status(await add(scoped, key, owner, replay, text, undefined, source), 201, "Receipt");
  const earliest = await addFilter("first-exact", exactRef);
  const newestExact = await addFilter("last-exact", exactRef);
  const variant = await addFilter("variant", variantRef);
  const unreferenced = await addFilter("unreferenced");
  const different = await addFilter("different-source", "Collection.Source-2");
  await addFilter("other-user", exactRef, { owner: otherUser });
  await addFilter("other-space", exactRef, { key: workspaceBKey });
  await addFilter("unmatched-text", exactRef, { text: "syntheticunrelated" });
  const deleted = await addFilter("deleted-source", exactRef);
  status(await byId(scoped, apiKey, filterUser, deleted.id, "DELETE"), 204);
  assert.deepEqual(await addFilter("deleted-source", exactRef), deleted);

  // Equal lexical rank makes pre-filter ordering and limit observable without relying on clock resolution.
  for (const [position, { id }] of [earliest, newestExact, variant, unreferenced, different].entries()) {
    await database.query("UPDATE lucid_memory.memories SET created_at = $2 WHERE id = $1",
      [id, new Date(Date.UTC(2026, 0, 2, 0, 0, position))]);
  }
  const resultIds = async (query, limit, source) =>
    status(await search(scoped, apiKey, filterUser, query, limit, source), 200, "SearchResult").items.map((item) => item.id);
  assert.deepEqual(await resultIds(filterText), [different.id, unreferenced.id, variant.id, newestExact.id, earliest.id]);
  assert.deepEqual(await resultIds(filterText, 1), [different.id]);
  assert.deepEqual(await resultIds(filterText, 1, exactRef), [newestExact.id]);
  assert.deepEqual(await resultIds(filterText, undefined, exactRef), [newestExact.id, earliest.id]);
  assert.deepEqual(await resultIds(filterText, undefined, variantRef), [variant.id]);
  assert.deepEqual(await resultIds(filterText, undefined, "COLLECTION.Source-1"), []);
  assert.deepEqual(await resultIds("!!!", undefined, exactRef), []);
  assert.deepEqual(await resultIds(exactRef, undefined, exactRef), []);
  const rankTerm = "sourceranktoken";
  const higherRank = await addFilter("source-higher-rank", exactRef, { text: `${rankTerm} ${rankTerm} ${rankTerm}` });
  const newerLowerRank = await addFilter("source-lower-rank", exactRef, { text: rankTerm });
  await database.query("UPDATE lucid_memory.memories SET created_at = $2 WHERE id = $1",
    [higherRank.id, "2026-01-02T00:00:00.000Z"]);
  await database.query("UPDATE lucid_memory.memories SET created_at = $2 WHERE id = $1",
    [newerLowerRank.id, "2026-01-02T00:00:01.000Z"]);
  assert.deepEqual(await resultIds(rankTerm, undefined, exactRef), [higherRank.id, newerLowerRank.id]);
  assert.deepEqual(await resultIds(rankTerm, 1, exactRef), [higherRank.id]);
  for (const invalid of [null, "", " ", "a".repeat(129), "invalid/source", "trailing\n", 12]) {
    error(await search(scoped, apiKey, filterUser, filterText, undefined, invalid), 400, "validation_error");
  }
  error(await search(scoped, apiKey, filterUser, undefined, undefined, exactRef), 400, "validation_error");
  const wrongRoute = endpoint + "?" + new URLSearchParams({ user_id: filterUser, source_ref: exactRef });
  error(await request(scoped, wrongRoute, { key: apiKey }), 400, "validation_error");
  console.log("E04 verified: source filtering applied exact scope and live text before ranking and limiting.");

  const describe = (source_filter_applied) => ({ mode: "lexical", matched_on: "live_text", source_filter_applied });
  for (const source of [undefined, exactRef, variantRef]) {
    const plain = status(await search(scoped, apiKey, filterUser, filterText, 2, source), 200, "SearchResult");
    assert.deepEqual(Object.keys(plain), ["items"]);
    assert.deepEqual(status(await search(scoped, apiKey, filterUser, filterText, 2, source, false), 200, "SearchResult"), plain);
    const explained = status(await search(scoped, apiKey, filterUser, filterText, 2, source, true), 200, "SearchResult");
    assert.deepEqual(explained, { items: plain.items, explanation: describe(source !== undefined) });
  }
  for (const [key, owner, text, source] of [
    [apiKey, filterUser, "!!!", exactRef],
    [apiKey, filterUser, filterText, "COLLECTION.Source-1"],
    [apiKey, otherUser, filterText, variantRef],
    [workspaceBKey, filterUser, filterText, variantRef],
  ]) {
    const empty = status(await search(scoped, key, owner, text, 2, source, true), 200, "SearchResult");
    assert.deepEqual(empty, { items: [], explanation: describe(true) });
  }
  for (const invalid of [null, 0, "true", {}]) {
    error(await search(scoped, apiKey, filterUser, filterText, 1, exactRef, invalid), 400, "validation_error");
  }
  const deniedExplanation = await search(scoped, undefined, filterUser, filterText, 1, exactRef, true);
  error(deniedExplanation, 401, "unauthenticated");
  assert.deepEqual(Object.keys(deniedExplanation.body), ["error"]);
  console.log("E06 verified: lexical explanation preserved scoped outcomes and disclosed only the executed match criteria.");

  const dateOwner = "fixture-e09-creation-cutoff";
  const dateTerm = "syntheticcreationcutoff";
  const cutoff = "2026-04-01T12:00:00.001Z";
  const beforeCutoff = "2026-04-01T12:00:00.000Z";
  const afterCutoff = "2026-04-01T12:00:00.002Z";
  const dateSource = "Synthetic.Dated-1";
  async function seedDated(label, createdAt, { text = dateTerm, key = apiKey, owner = dateOwner, source = dateSource } = {}) {
    const receipt = status(await add(scoped, key, owner, label, text, undefined, source), 201, "Receipt");
    // Set only the fixture's stored creation position, independently of host clock resolution.
    await database.query("UPDATE lucid_memory.memories SET created_at = $2 WHERE id = $1", [receipt.id, createdAt]);
    return receipt;
  }
  const older = await seedDated("dated-before", beforeCutoff, { text: `${dateTerm} ${dateTerm} ${dateTerm}` });
  const exact = await seedDated("dated-exact", cutoff);
  const newer = await seedDated("dated-after", afterCutoff);
  const wrongSource = await seedDated("dated-source", afterCutoff, { source: dateSource.toLowerCase() });
  const foreignUser = await seedDated("dated-foreign-user", afterCutoff, { owner: otherUser });
  const foreignSpace = await seedDated("dated-foreign-space", afterCutoff, { key: workspaceBKey });
  const liveRevision = await seedDated("dated-live-revision", afterCutoff, { text: `${dateTerm} datedpredecessor` });
  const retired = await seedDated("dated-deleted", afterCutoff);
  await seedDated("dated-text-mismatch", afterCutoff, { text: "datefixtureunrelated" });
  const runDated = async (from, { limit, source = dateSource, term = dateTerm, explain, key = apiKey, owner = dateOwner } = {}) =>
    status(await search(scoped, key, owner, term, limit, source, explain, from), 200, "SearchResult");
  const idsOf = (result) => result.items.map(({ id }) => id);
  const patchDated = async (receipt, text) => {
    const current = status(await byId(scoped, apiKey, dateOwner, receipt.id), 200, "Memory");
    return status(await byId(scoped, apiKey, dateOwner, receipt.id, "PATCH", {
      text, if_revision: current.revision, retain_previous: true,
    }), 200, "Memory");
  };
  const editedOlder = await patchDated(older, `${dateTerm} ${dateTerm} ${dateTerm} datedrevision`);
  assert.equal(editedOlder.created_at, beforeCutoff);
  assert.ok(editedOlder.updated_at > cutoff);
  await patchDated(liveRevision, "datedcurrentonly");
  const predecessor = status(await historyOf(scoped, apiKey, dateOwner, liveRevision.id), 200, "PreviousResult");
  assert.ok(predecessor.previous.text.includes("datedpredecessor"));
  status(await byId(scoped, apiKey, dateOwner, retired.id, "DELETE"), 204);
  assert.deepEqual(status(await add(scoped, apiKey, dateOwner, "dated-deleted", dateTerm, undefined, dateSource), 201, "Receipt"), retired);
  assert.deepEqual(idsOf(await runDated(undefined, { limit: 1 })), [older.id]);
  assert.deepEqual(idsOf(await runDated(undefined)), [older.id, newer.id, exact.id]);
  assert.deepEqual(idsOf(await runDated(cutoff, { limit: 1 })), [newer.id]);
  assert.deepEqual(idsOf(await runDated(cutoff)), [newer.id, exact.id]);
  assert.deepEqual(idsOf(await runDated(afterCutoff)), [newer.id]);
  assert.deepEqual(idsOf(await runDated(afterCutoff, { source: dateSource.toLowerCase() })), [wrongSource.id]);
  assert.deepEqual(idsOf(await runDated(cutoff, { owner: otherUser })), [foreignUser.id]);
  assert.deepEqual(idsOf(await runDated(cutoff, { key: workspaceBKey })), [foreignSpace.id]);
  assert.deepEqual(idsOf(await runDated(cutoff, { term: "datedpredecessor" })), []);
  assert.deepEqual(idsOf(await runDated(cutoff, { term: "!!!" })), []);
  assert.deepEqual(idsOf(await runDated("0001-01-01T00:00:00.000Z")), [older.id, newer.id, exact.id]);
  assert.deepEqual(await runDated("9999-12-31T23:59:59.999Z", { explain: true }), { items: [], explanation: describe(true) });
  assert.deepEqual(await runDated(cutoff, { explain: true }), { ...await runDated(cutoff), explanation: describe(true) });
  for (const invalid of [null, "0000-01-01T00:00:00.000Z", "2026-02-29T00:00:00.000Z", "2026-04-01T12:00:00.001+00:00", cutoff + "\n"]) {
    error(await search(scoped, apiKey, dateOwner, dateTerm, 1, dateSource, true, invalid), 400, "validation_error");
  }
  const datedList = endpoint + "?" + new URLSearchParams({ user_id: dateOwner, created_from: cutoff });
  error(await request(scoped, datedList, { key: apiKey }), 400, "validation_error");
  console.log("E09 verified: PostgreSQL applied inclusive creation time with scope, live text and source before ranking and limiting.");

  const metaOwner = "fixture-e11-metadata";
  const metaTerm = "syntheticmetadatarecall";
  const metaSource = "Synthetic.Meta-11";
  const metaKey = "Synthetic.Meta.Label-11";
  const metaValue = "Café.Label-11";
  const metaFrom = "2026-04-01T00:00:00.001Z";
  const filters = (key, value) => ({ key, value });
  const metaFilter = filters(metaKey, metaValue);
  const metaData = { [metaKey]: metaValue, count: "1", flag: "false", unset: "null", blank: "", line: "left\nright" };
  async function seedMetadata(label, metadata, { key = apiKey, owner = metaOwner, source = metaSource, text = metaTerm } = {}) {
    return status(await add(scoped, key, owner, `meta-${label}`, text, metadata, source), 201, "Receipt");
  }
  const wanted = await seedMetadata("literal", metaData);
  const higher = await seedMetadata("typed", { [metaKey]: metaValue.toLowerCase(), count: 1, flag: false, unset: null, blank: null },
    { text: `${metaTerm} ${metaTerm} ${metaTerm}` });
  const decomposed = await seedMetadata("normalized", { [metaKey]: metaValue.normalize("NFD"), blank: " " });
  await seedMetadata("nested", { Synthetic: { Meta: { "Label-11": metaValue } }, count: ["1"] });
  await seedMetadata("case", { [metaKey.toLowerCase()]: metaValue });
  const differentSource = await seedMetadata("source", { [metaKey]: metaValue }, { source: "Synthetic.Meta-Other" });
  const olderMatch = await seedMetadata("older", { [metaKey]: metaValue });
  await database.query("UPDATE lucid_memory.memories SET created_at = $2 WHERE id = $1",
    [olderMatch.id, "2026-04-01T00:00:00.000Z"]);
  const userMatch = await seedMetadata("other-user", { [metaKey]: metaValue }, { owner: otherUser });
  const workspaceMatch = await seedMetadata("other-workspace", { [metaKey]: metaValue }, { key: workspaceBKey });
  await seedMetadata("not-lexical", { [metaKey]: metaValue }, { text: "syntheticirrelevanttoken" });
  const runMeta = async (filter, { limit, source, from, explain, key = apiKey, owner = metaOwner, term = metaTerm } = {}) =>
    status(await search(scoped, key, owner, term, limit, source, explain, from, filter), 200, "SearchResult");
  const matchingIds = async (filter, options) => (await runMeta(filter, options)).items.map(({ id }) => id);
  assert.deepEqual(await matchingIds(undefined, { limit: 1 }), [higher.id]);
  const restricted = { source: metaSource, from: metaFrom };
  assert.deepEqual(await matchingIds(metaFilter, { ...restricted, limit: 1 }), [wanted.id]);
  assert.deepEqual(await matchingIds(metaFilter, restricted), [wanted.id]);
  assert.deepEqual(new Set(await matchingIds(metaFilter, { from: metaFrom })), new Set([wanted.id, differentSource.id]));
  assert.deepEqual(new Set(await matchingIds(metaFilter, { source: metaSource })), new Set([wanted.id, olderMatch.id]));
  assert.deepEqual(await matchingIds(metaFilter, { owner: otherUser }), [userMatch.id]);
  assert.deepEqual(await matchingIds(metaFilter, { key: workspaceBKey }), [workspaceMatch.id]);
  assert.deepEqual(await matchingIds(filters(metaKey, metaValue.normalize("NFD"))), [decomposed.id]);
  assert.deepEqual(await matchingIds(filters(metaKey, metaValue.toLowerCase())), [higher.id]);
  for (const [key, value] of Object.entries({ count: "1", flag: "false", unset: "null", blank: "" })) {
    assert.deepEqual(await matchingIds(filters(key, value)), [wanted.id]);
  }
  assert.deepEqual(await matchingIds(filters("blank", " ")), [decomposed.id]);
  assert.deepEqual(await matchingIds(filters("line", "left\nright")), [wanted.id]);
  assert.deepEqual(await matchingIds(filters("line", "leftright")), []);
  assert.deepEqual(await matchingIds(filters("missing", "")), []);
  assert.deepEqual(await matchingIds(metaFilter, { term: "!!!" }), []);
  const explainedMeta = await runMeta(metaFilter, { ...restricted, explain: true });
  assert.deepEqual(explainedMeta, { ...await runMeta(metaFilter, restricted), explanation: describe(true) });

  const changedMeta = await seedMetadata("changed", { tag: "previous-meta" });
  const currentMeta = status(await byId(scoped, apiKey, metaOwner, changedMeta.id), 200, "Memory");
  assert.deepEqual(await matchingIds(filters("tag", "previous-meta")), [changedMeta.id]);
  status(await byId(scoped, apiKey, metaOwner, changedMeta.id, "PATCH", {
    metadata: { tag: "live-meta" }, if_revision: currentMeta.revision, retain_previous: true,
  }), 200, "Memory");
  const previousMeta = status(await historyOf(scoped, apiKey, metaOwner, changedMeta.id), 200, "PreviousResult");
  assert.deepEqual(previousMeta.previous.metadata, { tag: "previous-meta" });
  assert.deepEqual(await matchingIds(filters("tag", "previous-meta")), []);
  assert.deepEqual(await matchingIds(filters("tag", "live-meta")), [changedMeta.id]);
  const retiredMeta = await seedMetadata("deleted", { tag: "deleted-meta" });
  status(await byId(scoped, apiKey, metaOwner, retiredMeta.id, "DELETE"), 204);
  assert.deepEqual(await seedMetadata("deleted", { tag: "deleted-meta" }), retiredMeta);
  assert.deepEqual(await matchingIds(filters("tag", "deleted-meta")), []);

  for (const invalid of [null, { key: "", value: "" }, { key: metaKey, value: 1 }, { key: metaKey, value: "", extra: true }]) {
    error(await search(scoped, apiKey, metaOwner, metaTerm, undefined, undefined, undefined, undefined, invalid), 400, "validation_error");
  }
  console.log("E11 verified: PostgreSQL applied exact scoped metadata strings to live lexical matches before rank and limit.");

  const editOwner = "fixture-e02-concurrent";
  const editSeed = status(await add(scoped, apiKey, editOwner, "edit-race", "revisionbaseline", {}, reference), 201, "Receipt");
  const editId = editSeed.id;
  const startEdit = status(await byId(scoped, apiKey, editOwner, editId), 200, "Memory");
  assert.match(startEdit.revision, /^[a-f0-9-]{36}$/);
  assert.equal(status(await listing(scoped, apiKey, editOwner), 200, "ListResult").items[0].revision, startEdit.revision);
  assert.equal(status(await search(scoped, apiKey, editOwner, "revisionbaseline"), 200, "SearchResult").items[0].revision, startEdit.revision);
  const patchEdit = (body, key = apiKey, owner = editOwner) => byId(scoped, key, owner, editId, "PATCH", body);
  for (const invalid of [{ if_revision: startEdit.revision }, { text: "bad edit", if_revision: null },
    { text: "bad edit", if_revision: "bad" }]) error(await patchEdit(invalid), 400, "validation_error");
  const behindEditBarrier = async (count, submit) => {
    const held = await database.connect();
    try {
      await held.query("BEGIN");
      await held.query("SELECT id FROM lucid_memory.memories WHERE id = $1 FOR UPDATE", [editId]);
      await submit(() => until(async () => {
        const { rows: [waiters] } = await database.query(`
          SELECT count(*)::integer AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%AS matches%'
        `);
        return waiters.count === count;
      }, `${count} blocked scoped edits`, 3000));
    } finally {
      await held.query("ROLLBACK");
      held.release();
    }
  };
  const raceEdits = async (patches) => {
    let pending;
    await behindEditBarrier(patches.length, async (wait) => {
      pending = Promise.allSettled(patches.map((body) => patchEdit(body)));
      await wait();
    });
    return (await pending).map((reply) => {
      assert.equal(reply.status, "fulfilled");
      return reply.value;
    });
  };
  const edits = await raceEdits(["revisionwinnera", "revisionwinnerb"].map((text) =>
    ({ text, if_revision: startEdit.revision.toUpperCase() })));
  assert.deepEqual(edits.map((result) => result.status).sort(), [200, 409]);
  const winner = status(edits.find((result) => result.status === 200), 200, "Memory");
  assert.notEqual(winner.revision, startEdit.revision);
  assert.equal(winner.source_ref, reference);
  const stale = edits.find((result) => result.status === 409);
  error(stale, 409, "revision_conflict");
  assert.deepEqual(Object.keys(stale.body.error).sort(), ["code", "message", "request_id"]);
  assert.ok(!stale.raw.includes(winner.revision) && !stale.raw.includes(startEdit.revision));
  assert.deepEqual(status(await byId(scoped, apiKey, editOwner, editId), 200, "Memory"), winner);
  error(await patchEdit({ text: "forbidden overwrite", if_revision: startEdit.revision }, apiKey, otherUser), 404, "not_found");
  error(await patchEdit({ text: "forbidden overwrite", if_revision: startEdit.revision }, workspaceBKey), 404, "not_found");
  error(await patchEdit({ text: "forbidden unguarded overwrite" }, apiKey, otherUser), 404, "not_found");
  error(await patchEdit({ text: "forbidden unguarded overwrite" }, workspaceBKey), 404, "not_found");
  error(await patchEdit({ text: "unauthenticated unguarded overwrite" }, ""), 401, "unauthenticated");

  const unconditional = status(await patchEdit({ text: winner.text }), 200, "Memory");
  assert.notEqual(unconditional.revision, winner.revision, "Every successful edit invalidates its old token.");
  error(await patchEdit({ text: "stale after unconditional", if_revision: winner.revision }), 409, "revision_conflict");
  const edited = status(await patchEdit({ text: unconditional.text, if_revision: unconditional.revision }), 200, "Memory");
  assert.notEqual(edited.revision, unconditional.revision);
  const racingPatches = [{ text: "unguardedracea" }, { text: "unguardedraceb" }];
  const racingResults = (await raceEdits(racingPatches)).map((reply) => status(reply, 200, "Memory"));
  assert.deepEqual(racingResults.map(({ text }) => text), racingPatches.map(({ text }) => text));
  const raceLast = status(await byId(scoped, apiKey, editOwner, editId), 200, "Memory");
  const raceFirst = racingResults.find(({ revision }) => revision !== raceLast.revision);
  assert.ok(raceFirst && racingResults.some(({ revision }) => revision === raceLast.revision));

  const lostPatch = { text: "syntheticlostunguardededit" };
  await behindEditBarrier(1, async (wait) => {
    const payload = JSON.stringify(lostPatch);
    const url = `${service}${endpoint}/${editId}?${new URLSearchParams({ user_id: editOwner })}`;
    const abandoned = socketRequest(url, { method: "PATCH", headers: {
      authorization: `Bearer ${apiKey}`, "content-type": "application/json", "content-length": Buffer.byteLength(payload),
    } });
    abandoned.on("error", () => {});
    try {
      abandoned.end(payload);
      await wait();
    } finally {
      abandoned.destroy();
    }
  });
  let lostEdit;
  await until(async () => {
    const current = status(await byId(scoped, apiKey, editOwner, editId), 200, "Memory");
    if (current.text !== lostPatch.text) return false;
    lostEdit = current;
    return true;
  }, "commit of the unguarded edit whose response was lost");

  assert.deepEqual(status(await add(scoped, apiKey, editOwner, "edit-race", "revisionbaseline", {}, reference), 201, "Receipt"), editSeed);
  const readEditEvents = async () => (await database.query(`
    SELECT sequence::text, operation, principal_id, occurred_at, effects FROM lucid_memory.withdrawal_audit_events
    WHERE workspace_id = $1 AND user_id = $2 ORDER BY sequence
  `, [workspace, editOwner])).rows;
  const patchEvent = (sequence, previous, result) => ({
    sequence, operation: "memory.patched", principal_id: "legacy", occurred_at: new Date(result.updated_at),
    effects: [[editId, previous.revision, result.revision]],
  });
  const editEvents = await readEditEvents();
  assert.deepEqual(editEvents, [
    { sequence: "1", operation: "memory.created", principal_id: "legacy", occurred_at: new Date(editSeed.created_at),
      effects: [[editId, editId]] },
    patchEvent("2", startEdit, winner),
    patchEvent("3", winner, unconditional),
    patchEvent("4", unconditional, edited),
    patchEvent("5", edited, raceFirst),
    patchEvent("6", raceFirst, raceLast),
    patchEvent("7", raceLast, lostEdit),
  ]);
  const { rows: foreignEditEvents } = await database.query(`
    SELECT sequence FROM lucid_memory.withdrawal_audit_events
    WHERE (workspace_id <> $1 OR user_id <> $2) AND effects @> $3::jsonb
  `, [workspace, editOwner, JSON.stringify([[editId]])]);
  assert.deepEqual(foreignEditEvents, []);
  reportRevision("one concurrent conditional edit won and scoped conflicts preserved state");
  console.log("Mutation audit verified: unguarded contenders recorded distinct ordered revisions.");

  const historyOwner = "fixture-e03-history";
  const originalMetadata = { keeper: "synthetic-history-metadata" };
  const historySeed = status(await add(scoped, apiKey, historyOwner, "history-fixture", "historyseed", originalMetadata), 201, "Receipt");
  const historyId = historySeed.id;
  const liveHistory = () => byId(scoped, apiKey, historyOwner, historyId);
  const patchHistory = (body) => byId(scoped, apiKey, historyOwner, historyId, "PATCH", body);
  const inspectHistory = async () => status(await historyOf(scoped, apiKey, historyOwner, historyId), 200, "PreviousResult");
  const snapshotOf = (record) => ({ revision: record.revision, text: record.text, metadata: record.metadata, updated_at: record.updated_at });
  const seedState = status(await liveHistory(), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: seedState.revision, previous: null });
  for (const invalid of [{ text: "unlocked opt in", retain_previous: true },
    { if_revision: seedState.revision, retain_previous: true },
    { text: "bad retain flag", if_revision: seedState.revision, retain_previous: "true" }]) {
    error(await patchHistory(invalid), 400, "validation_error");
  }
  const ordinary = status(await patchHistory({ text: "historyordinary" }), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: ordinary.revision, previous: null });
  const retained = status(await patchHistory({ text: "historyone", metadata: { mark: 1 },
    if_revision: ordinary.revision, retain_previous: true }), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: retained.revision, previous: snapshotOf(ordinary) });
  const latest = status(await patchHistory({ text: "historytwo", metadata: { mark: 2 },
    if_revision: retained.revision, retain_previous: true }), 200, "Memory");
  const kept = { current_revision: latest.revision, previous: snapshotOf(retained) };
  assert.deepEqual(await inspectHistory(), kept);
  error(await patchHistory({ text: "stale history", if_revision: retained.revision, retain_previous: true }), 409, "revision_conflict");
  assert.deepEqual(await inspectHistory(), kept);
  error(await historyOf(scoped, apiKey, otherUser, historyId), 404, "not_found");
  error(await historyOf(scoped, workspaceBKey, historyOwner, historyId), 404, "not_found");
  assert.deepEqual(status(await search(scoped, apiKey, historyOwner, "historyone"), 200, "SearchResult").items, []);
  assert.deepEqual(status(await search(scoped, apiKey, historyOwner, "historyone", undefined, undefined, true), 200, "SearchResult"),
    { items: [], explanation: describe(false) });
  const publicCurrent = status(await liveHistory(), 200, "Memory");
  assert.equal(publicCurrent.text, "historytwo");
  assert.ok(Object.keys(publicCurrent).every((key) => !key.startsWith("previous")), "History stays out of ordinary reads.");

  const clearedHistoryState = status(await patchHistory({ text: "historycleared", retain_previous: false }), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: clearedHistoryState.revision, previous: null });
  const historyFinal = status(await patchHistory({ text: "historyretained", if_revision: clearedHistoryState.revision,
    retain_previous: true }), 200, "Memory");
  assert.deepEqual(await inspectHistory(), { current_revision: historyFinal.revision, previous: snapshotOf(clearedHistoryState) });

  const extendedOwner = "fixture-extended-history";
  const extendedText = "syntheticextendedseed";
  const revisionClient = createMemoryClient({ baseUrl: scoped, apiKey });
  const seedEvidence = ["Fixture.Evidence-1", "Fixture.Evidence-2"];
  const baseInput = { userId: extendedOwner, text: extendedText, sourceRef: "Fixture.Original-Source" };
  const extendedInput = { ...baseInput, evidenceRefs: seedEvidence };
  const extendedOptions = { idempotencyKey: "extended-history" };
  const [extendedSeed, matchingReceipt] = await Promise.all([
    revisionClient.add(extendedInput, extendedOptions), revisionClient.add(extendedInput, extendedOptions),
  ]);
  assert.deepEqual(matchingReceipt, extendedSeed);
  assert.deepEqual(Object.keys(extendedSeed).sort(), ["createdAt", "id"]);
  for (const changed of [baseInput, { ...baseInput, evidenceRefs: [...seedEvidence].reverse() },
    { ...baseInput, evidenceRefs: ["Fixture.Changed"] }]) {
    await assert.rejects(revisionClient.add(changed, extendedOptions), { status: 409, code: "idempotency_conflict" });
  }
  const extendedId = extendedSeed.id;
  const extendedScope = { userId: extendedOwner, id: extendedId };
  assert.deepEqual((await revisionClient.list({ userId: extendedOwner })).items.map((item) => item.evidenceRefs), [seedEvidence]);
  const qualified = await revisionClient.search({ userId: extendedOwner, query: extendedText, sourceRef: baseInput.sourceRef });
  assert.deepEqual(qualified.items.map((item) => item.evidenceRefs), [seedEvidence]);
  assert.deepEqual((await revisionClient.search({ userId: extendedOwner, query: extendedText, sourceRef: seedEvidence[0] })).items, []);
  assert.deepEqual((await revisionClient.search({ userId: extendedOwner, query: "Evidence" })).items, []);
  await assert.rejects(revisionClient.get({ ...extendedScope, userId: otherUser }), { status: 404, code: "not_found" });
  error(await byId(scoped, workspaceBKey, extendedOwner, extendedId), 404, "not_found");
  error(await byId(scoped, workspaceBKey, extendedOwner, extendedId, "PATCH",
    { if_revision: extendedId, evidence_refs: ["Fixture.CrossScope"] }), 404, "not_found");
  const fixed = "2090-03-01T00:01:02.345Z";
  await database.query("UPDATE lucid_memory.memories SET updated_at=$2 WHERE id=$1", [extendedId, fixed]);
  let extendedLive = await revisionClient.get(extendedScope);
  assert.deepEqual(await revisionClient.history(extendedScope), { currentRevision: extendedLive.revision, items: [] });
  const committedVersions = [];
  for (let index = 1; index <= 6; index += 1) {
    const { revision, text, metadata, updatedAt, evidenceRefs } = extendedLive;
    const reason = index % 2 ? { changeReason: "Synthetic correction " + index } : {};
    committedVersions.unshift({ revision, text, metadata, updatedAt, evidenceRefs, ...reason });
    extendedLive = await revisionClient.update({ ...extendedScope, patch: {
      text: "syntheticextended" + index, metadata: { index, nullable: null }, ifRevision: revision, retainHistory: true,
      evidenceRefs: ["Fixture.Edition-" + index], ...reason,
    } });
  }
  const editCandidate = { ...extendedScope, patch: {
    text: "syntheticextendedrace", ifRevision: extendedLive.revision, retainHistory: true,
  } };
  const editReasons = ["Synthetic correction from editor A", "Synthetic correction from editor B"];
  const raceEvidence = [["Fixture.Editor-A"], ["Fixture.Editor-B"]];
  const competingHistoryEdits = await Promise.allSettled(editReasons.map((changeReason, index) =>
    revisionClient.update({ ...editCandidate, patch: { ...editCandidate.patch, changeReason, evidenceRefs: raceEvidence[index] } })));
  const winnerIndex = competingHistoryEdits.findIndex(({ status }) => status === "fulfilled");
  const winnerResult = competingHistoryEdits[winnerIndex];
  const loserResult = competingHistoryEdits.find(({ status }) => status === "rejected");
  assert.ok(winnerResult && loserResult);
  assert.equal(loserResult.reason.code, "revision_conflict");
  const { revision, text, metadata, updatedAt, evidenceRefs } = extendedLive;
  committedVersions.unshift({ revision, text, metadata, updatedAt, evidenceRefs, changeReason: editReasons[winnerIndex] });
  assert.deepEqual(winnerResult.value.evidenceRefs, raceEvidence[winnerIndex]);
  const expectedExtended = { currentRevision: winnerResult.value.revision, items: committedVersions.slice(0, 5) };
  const inspectExtended = (client = revisionClient) => client.history(extendedScope);
  assert.deepEqual(await inspectExtended(), expectedExtended);
  assert.ok(expectedExtended.items.every((item) => item.updatedAt === fixed), "Commit order is independent of tied timestamps.");
  const { changeReason, ...immediate } = expectedExtended.items[0];
  assert.equal(changeReason, editReasons[winnerIndex]);
  assert.deepEqual((await revisionClient.previous(extendedScope)).previous, immediate);
  assert.equal(Object.hasOwn(await revisionClient.get(extendedScope), "changeReason"), false);
  error(await byId(scoped, apiKey, extendedOwner, extendedId, "PATCH", {
    text: "reason without history", change_reason: "Rejected correction",
  }), 400, "validation_error");
  await assert.rejects(database.query(
    "UPDATE lucid_memory.memory_revisions SET change_reason = $2 WHERE memory_id = $1", [extendedId, "é".repeat(257)],
  ), { code: "23514", constraint: "memory_revision_reason_bounded" });
  const tooManyRefs = Array.from({ length: 9 }, (_, index) => "Fixture.OverCap-" + index);
  await assert.rejects(database.query("UPDATE lucid_memory.memories SET evidence_refs = $2 WHERE id = $1",
    [extendedId, tooManyRefs]), { code: "23514", constraint: "memory_evidence_refs_bounded" });
  await assert.rejects(database.query("UPDATE lucid_memory.memory_revisions SET evidence_refs = $2 WHERE memory_id = $1",
    [extendedId, tooManyRefs]), { code: "23514", constraint: "memory_revision_evidence_refs_bounded" });
  assert.deepEqual(await inspectExtended(), expectedExtended);
  assert.deepEqual((await revisionClient.get(extendedScope)).evidenceRefs, raceEvidence[winnerIndex]);
  assert.deepEqual((await revisionClient.search({ userId: extendedOwner, query: expectedExtended.items[0].text })).items, []);
  await assert.rejects(revisionClient.history({ ...extendedScope, userId: otherUser }), { status: 404, code: "not_found" });
  error(await revisionsOf(scoped, workspaceBKey, extendedOwner, extendedId), 404, "not_found");
  const { rows: [storage] } = await database.query(`
    SELECT array_agg(revision ORDER BY position DESC) AS revisions
    FROM lucid_memory.memory_revisions WHERE workspace_id=$1 AND user_id=$2 AND memory_id=$3
  `, [workspace, extendedOwner, extendedId]);
  assert.deepEqual(storage.revisions, expectedExtended.items.map(({ revision }) => revision));
  const { rows: [legacyStorage] } = await database.query(`
    SELECT count(*)::int AS columns FROM information_schema.columns
    WHERE table_schema='lucid_memory' AND table_name='memories' AND
      (left(column_name, 9) = 'previous_' OR column_name = 'older_versions')
  `);
  assert.equal(legacyStorage.columns, 0);
  console.log("Revision history verified: five predecessors in commit order with tied timestamps, one concurrent winner, and scoped reads.");

  const pagingUser = "fixture-pages";
  const tiedText = "synthetictie";
  const pageReceipts = await Promise.all(["page-a", "page-b", "page-c"].map(async (key) =>
    status(await add(service, apiKey, pagingUser, key, tiedText), 201, "Receipt")));
  await database.query("UPDATE lucid_memory.memories SET created_at = $3 WHERE workspace_id = $1 AND user_id = $2",
    [workspace, pagingUser, "2026-01-02T03:04:05.678Z"]);
  const order = pageReceipts.map((record) => record.id).sort().reverse();
  const page1 = status(await listing(service, apiKey, pagingUser, 1), 200, "ListResult");
  assert.deepEqual(page1.items.map((item) => item.id), order.slice(0, 1));
  assert.ok(page1.next_cursor);
  assert.deepEqual(status(await listing(service, apiKey, pagingUser, 2, page1.next_cursor), 200, "ListResult").items.map((item) => item.id),
    order.slice(1));
  assert.deepEqual(status(await search(service, apiKey, pagingUser, tiedText, 2), 200, "SearchResult").items.map((item) => item.id), order.slice(0, 2));
  error(await listing(scoped, apiKey, otherUser, 1, page1.next_cursor), 400, "invalid_cursor");
  error(await listing(scoped, workspaceBKey, pagingUser, 1, page1.next_cursor), 400, "invalid_cursor");
  error(await listing(service, apiKey, pagingUser, 1, page1.next_cursor + "x"), 400, "invalid_cursor");
  report("stable timestamp ties, FTS ties and scope-bound cursors");
  await proveDefaultPageSize({ service, database, apiKey, workspace });

  const continuationOwner = "fixture-page-continuation";
  const continuationText = "Synthetic pagination fixture";
  const timestamps = ["2026-01-02T03:04:05.679Z", "2026-01-02T03:04:05.678Z", "2026-01-02T03:04:05.677Z"];
  const continuationIds = (await Promise.all(Array.from({ length: 7 }, (_, index) =>
    add(service, apiKey, continuationOwner, `continuation-${index}`, continuationText)
      .then((result) => status(result, 201, "Receipt").id)))).sort();
  // UUIDs deliberately increase in older timestamp buckets to distinguish the two cursor keys.
  const [a, b, c, d, e, f, g] = continuationIds;
  const expectedPages = [[c, b, a], [f, e, d], [g]].flatMap((ids, bucket) =>
    ids.map((id) => [id, timestamps[bucket]]));
  const neighboringIds = await Promise.all([
    add(scoped, apiKey, otherUser, "continuation-neighbor", continuationText),
    add(scoped, workspaceBKey, continuationOwner, "continuation-neighbor", continuationText),
  ]).then((results) => results.map((result) => status(result, 201, "Receipt").id));
  const positions = [...expectedPages, ...neighboringIds.map((id) => [id, timestamps[0]])];
  const positioned = await database.query(`UPDATE lucid_memory.memories AS memories SET created_at = fixture.created_at
    FROM unnest($1::uuid[], $2::timestamptz[]) AS fixture(id, created_at) WHERE memories.id = fixture.id`,
  [positions.map(([id]) => id), positions.map(([, createdAt]) => createdAt)]);
  assert.equal(positioned.rowCount, positions.length, "Position every pagination fixture record");
  status(await byId(service, apiKey, continuationOwner, e, "DELETE"), 204);
  const livePositions = expectedPages.filter(([id]) => id !== e);
  const paginationCursors = [];
  async function checkedPage(limit, cursor, expected, terminal, message) {
    const { items, next_cursor: next } = status(await listing(service, apiKey, continuationOwner, limit, cursor), 200, "ListResult");
    assert.deepEqual(items.map(({ id, created_at }) => [id, created_at]), expected, message);
    assert.ok(terminal ? next === null : typeof next === "string" && next.length > 0 && next !== cursor,
      terminal ? "Terminal pagination cursor must be null" : "Pagination cursor must advance");
    if (next) paginationCursors.push(next);
    return next;
  }
  const anchor = await checkedPage(2, undefined, livePositions.slice(0, 2), false, "First pagination page preserves the newest tie");
  const middle = await checkedPage(2, anchor, livePositions.slice(2, 4), false, "Pagination must continue across the timestamp and UUID boundary");
  await checkedPage(2, middle, livePositions.slice(4), true, "Full terminal pagination page excludes the deleted row");
  status(await byId(service, apiKey, continuationOwner, b, "DELETE"), 204);

  await database.query(`
    CREATE FUNCTION lucid_memory.phase1a_receipt_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.idempotency_key IN ('concurrent-key', 'conflicting-concurrent-key', 'lost-response-key', 'drain-create-key') THEN
          PERFORM pg_advisory_xact_lock(806501, 2);
        END IF;
        RETURN NEW;
      END;
    $$;
    CREATE TRIGGER phase1a_receipt_barrier BEFORE INSERT ON lucid_memory.add_receipts
      FOR EACH ROW EXECUTE FUNCTION lucid_memory.phase1a_receipt_barrier();
  `);
  async function behindReceiptBarrier(check, actions) {
    const control = await database.connect();
    let locked = false;
    let released = false;
    try {
      await control.query("SELECT pg_advisory_lock(806501, 2)");
      locked = true;
      await actions(async (count, timeout = 2_000) => until(async () => {
        const { rows: [waiters] } = await control.query({
          text: `SELECT count(*)::integer AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND state = 'active' AND wait_event_type = 'Lock' AND wait_event = 'advisory'
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
              AND query LIKE '%INSERT INTO lucid_memory.add_receipts%'`,
          query_timeout: 250,
        });
        return waiters.count === count;
      }, check, timeout));
    } finally {
      try {
        if (locked) {
          const { rows: [result] } = await control.query({
            text: "SELECT pg_advisory_unlock(806501, 2) AS released",
            query_timeout: 250,
          });
          released = result.released;
          assert.equal(released, true, "receipt advisory barrier must unlock");
        }
      } finally {
        control.release(!released);
      }
    }
  }

  let competingCalls;
  await behindReceiptBarrier("two independent receipt transactions", async (wait) => {
    competingCalls = Promise.all([add(service, apiKey, user, "concurrent-key"), add(service, apiKey, user, "concurrent-key")]);
    void competingCalls.catch(() => {}); // Preserve the assertion path if a caller fails before the barrier opens.
    await wait(2);
  });
  const competing = await competingCalls;
  const concurrent = status(competing[0], 201, "Receipt");
  assert.deepEqual(concurrent, status(competing[1], 201, "Receipt"));
  const { rows: [dupes] } = await database.query(`SELECT
    (SELECT count(*)::integer FROM lucid_memory.add_receipts WHERE workspace_id=$1 AND user_id=$2 AND idempotency_key=$3) AS receipts,
    (SELECT count(*)::integer FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2 AND text=$4) AS memories`,
    [workspace, user, "concurrent-key", content]);
  assert.deepEqual(dupes, { receipts: 1, memories: 1 });

  const conflictingOwner = "fixture-conflicting-replay";
  const conflictingKey = "conflicting-concurrent-key";
  const payloads = ["syntheticracefirst", "syntheticracesecond"];
  const submitConflicting = (text) => add(service, apiKey, conflictingOwner, conflictingKey, text);
  const assertCreateConflict = (response) => {
    const message = error(response, 409, "idempotency_conflict");
    assert.ok(message === "The idempotency key already identifies a different request.", "create conflict has a generic message");
  };
  let conflictingCalls;
  await behindReceiptBarrier("two independent transactions sharing a key with different payloads", async (wait) => {
    conflictingCalls = Promise.all(payloads.map(submitConflicting));
    void conflictingCalls.catch(() => {});
    await wait(2);
  });
  const conflicting = await conflictingCalls;
  assert.deepEqual(conflicting.map((reply) => reply.status).sort(), [201, 409], "one successful create and one conflict");
  const winningIndex = conflicting.findIndex((reply) => reply.status === 201);
  const losingIndex = 1 - winningIndex;
  const winningReceipt = status(conflicting[winningIndex], 201, "Receipt");
  assert.ok(Object.keys(winningReceipt).sort().join(",") === "created_at,id", "the winning receipt is content-free");
  assertCreateConflict(conflicting[losingIndex]);
  async function assertConflictingReplay() {
    const replay = status(await submitConflicting(payloads[winningIndex]), 201, "Receipt");
    assert.ok(Object.keys(replay).sort().join(",") === "created_at,id" &&
      replay.id === winningReceipt.id && replay.created_at === winningReceipt.created_at, "the winning create replays its original receipt");
    assertCreateConflict(await submitConflicting(payloads[losingIndex]));
    const { items } = status(await listing(service, apiKey, conflictingOwner), 200, "ListResult");
    assert.equal(items.length, 1, "the race leaves a sole scoped memory");
    assert.ok(items[0].id === winningReceipt.id && items[0].text === payloads[winningIndex] &&
      items[0].created_at === winningReceipt.created_at, "the saved row is the winning create");
    const { rows: [persisted] } = await database.query(`
      SELECT
        (SELECT count(*)::integer FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2) AS memories,
        count(*)::integer AS receipts,
        count(*) FILTER (WHERE idempotency_key=$3 AND memory_id=$4 AND created_at=$5)::integer AS linked
      FROM lucid_memory.add_receipts WHERE workspace_id=$1 AND user_id=$2
    `, [workspace, conflictingOwner, conflictingKey, winningReceipt.id, winningReceipt.created_at]);
    assert.deepEqual(persisted, { memories: 1, receipts: 1, linked: 1 }, "one scoped memory and its original receipt");
  }
  await assertConflictingReplay();

  const rollbackText = "syntheticrollback";
  await database.query("ALTER TABLE lucid_memory.memories ADD CONSTRAINT phase1a_rollback CHECK (text <> 'syntheticrollback')");
  error(await add(service, apiKey, user, "rollback-key", rollbackText), 500, "internal_error");
  const { rows: [rollback] } = await database.query("SELECT count(*)::integer AS receipts FROM lucid_memory.add_receipts WHERE idempotency_key=$1",
    ["rollback-key"]);
  assert.equal(rollback.receipts, 0);
  assert.deepEqual(status(await search(service, apiKey, user, rollbackText), 200, "SearchResult").items, []);
  await database.query("ALTER TABLE lucid_memory.memories DROP CONSTRAINT phase1a_rollback");
  status(await add(service, apiKey, user, "rollback-key", rollbackText), 201, "Receipt");
  let lostId;
  await behindReceiptBarrier("the submitted write before losing its response", async (wait) => {
    const payload = JSON.stringify({ user_id: user, text: "syntheticlostresponse" });
    const abandoned = socketRequest(service + endpoint, { method: "POST", headers: {
      authorization: `Bearer ${apiKey}`, "idempotency-key": "lost-response-key",
      "content-type": "application/json", "content-length": Buffer.byteLength(payload),
    } });
    abandoned.on("error", () => {});
    try {
      abandoned.end(payload);
      await wait(1);
    } finally {
      abandoned.destroy();
    }
  });
  await until(async () => {
    const { rows: [record] } = await database.query(`SELECT memory_id FROM lucid_memory.add_receipts
      WHERE workspace_id=$1 AND user_id=$2 AND idempotency_key=$3`, [workspace, user, "lost-response-key"]);
    lostId = record?.memory_id;
    return Boolean(lostId);
  }, "commit of the request whose response was lost");
  report("concurrent receipt arbitration, database-triggered rollback and a lost response");

  const drainOwner = "fixture-drain-create";
  const drainKey = "drain-create-key";
  const drainText = "Synthetic in-flight create";
  const submitDrain = () => add(service, apiKey, drainOwner, drainKey, drainText);
  const draining = child;
  let drainOutput = "";
  const observeDrain = (chunk) => { drainOutput += chunk.toString(); };
  const sawDrainEvent = (event) => drainOutput.split("\n").includes(JSON.stringify({ event }));
  let submittedAt;
  let signaledAt;
  let submitted;
  let drained;
  draining.stdout.on("data", observeDrain);
  try {
    await behindReceiptBarrier("the in-flight create receipt INSERT during shutdown", async (wait) => {
      submittedAt = performance.now();
      submitted = submitDrain().catch(() => null);
      await wait(1, 1_500);
      drained = once(draining, "close", { signal: AbortSignal.timeout(5_000) });
      void drained.catch(() => {});
      signaledAt = performance.now();
      assert.equal(draining.kill("SIGTERM"), true, "signal the draining service once");
      await until(() => sawDrainEvent("service_stopping"), "the service to start draining",
        2_000 - (performance.now() - submittedAt));
      assert.equal(draining.exitCode, null, "service remains live while its create is blocked");
      assert.equal(draining.signalCode, null, "service handled SIGTERM while its create is blocked");
    });
    assert.ok(performance.now() - submittedAt < 2_500, "release the receipt barrier before the PostgreSQL lock timeout");
    assert.deepEqual(await drained, [0, null], "the draining service exits cleanly");
    assert.ok(performance.now() - signaledAt < 5_000, "the draining service exits before its soft deadline");
    assert.ok(sawDrainEvent("service_stopped"), "the draining service completed shutdown");
  } finally {
    draining.stdout.off("data", observeDrain);
  }
  const drainedReply = await submitted;
  assert.equal(drainedReply?.status, 201, "in-flight create must finish with HTTP 201 during shutdown");
  const drainedReceipt = status(drainedReply, 201, "Receipt");
  assert.deepEqual(Object.keys(drainedReceipt).sort(), ["created_at", "id"], "drained create receipt is content-free");
  async function assertDrainedCreate(message) {
    const { rows: [persisted] } = await database.query(`
      WITH scoped AS (
        SELECT id, created_at, text, deleted_at FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2
      )
      SELECT (SELECT count(*)::integer FROM scoped) AS memories, count(*)::integer AS receipts,
        count(*) FILTER (WHERE receipt.idempotency_key=$3 AND receipt.memory_id=$4 AND receipt.created_at=$5 AND EXISTS (
          SELECT 1 FROM scoped WHERE id=receipt.memory_id AND created_at=$5 AND text=$6 AND deleted_at IS NULL
        ))::integer AS linked
      FROM lucid_memory.add_receipts AS receipt WHERE workspace_id=$1 AND user_id=$2
    `, [workspace, drainOwner, drainKey, drainedReceipt.id, drainedReceipt.created_at, drainText]);
    assert.deepEqual(persisted, { memories: 1, receipts: 1, linked: 1 }, message);
  }
  await assertDrainedCreate("drained create must persist one linked record and receipt before replay");
  child = await start();
  assert.notEqual(child.pid, draining.pid, "restart the standalone service");
  status(await request(service, "/ready"), 200, "Status");
  const drainedRecord = status(await byId(service, apiKey, drainOwner, drainedReceipt.id), 200, "Memory");
  assert.ok(drainedRecord.id === drainedReceipt.id && drainedRecord.created_at === drainedReceipt.created_at &&
    drainedRecord.user_id === drainOwner && drainedRecord.text === drainText, "restart reads the exact drained record");
  const drainedReplay = status(await submitDrain(), 201, "Receipt");
  assert.ok(isDeepStrictEqual(drainedReplay, drainedReceipt), "restart replays the original drained receipt");
  await assertDrainedCreate("drained create replay must keep one linked record and receipt");
  await database.query("DROP TRIGGER phase1a_receipt_barrier ON lucid_memory.add_receipts; DROP FUNCTION lucid_memory.phase1a_receipt_barrier()");
  console.log("Create replay verified: a blocked HTTP create finished during graceful shutdown and kept its exact record and receipt after restart.");

  const forcedOwner = "fixture-forced-drain";
  const forcedKey = "forced-incomplete-create";
  const payload = JSON.stringify({ user_id: forcedOwner, text: "Synthetic incomplete create" });
  const forced = child;
  let forcedOutput = "";
  const observeForced = (chunk) => { forcedOutput += chunk.toString(); };
  const sawForcedEvent = (event) => forcedOutput.split("\n").includes(JSON.stringify({ event }));
  forced.stdout.on("data", observeForced);

  const partialCreate = socketRequest(service + endpoint, { method: "POST", headers: {
    authorization: `Bearer ${apiKey}`, "idempotency-key": forcedKey,
    "content-type": "application/json", "content-length": Buffer.byteLength(payload) + 1, expect: "100-continue",
  } });
  let socket;
  let socketClosedAt;
  let requestClosed = false;
  let acceptedHeaders = false;
  const finalStatuses = [];
  partialCreate.once("socket", (assigned) => {
    socket = assigned;
    assigned.once("close", () => { socketClosedAt = performance.now(); });
  });
  partialCreate.once("continue", () => { acceptedHeaders = true; });
  partialCreate.once("close", () => { requestClosed = true; });
  partialCreate.on("error", () => {});
  partialCreate.on("response", (response) => {
    finalStatuses.push(response.statusCode);
    response.resume();
  });

  async function assertForcedCreateAbsent(message) {
    const { rows: [persisted] } = await database.query(`
      SELECT
        (SELECT count(*)::integer FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2) AS memories,
        count(*)::integer AS receipts,
        count(*) FILTER (WHERE idempotency_key=$3)::integer AS matching
      FROM lucid_memory.add_receipts WHERE workspace_id=$1 AND user_id=$2
    `, [workspace, forcedOwner, forcedKey]);
    assert.deepEqual(persisted, { memories: 0, receipts: 0, matching: 0 }, message);
  }

  try {
    partialCreate.flushHeaders();
    await until(() => acceptedHeaders || requestClosed, "accepted headers for the incomplete create", 2_000);
    assert.ok(acceptedHeaders && socket && !socket.destroyed, "the service accepts headers on the owned active socket");
    // The JSON is complete, but the advertised trailing whitespace byte never arrives.
    assert.equal(partialCreate.write(payload), true, "the valid JSON portion is queued without backpressure");
    assert.equal(partialCreate.writableEnded, false, "the active request body remains unfinished before shutdown");
    assert.equal(socketClosedAt, undefined);
    assert.deepEqual(finalStatuses, []);

    const closed = once(forced, "close", { signal: AbortSignal.timeout(8_500) });
    void closed.catch(() => {});
    const signaledAt = performance.now();
    assert.equal(forced.kill("SIGTERM"), true, "signal the forced-drain service once");
    await until(() => sawForcedEvent("service_stopping"), "the forced drain to start", 2_000);
    assert.equal(forced.exitCode, null, "the incomplete request keeps the service in its drain window");
    assert.equal(socketClosedAt, undefined, "the active socket is not closed as an idle connection");
    await until(() => socketClosedAt !== undefined, "the soft shutdown deadline to close the owned active socket", 8_000);
    const socketDelay = socketClosedAt - signaledAt;
    assert.ok(socketDelay >= 4_750 && socketDelay < 7_000,
      "the owned socket closes at the forced drain deadline before the hard exit limit");
    assert.deepEqual(finalStatuses, [], "no final response is sent for the incomplete create");
    assert.deepEqual(await closed, [1, null], "forced drain exits with status 1 after closing the incomplete create");
    const exitDelay = performance.now() - signaledAt;
    assert.ok(exitDelay < 7_000, "the forced drain completes before the hard exit limit");
    assert.ok(sawForcedEvent("service_stopped"), "forced drain completes ordinary cleanup before exit");
    assert.equal(sawForcedEvent("service_shutdown_failed"), false);
    await assertForcedCreateAbsent("forced drain leaves no scoped record or receipt");
    console.log(`Forced drain timing: socket ${Math.round(socketDelay)} ms, process exit ${Math.round(exitDelay)} ms after SIGTERM.`);
  } finally {
    forced.stdout.off("data", observeForced);
    partialCreate.destroy();
    await until(() => requestClosed, "the owned incomplete client request to close", 2_000);
  }
  child = await start();
  assert.notEqual(child.pid, forced.pid, "restart the standalone service after forced drain");
  status(await request(service, "/ready"), 200, "Status");
  assert.deepEqual(status(await listing(service, apiKey, forcedOwner), 200, "ListResult").items, [],
    "the restarted service exposes no record for the incomplete create");
  await assertForcedCreateAbsent("restart confirms zero scoped records and receipts after forced drain");
  console.log("Forced drain verified: the incomplete HTTP create closed before the hard limit with no record or receipt, and restart was ready.");

  status(await byId(service, apiKey, user, first.id, "DELETE"), 204);
  const tombstoneSql = `SELECT text IS NULL AND metadata IS NULL AND search_vector IS NULL AS cleared,
    deleted_at FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2 AND id=$3`;
  const { rows: [tombstone] } = await database.query(tombstoneSql, [workspace, user, first.id]);
  assert.ok(tombstone.cleared);
  assert.ok(tombstone.deleted_at);
  status(await byId(service, apiKey, user, first.id, "DELETE"), 204);
  assert.deepEqual((await database.query(tombstoneSql, [workspace, user, first.id])).rows[0], tombstone);
  error(await byId(service, apiKey, user, first.id), 404, "not_found");
  error(await byId(service, apiKey, user, first.id, "PATCH", { text: replacement }), 404, "not_found");
  assert.deepEqual(status(await search(service, apiKey, user, replacement), 200, "SearchResult").items, []);
  assert.ok(status(await listing(service, apiKey, user), 200, "ListResult").items.every((item) => item.id !== first.id));
  report("content-free deletion and idempotent tombstone");

  const interrupted = once(child, "close");
  child.kill("SIGKILL");
  assert.equal((await interrupted)[1], "SIGKILL");
  const oldPid = child.pid;
  child = await start();
  assert.notEqual(child.pid, oldPid);
  status(await request(service, "/ready"), 200, "Status");
  assert.equal(status(await byId(service, apiKey, user, concurrent.id), 200, "Memory").id, concurrent.id);
  assert.deepEqual(status(await add(service, apiKey, user, "concurrent-key", content, {}), 201, "Receipt"), concurrent);
  await assertConflictingReplay();
  console.log("Create replay verified: concurrent different-payload creates left one linked row and receipt through restart.");
  const recoveredCreate = status(await add(service, apiKey, user, "lost-response-key", "syntheticlostresponse"), 201, "Receipt");
  assert.equal(recoveredCreate.id, lostId);
  const { rows: recoveredAudit } = await database.query(`
    SELECT event.principal_id, event.occurred_at, event.effects
    FROM lucid_memory.withdrawal_audit_events AS event
    WHERE workspace_id = $1 AND user_id = $2 AND operation = 'memory.created'
      AND effects = jsonb_build_array(jsonb_build_array($3::text, $3::text))
  `, [workspace, user, lostId]);
  assert.deepEqual(recoveredAudit,
    [{ principal_id: "legacy", occurred_at: new Date(recoveredCreate.created_at), effects: [[lostId, lostId]] }]);
  assert.deepEqual(status(await add(service, apiKey, user, "fixture-key", content, { z: [1, 2], a: true }), 201, "Receipt"), first);
  error(await byId(service, apiKey, user, first.id), 404, "not_found");
  assert.deepEqual(status(await listing(service, apiKey, pagingUser, 2, page1.next_cursor), 200, "ListResult").items.map((item) => item.id), order.slice(1));
  report("process interruption, retained data, replay and stable cursor after restart");
  error(await byId(service, apiKey, continuationOwner, b), 404, "not_found");
  const resumed = await checkedPage(2, anchor, livePositions.slice(2, 4), false, "Deleted pagination anchor resumes after restart");
  await checkedPage(2, resumed, livePositions.slice(4), true, "Full terminal page stays stable after restart");
  const resized = await checkedPage(3, anchor, livePositions.slice(2, 5), false, "Resumed pagination accepts a larger page size");
  await checkedPage(1, resized, livePositions.slice(5), true, "Resized pagination reaches the same terminal record");
  console.log("Pagination verified: HTTP traversed fixed timestamp ties and a deleted cursor anchor across restart.");
  await assertUnicodeRoundTrip();
  console.log("Unicode persistence verified: exact owner scope, text, metadata keys and original receipts survived restart.");

  assert.deepEqual(status(await byId(service, apiKey, editOwner, editId), 200, "Memory"), lostEdit);
  error(await byId(service, apiKey, editOwner, editId, "PATCH",
    { text: unconditional.text, if_revision: unconditional.revision }), 409, "revision_conflict");
  assert.deepEqual(await readEditEvents(), editEvents, "Retry with the original guard after restart adds no event.");
  const reissued = status(await byId(service, apiKey, editOwner, editId, "PATCH", lostPatch), 200, "Memory");
  assert.equal(reissued.text, lostEdit.text);
  assert.notEqual(reissued.revision, lostEdit.revision);
  const reissuedEvents = [...editEvents, patchEvent("8", lostEdit, reissued)];
  assert.deepEqual(await readEditEvents(), reissuedEvents, "Reissuing an unguarded edit after restart adds one event.");
  status(await byId(service, apiKey, editOwner, editId, "DELETE"), 204);
  const { rows: [clearedEdit] } = await database.query(`
    SELECT edit_revision, deleted_at FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2 AND id = $3
  `, [workspace, editOwner, editId]);
  assert.equal(clearedEdit.edit_revision, null);
  assert.ok(clearedEdit.deleted_at instanceof Date);
  const deletedEvents = [...reissuedEvents, {
    sequence: "9", operation: "memory.deleted", principal_id: "legacy", occurred_at: clearedEdit.deleted_at,
    effects: [[editId, reissued.revision]],
  }];
  assert.deepEqual(await readEditEvents(), deletedEvents, "The direct DELETE adds one event for the last live revision.");
  error(await byId(service, apiKey, editOwner, editId, "PATCH", { text: "late edit", if_revision: reissued.revision }), 404, "not_found");
  error(await byId(service, apiKey, editOwner, editId, "PATCH", lostPatch), 404, "not_found");
  assert.deepEqual(await readEditEvents(), deletedEvents, "A tombstone cannot append an edit event.");
  await assert.rejects(database.query("UPDATE lucid_memory.memories SET edit_revision=$2 WHERE id=$1", [editId, reissued.revision]),
    (failure) => failure.code === "23514" && failure.constraint === "deleted_memory_has_no_edit_revision",
    "Migration 003 rejects an edit revision on a tombstone");
  reportRevision("service restart kept the edit token and deletion scrubbed it");

  const retainedHistory = status(await historyOf(service, apiKey, historyOwner, historyId), 200, "PreviousResult");
  assert.deepEqual(retainedHistory, { current_revision: historyFinal.revision, previous: snapshotOf(clearedHistoryState) });

  // This restarted service shuts down gracefully so its timeout path is included in V8 coverage.
  const lockEdit = { text: "historyafterlock", if_revision: historyFinal.revision, retain_previous: true };
  const writeThroughService = () => byId(service, apiKey, historyOwner, historyId, "PATCH", lockEdit);
  const historyLock = await database.connect();
  try {
    await historyLock.query("BEGIN");
    const locked = await historyLock.query(`
      SELECT id FROM lucid_memory.memories WHERE workspace_id = $1 AND user_id = $2 AND id = $3 FOR UPDATE
    `, [workspace, historyOwner, historyId]);
    assert.equal(locked.rowCount, 1, "the fixture's saved history row is locked");
    const reply = await writeThroughService();
    assert.equal(reply.status, 503, "Mutation proof 55P03 guarded write");
    assert.equal(error(reply, 503, "unavailable"), "The service is unavailable.");
    console.log("Mutation checkpoint 55P03 guarded write");
    assert.deepEqual(Object.keys(reply.body), ["error"]);
    assert.deepEqual(Object.keys(reply.body.error).sort(), ["code", "message", "request_id"]);
  } finally {
    await historyLock.query("ROLLBACK").catch((failure) => {
      historyLock.release(true);
      throw failure;
    });
    historyLock.release();
  }
  assert.deepEqual(status(await byId(service, apiKey, historyOwner, historyId), 200, "Memory"), historyFinal);
  assert.deepEqual(status(await historyOf(service, apiKey, historyOwner, historyId), 200, "PreviousResult"), retainedHistory);
  const retried = status(await writeThroughService(), 200, "Memory");
  assert.equal(retried.id, historyFinal.id);
  assert.equal(retried.created_at, historyFinal.created_at);
  assert.equal(retried.text, lockEdit.text);
  assert.deepEqual(retried.metadata, historyFinal.metadata);
  assert.notEqual(retried.revision, historyFinal.revision);
  assert.deepEqual(status(await historyOf(service, apiKey, historyOwner, historyId), 200, "PreviousResult"),
    { current_revision: retried.revision, previous: snapshotOf(historyFinal) });

  await database.query(`
    CREATE FUNCTION lucid_memory.fixture_reject_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic rejected history edit' USING ERRCODE = '55P02'; END $$;
    CREATE TRIGGER fixture_reject_history AFTER UPDATE ON lucid_memory.memories
      FOR EACH ROW WHEN (NEW.text = 'historyrollback') EXECUTE FUNCTION lucid_memory.fixture_reject_history();
  `);
  try {
    const beforeRollback = status(await revisionsOf(service, apiKey, historyOwner, historyId), 200, "RevisionHistoryResult");
    const rejected = await byId(service, apiKey, historyOwner, historyId, "PATCH", {
      text: "historyrollback", if_revision: retried.revision, retain_history: true, change_reason: "Rejected correction reason",
      evidence_refs: ["Fixture.Rejected-Evidence"],
    });
    assert.equal(rejected.status, 500, "Mutation proof 55P02 guarded write");
    error(rejected, 500, "internal_error");
    console.log("Mutation checkpoint 55P02 guarded write");
    assert.deepEqual(status(await historyOf(service, apiKey, historyOwner, historyId), 200, "PreviousResult"),
      { current_revision: retried.revision, previous: snapshotOf(historyFinal) });
    assert.deepEqual(status(await revisionsOf(service, apiKey, historyOwner, historyId), 200, "RevisionHistoryResult"), beforeRollback);
    assert.deepEqual(status(await byId(service, apiKey, historyOwner, historyId), 200, "Memory"), retried);
  } finally {
    await database.query("DROP TRIGGER fixture_reject_history ON lucid_memory.memories; DROP FUNCTION lucid_memory.fixture_reject_history()");
  }

  reportHistory("opted-in edits kept one scoped predecessor and stale and failed writes left it unchanged");

  await database.query(`
    CREATE FUNCTION lucid_memory.fixture_suppress_retained_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RETURN NULL; END $$;
    CREATE TRIGGER fixture_suppress_retained_insert BEFORE INSERT ON lucid_memory.memory_revisions
      FOR EACH ROW WHEN (NEW.memory_id = '${historyId}') EXECUTE FUNCTION lucid_memory.fixture_suppress_retained_write();
    CREATE TRIGGER fixture_suppress_prune BEFORE DELETE ON lucid_memory.memory_revisions
      FOR EACH ROW WHEN (OLD.memory_id = '${historyId}') EXECUTE FUNCTION lucid_memory.fixture_suppress_retained_write();
  `);
  try {
    const before = status(await revisionsOf(service, apiKey, historyOwner, historyId), 200, "RevisionHistoryResult");
    const auditRows = () => database.query(`
      SELECT sequence, event_hash FROM lucid_memory.withdrawal_audit_events
      WHERE workspace_id=$1 AND user_id=$2 ORDER BY sequence
    `, [workspace, historyOwner]).then(({ rows }) => rows);
    const audit = await auditRows();
    const assertUnchanged = async () => {
      assert.deepEqual(status(await byId(service, apiKey, historyOwner, historyId), 200, "Memory"), retried);
      assert.deepEqual(status(await revisionsOf(service, apiKey, historyOwner, historyId), 200, "RevisionHistoryResult"), before);
      assert.deepEqual(await auditRows(), audit);
    };
    error(await byId(service, apiKey, historyOwner, historyId, "PATCH", {
      text: "synthetic suppressed snapshot", if_revision: retried.revision, retain_history: true,
    }), 500, "internal_error");
    await assertUnchanged();
    error(await byId(service, apiKey, historyOwner, historyId, "PATCH", { text: "synthetic suppressed prune" }), 500, "internal_error");
    error(await byId(service, apiKey, historyOwner, historyId, "DELETE"), 500, "internal_error");
    await assertUnchanged();
  } finally {
    await database.query(`
      DROP TRIGGER fixture_suppress_retained_insert ON lucid_memory.memory_revisions;
      DROP TRIGGER fixture_suppress_prune ON lucid_memory.memory_revisions;
      DROP FUNCTION lucid_memory.fixture_suppress_retained_write();
    `);
  }

  status(await byId(service, apiKey, historyOwner, historyId, "DELETE"), 204);
  status(await byId(service, apiKey, historyOwner, historyId, "DELETE"), 204);
  const { rows: [scrubbed] } = await database.query(`
    SELECT ${noRetainedRevisions} AS clean
    FROM lucid_memory.memories WHERE id = $1
  `, [historyId]);
  assert.equal(scrubbed.clean, true);
  assert.deepEqual(status(await add(service, apiKey, historyOwner, "history-fixture", "historyseed", originalMetadata), 201, "Receipt"), historySeed);
  error(await historyOf(service, apiKey, historyOwner, historyId), 404, "not_found");
  reportHistory("service restart preserved the predecessor and deletion and replay kept history scrubbed");

  const restartedRevisionClient = createMemoryClient({ baseUrl: service, apiKey });
  assert.deepEqual(await inspectExtended(restartedRevisionClient), expectedExtended);
  assert.ok(logs.every((entry) => !entry.includes("Synthetic correction")));
  const reduced = await restartedRevisionClient.update({ ...extendedScope, patch: {
    evidenceRefs: [], ifRevision: expectedExtended.currentRevision, retainPrevious: true,
  } });
  assert.equal(Object.hasOwn(reduced, "evidenceRefs"), false);
  assert.equal(reduced.sourceRef, baseInput.sourceRef);
  const onlyPrevious = await inspectExtended(restartedRevisionClient);
  assert.equal(onlyPrevious.currentRevision, reduced.revision);
  assert.deepEqual(onlyPrevious.items.map((item) => item.revision), [expectedExtended.currentRevision]);
  assert.equal(onlyPrevious.items[0].changeReason, undefined);
  assert.deepEqual(onlyPrevious.items[0].evidenceRefs, raceEvidence[winnerIndex]);
  const restored = await restartedRevisionClient.update({ ...extendedScope, patch: {
    text: onlyPrevious.items[0].text, ifRevision: reduced.revision, retainHistory: true, evidenceRefs: ["Fixture.Reattested"],
  } });
  assert.equal((await inspectExtended(restartedRevisionClient)).items.length, 2);
  const clearedExtended = await restartedRevisionClient.update({ ...extendedScope, patch: { text: "syntheticordinary" } });
  assert.equal(Object.hasOwn(clearedExtended, "evidenceRefs"), false);
  assert.deepEqual(await inspectExtended(restartedRevisionClient), { currentRevision: clearedExtended.revision, items: [] });
  await restartedRevisionClient.update({ ...extendedScope, patch: {
    text: restored.text, ifRevision: clearedExtended.revision, retainHistory: true, evidenceRefs: ["Fixture.Prior-To-Delete"],
  } });
  const beforeDelete = await restartedRevisionClient.get(extendedScope);
  await restartedRevisionClient.update({ ...extendedScope, patch: {
    text: "syntheticbeforedelete", ifRevision: beforeDelete.revision, retainHistory: true, changeReason: "Final synthetic correction",
    evidenceRefs: ["Fixture.Current-To-Delete"],
  } });
  assert.equal((await inspectExtended(restartedRevisionClient)).items.length, 2);
  await restartedRevisionClient.delete(extendedScope);
  await assert.rejects(inspectExtended(restartedRevisionClient), { status: 404, code: "not_found" });
  const { rows: [extendedTombstone] } = await database.query(`
    SELECT deleted_at IS NOT NULL AND evidence_refs IS NULL AND ${noRetainedRevisions} AS clean
    FROM lucid_memory.memories WHERE id=$1
  `, [extendedId]);
  assert.equal(extendedTombstone.clean, true);
  assert.deepEqual(await restartedRevisionClient.add(extendedInput, extendedOptions), extendedSeed);
  await assert.rejects(restartedRevisionClient.get(extendedScope), { status: 404, code: "not_found" });
  assert.deepEqual((await restartedRevisionClient.list({ userId: extendedOwner })).items, []);
  assert.ok(logs.every((entry) => !entry.includes("Fixture.Evidence-1") && !entry.includes("Fixture.Rejected-Evidence")));
  console.log("Provenance verified: references survived restart on their revisions, deletion scrubbed them, and replay returned only the receipt.");
  await assert.rejects(inspectExtended(restartedRevisionClient), { status: 404, code: "not_found" });
  console.log("Revision history verified: restart, single-predecessor compatibility, ordinary reset, deletion and original receipt replay.");

  for (const [first, proof] of [
    ["edit", "PATCH-first overlap committed the guarded edit before a content-free deletion with original replay."],
    ["delete", "DELETE-first overlap rejected the waiting guarded edit and kept the content-free tombstone and receipt."],
  ]) {
    const race = await prepareGuardedDelete({ database, workspace, base: scoped, key: apiKey, owner: "fixture-guarded-delete-" + first });
    const lastLive = race.assertResponses(first, await race.overlap(first));
    await race.assertDeleted(lastLive);
    console.log("Guarded delete verified: " + proof);
  }

  const { rows: [applied] } = await database.query("SELECT checksum FROM lucid_memory.schema_migrations WHERE version=1");
  await database.query("UPDATE lucid_memory.schema_migrations SET checksum='fixture-checksum-mismatch' WHERE version=1");
  await readinessStatus(503, "readiness to detect the incompatible checksum");
  await database.query("UPDATE lucid_memory.schema_migrations SET checksum=$1 WHERE version=1", [applied.checksum]);
  await readinessStatus(200, "readiness to recover after repairing the checksum");
  const { rows: [ahead] } = await database.query(`
    INSERT INTO lucid_memory.schema_migrations (version, checksum)
    SELECT max(version) + 1, 'fixture-incompatible' FROM lucid_memory.schema_migrations RETURNING version
  `);
  await readinessStatus(503, "readiness to detect the future schema revision");
  error(await listing(service, apiKey, user), 503, "unavailable");
  await runCommand("status", 1, '"status":"incompatible"');
  await runCommand("migrate", 1, "Migration failed");
  await database.query("DELETE FROM lucid_memory.schema_migrations WHERE version=$1", [ahead.version]);
  await database.query(`CREATE ROLE phase1a_read_only;
    GRANT USAGE ON SCHEMA lucid_memory TO phase1a_read_only;
    GRANT SELECT ON ALL TABLES IN SCHEMA lucid_memory TO phase1a_read_only`);
  const roleUrl = new URL(connectionString);
  roleUrl.searchParams.set("options", "-c role=phase1a_read_only");
  await runCommand("status", 1, '"status":"unavailable"', { ...adminEnv, MEMORY_DATABASE_URL: roleUrl.toString() });
  await readinessStatus(200, "readiness to recover after removing the future schema revision");

  const interruptedOwner = "fixture-backend-loss";
  const interruptedKey = "backend-loss-create-key";
  const interruptedText = "Synthetic interrupted create";
  const submitInterrupted = () => add(service, apiKey, interruptedOwner, interruptedKey, interruptedText);
  await database.query(`
    CREATE FUNCTION lucid_memory.phase1a_backend_loss_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM lucid_memory.add_receipts WHERE workspace_id = NEW.workspace_id
          AND user_id = NEW.user_id AND memory_id = NEW.id AND idempotency_key = 'backend-loss-create-key') THEN
          RAISE EXCEPTION 'lost-backend fixture requires a staged receipt';
        END IF;
        PERFORM pg_advisory_xact_lock(806501, 4);
        RETURN NEW;
      END;
    $$;
    CREATE TRIGGER phase1a_backend_loss_barrier AFTER INSERT ON lucid_memory.memories
      FOR EACH ROW WHEN (NEW.user_id = 'fixture-backend-loss')
      EXECUTE FUNCTION lucid_memory.phase1a_backend_loss_barrier();
  `);
  let terminatedCreate;
  let unavailableCreate;
  try {
    const observer = await database.connect();
    let locked = false;
    let released = false;
    try {
      const { rows: [lock] } = await observer.query({
        text: "SELECT pg_try_advisory_lock(806501, 4) AS acquired",
        query_timeout: 250,
      });
      locked = lock.acquired;
      assert.equal(locked, true, "acquire the backend loss advisory barrier");
      terminatedCreate = submitInterrupted().catch(() => null);
      await until(async () => {
        const { rows } = await observer.query({
          text: `WITH blocked AS MATERIALIZED (
            SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND state = 'active'
              AND wait_event_type = 'Lock' AND wait_event = 'advisory'
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
              AND regexp_replace(query, '^[[:space:]]+', '') LIKE 'INSERT INTO lucid_memory.memories%'
          ) SELECT pg_terminate_backend(pid, 500) AS terminated
            FROM blocked WHERE (SELECT count(*) FROM blocked) = 1`,
          query_timeout: 700,
        });
        return rows[0]?.terminated === true;
      }, "termination of the sole backend blocked after staging a synthetic create", 1_300);
      console.log("Backend loss observation: PostgreSQL terminated the blocked create connection.");
    } finally {
      try {
        if (locked) {
          const { rows: [result] } = await observer.query({
            text: "SELECT pg_advisory_unlock(806501, 4) AS released",
            query_timeout: 250,
          });
          released = result.released;
          assert.equal(released, true, "backend loss advisory barrier must unlock");
        }
      } finally {
        observer.release(!released);
      }
    }
  } finally {
    unavailableCreate = await terminatedCreate;
    await database.query(`DROP TRIGGER phase1a_backend_loss_barrier ON lucid_memory.memories;
      DROP FUNCTION lucid_memory.phase1a_backend_loss_barrier()`);
  }
  assert.equal(unavailableCreate?.status ?? 0, 503, "interrupted create must return HTTP 503");
  assert.equal(error(unavailableCreate, 503, "unavailable"), "The service is unavailable.");
  assert.deepEqual(Object.keys(unavailableCreate.body), ["error"]);
  assert.deepEqual(Object.keys(unavailableCreate.body.error).sort(), ["code", "message", "request_id"]);
  status(await request(service, "/health"), 200, "Status");
  error(await request(service, "/ready"), 503, "unavailable");
  await readinessStatus(200, "the same service to revalidate after backend termination");
  assert.equal(child.exitCode, null, "the standalone process stays alive after backend loss");
  assert.equal(child.signalCode, null, "backend loss does not signal the standalone process");

  const readInterruptedState = async ({ id = null, created_at = null } = {}) => {
    const { rows: [state] } = await database.query(`
      WITH scoped AS (
        SELECT id, created_at, text, deleted_at FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2
      )
      SELECT (SELECT count(*)::integer FROM scoped) AS memories, count(*)::integer AS receipts,
        count(*) FILTER (WHERE receipt.idempotency_key=$3 AND receipt.memory_id=$4 AND receipt.created_at=$5 AND EXISTS (
          SELECT 1 FROM scoped WHERE id=receipt.memory_id AND created_at=$5 AND text=$6 AND deleted_at IS NULL
        ))::integer AS linked
      FROM lucid_memory.add_receipts AS receipt WHERE workspace_id=$1 AND user_id=$2
    `, [workspace, interruptedOwner, interruptedKey, id, created_at, interruptedText]);
    return state;
  };
  assert.deepEqual(await readInterruptedState(), { memories: 0, receipts: 0, linked: 0 },
    "backend loss rolls back both the staged memory and receipt");
  const recoveredReceipt = status(await submitInterrupted(), 201, "Receipt");
  assert.deepEqual(Object.keys(recoveredReceipt).sort(), ["created_at", "id"], "recovered create receipt is content-free");
  const recoveredRecord = status(await byId(service, apiKey, interruptedOwner, recoveredReceipt.id), 200, "Memory");
  assert.ok(recoveredRecord.id === recoveredReceipt.id && recoveredRecord.user_id === interruptedOwner &&
    recoveredRecord.created_at === recoveredReceipt.created_at && recoveredRecord.text === interruptedText,
    "same-key recovery reads the exact new record");
  assert.ok(isDeepStrictEqual(status(await submitInterrupted(), 201, "Receipt"), recoveredReceipt),
    "same-key recovery replays its original receipt");
  assert.deepEqual(await readInterruptedState(recoveredReceipt), { memories: 1, receipts: 1, linked: 1 },
    "same-key recovery leaves one linked memory and receipt");
  console.log("Create replay verified: a terminated PostgreSQL backend rolled back a staged create and the same service recovered one receipt.");

  const readOnlyOwner = "fixture-read-only-readiness";
  const readOnlyKey = "fixture-read-only-recovery";
  const readOnlyText = "Synthetic writable recovery";
  await database.query(`
    CREATE ROLE phase1a_runtime_grants;
    GRANT USAGE ON SCHEMA lucid_memory TO phase1a_runtime_grants;
    GRANT SELECT ON lucid_memory.schema_migrations TO phase1a_runtime_grants;
    GRANT SELECT, INSERT, UPDATE ON lucid_memory.memories TO phase1a_runtime_grants;
    GRANT SELECT, INSERT, UPDATE, DELETE ON lucid_memory.memory_revisions TO phase1a_runtime_grants;
    GRANT SELECT, INSERT ON lucid_memory.add_receipts TO phase1a_runtime_grants;
    GRANT SELECT, INSERT ON lucid_memory.consolidation_decisions TO phase1a_runtime_grants;
    GRANT SELECT, INSERT ON lucid_memory.retention_batches TO phase1a_runtime_grants;
    GRANT SELECT, INSERT ON lucid_memory.evidence_withdrawals TO phase1a_runtime_grants;
    GRANT SELECT, INSERT ON lucid_memory.withdrawal_audit_events TO phase1a_runtime_grants;
    GRANT SELECT, INSERT, UPDATE ON lucid_memory.history_holds TO phase1a_runtime_grants;
    GRANT SELECT, INSERT ON lucid_memory.history_hold_receipts TO phase1a_runtime_grants;
    GRANT SELECT, INSERT ON lucid_memory.memory_erase_receipts TO phase1a_runtime_grants;
    GRANT SELECT, INSERT ON lucid_memory.history_prune_receipts TO phase1a_runtime_grants;
    GRANT SELECT, INSERT ON lucid_memory.assistant_keys, lucid_memory.assistant_receipts TO phase1a_runtime_grants;
    GRANT INSERT ON lucid_memory.lexical_recall_receipts TO phase1a_runtime_grants;
    REVOKE EXECUTE ON FUNCTION lucid_memory.valid_history_prune_audit_effects(jsonb) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION lucid_memory.valid_history_prune_audit_effects(jsonb) TO phase1a_runtime_grants;
    REVOKE EXECUTE ON FUNCTION lucid_memory.valid_retention_audit_effects(jsonb) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION lucid_memory.valid_retention_audit_effects(jsonb) TO phase1a_runtime_grants;
  `);
  const writableUrl = new URL(connectionString);
  writableUrl.searchParams.set("options", "-c role=phase1a_runtime_grants");
  const readOnlyUrl = new URL(writableUrl);
  readOnlyUrl.searchParams.set("options", "-c role=phase1a_runtime_grants -c default_transaction_read_only=on");
  const readOnlyEnv = { ...adminEnv, MEMORY_DATABASE_URL: readOnlyUrl.href };
  const observer = new pg.Client({ connectionString: readOnlyUrl.href, connectionTimeoutMillis: 1_000, statement_timeout: 1_500 });
  observer.on("error", () => {});
  try {
    await observer.connect();
    const { rows: [witness] } = await observer.query(`
      SELECT current_user AS role, current_setting('transaction_read_only') AS mode,
             has_schema_privilege('lucid_memory', 'USAGE') AND
             has_table_privilege('lucid_memory.schema_migrations', 'SELECT') AND
             has_table_privilege('lucid_memory.memories', 'SELECT') AND
             has_table_privilege('lucid_memory.memories', 'INSERT') AND
             has_table_privilege('lucid_memory.memories', 'UPDATE') AND
             has_table_privilege('lucid_memory.memory_revisions', 'SELECT') AND
             has_table_privilege('lucid_memory.memory_revisions', 'INSERT') AND
             has_table_privilege('lucid_memory.memory_revisions', 'UPDATE') AND
             has_table_privilege('lucid_memory.memory_revisions', 'DELETE') AND
             has_table_privilege('lucid_memory.add_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.add_receipts', 'INSERT') AND
             has_table_privilege('lucid_memory.consolidation_decisions', 'SELECT') AND
             has_table_privilege('lucid_memory.consolidation_decisions', 'INSERT') AND
             has_table_privilege('lucid_memory.retention_batches', 'SELECT') AND
             has_table_privilege('lucid_memory.retention_batches', 'INSERT') AND
             has_table_privilege('lucid_memory.evidence_withdrawals', 'SELECT') AND
             has_table_privilege('lucid_memory.evidence_withdrawals', 'INSERT') AND
             has_table_privilege('lucid_memory.withdrawal_audit_events', 'SELECT') AND
             has_table_privilege('lucid_memory.withdrawal_audit_events', 'INSERT') AND
             has_table_privilege('lucid_memory.history_holds', 'SELECT') AND
             has_table_privilege('lucid_memory.history_holds', 'INSERT') AND
             has_table_privilege('lucid_memory.history_holds', 'UPDATE') AND
             has_table_privilege('lucid_memory.history_hold_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.history_hold_receipts', 'INSERT') AND
             has_table_privilege('lucid_memory.memory_erase_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.memory_erase_receipts', 'INSERT') AND
             has_table_privilege('lucid_memory.history_prune_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.history_prune_receipts', 'INSERT') AND
             has_table_privilege('lucid_memory.assistant_keys', 'SELECT') AND
             has_table_privilege('lucid_memory.assistant_keys', 'INSERT') AND
             has_table_privilege('lucid_memory.assistant_receipts', 'SELECT') AND
             has_table_privilege('lucid_memory.assistant_receipts', 'INSERT') AND
             has_table_privilege('lucid_memory.lexical_recall_receipts', 'INSERT') AND
             NOT has_table_privilege('lucid_memory.lexical_recall_receipts', 'SELECT,UPDATE,DELETE,TRUNCATE') AND
             has_function_privilege('lucid_memory.valid_history_prune_audit_effects(jsonb)', 'EXECUTE') AND
             has_function_privilege('lucid_memory.valid_retention_audit_effects(jsonb)', 'EXECUTE') AND
             NOT has_table_privilege('lucid_memory.withdrawal_audit_events', 'UPDATE,DELETE,TRUNCATE') AS has_grants
    `);
    assert.deepEqual(witness, { role: "phase1a_runtime_grants", mode: "on", has_grants: true });
  } finally {
    await observer.end();
  }
  console.log("Read-only fixture observed: PostgreSQL read-only transactions with all required runtime grants.");
  const restartWith = async (environment) => {
    await stopStandalone(child);
    child = await start(environment);
  };
  await restartWith(readOnlyEnv);
  status(await request(service, "/health"), 200, "Status");
  const readiness = await request(service, "/ready");
  assert.equal(readiness.status, 503, "read-only PostgreSQL sessions must report unavailable");
  const assertUnavailable = (reply) => {
    assert.equal(error(reply, 503, "unavailable"), "The service is unavailable.");
    assert.deepEqual(Object.keys(reply.body), ["error"]);
    assert.deepEqual(Object.keys(reply.body.error).sort(), ["code", "message", "request_id"]);
  };
  assertUnavailable(readiness);
  assertUnavailable(await listing(service, apiKey, readOnlyOwner));
  const submitReadOnly = () => add(service, apiKey, readOnlyOwner, readOnlyKey, readOnlyText);
  assertUnavailable(await submitReadOnly());
  await runCommand("status", 1, '"status":"unavailable"', readOnlyEnv);

  const readOnlyCounts = async (receipt) => {
    const { rows: [counts] } = await database.query(`
      WITH scoped AS (
        SELECT id, created_at, text, deleted_at FROM lucid_memory.memories WHERE workspace_id=$1 AND user_id=$2
      )
      SELECT (SELECT count(*)::integer FROM scoped) AS memories, count(*)::integer AS receipts,
        count(*) FILTER (WHERE receipt.idempotency_key=$3 AND receipt.memory_id=$4 AND receipt.created_at=$5 AND EXISTS (
          SELECT 1 FROM scoped WHERE id=receipt.memory_id AND created_at=$5 AND text=$6 AND deleted_at IS NULL
        ))::integer AS linked
      FROM lucid_memory.add_receipts AS receipt WHERE workspace_id=$1 AND user_id=$2
    `, [workspace, readOnlyOwner, readOnlyKey, receipt?.id ?? null, receipt?.created_at ?? null, readOnlyText]);
    return counts;
  };
  assert.deepEqual(await readOnlyCounts(), { memories: 0, receipts: 0, linked: 0 });
  const writableEnv = { ...adminEnv, MEMORY_DATABASE_URL: writableUrl.href, MEMORY_LEXICAL_RECALL_RECEIPTS: "true" };
  await restartWith(writableEnv);
  status(await request(service, "/ready"), 200, "Status");
  const restartedClient = createMemoryClient({ baseUrl: service, apiKey });
  assert.deepEqual(await restartedClient.decideConsolidation(decisionReplay.approve), decisionReplay.receipt);
  assert.deepEqual(await restartedClient.decideConsolidation(decisionReplay.rejected), decisionReplay.rejectedReceipt);
  await decisionReplay.assertAuditReplay();
  console.log("Consolidation decision verified: the content-free approval receipt replayed through the restarted standalone service.");
  await database.query("REVOKE DELETE ON lucid_memory.memory_revisions FROM phase1a_runtime_grants");
  await readinessStatus(503, "background validation to detect revoked retained revision deletion grant");
  await database.query("GRANT DELETE ON lucid_memory.memory_revisions TO phase1a_runtime_grants");
  await readinessStatus(200, "the restricted service to revalidate after restoring retained revision grants");

  await database.query("REVOKE INSERT ON lucid_memory.consolidation_decisions FROM phase1a_runtime_grants");
  await runCommand("status", 1, '"status":"unavailable"', writableEnv);
  await database.query("GRANT INSERT ON lucid_memory.consolidation_decisions TO phase1a_runtime_grants");
  await runCommand("status", 0, '"status":"ready"', writableEnv);
  await readinessStatus(200, "the restricted service to revalidate after restoring consolidation decision grants");
  assert.deepEqual(await restartedClient.applyRetention(retentionReplay.approval), retentionReplay.receipt);
  await retentionReplay.assertAuditReplay();
  await database.query("REVOKE INSERT ON lucid_memory.retention_batches FROM phase1a_runtime_grants");
  await runCommand("status", 1, '"status":"unavailable"', writableEnv);
  await database.query("GRANT INSERT ON lucid_memory.retention_batches TO phase1a_runtime_grants");
  await runCommand("status", 0, '"status":"ready"', writableEnv);
  await readinessStatus(200, "the restricted service to revalidate after restoring retention batch grants");
  await database.query("REVOKE EXECUTE ON FUNCTION lucid_memory.valid_retention_audit_effects(jsonb) FROM phase1a_runtime_grants");
  await runCommand("status", 1, '"status":"unavailable"', writableEnv);
  await database.query("GRANT EXECUTE ON FUNCTION lucid_memory.valid_retention_audit_effects(jsonb) TO phase1a_runtime_grants");
  await runCommand("status", 0, '"status":"ready"', writableEnv);
  await readinessStatus(200, "the restricted service to revalidate after restoring the retention validator grant");
  for (const [table, privilege] of [
    ["history_holds", "UPDATE"], ["history_hold_receipts", "INSERT"], ["history_prune_receipts", "INSERT"],
    ["memory_erase_receipts", "INSERT"],
  ]) {
    await database.query(`REVOKE ${privilege} ON lucid_memory.${table} FROM phase1a_runtime_grants`);
    await runCommand("status", 1, '"status":"unavailable"', writableEnv);
    await database.query(`GRANT ${privilege} ON lucid_memory.${table} TO phase1a_runtime_grants`);
    await runCommand("status", 0, '"status":"ready"', writableEnv);
  }
  await readinessStatus(200, "the restricted service to revalidate after restoring receipt grants");

  // The runtime can only insert receipts. Inspect them through the separate operator connection.
  const restrictedSearch = () => search(service, apiKey, pagingUser, tiedText, 2);
  const recallRows = async () => (await database.query(`
    SELECT request_id, workspace_id, user_id, principal_id, revision_ids, occurred_at::text
    FROM lucid_memory.lexical_recall_receipts
  `)).rows;
  const verifiedRecall = async (prior) => {
    const response = await restrictedSearch();
    const { items } = status(response, 200, "SearchResult");
    // The tied records are unedited, so their initial revision IDs follow the known page order.
    const revisions = order.slice(0, 2);
    assert.deepEqual(items.map(({ revision }) => revision), revisions);
    const rows = await recallRows();
    assert.equal(rows.length, prior.length + 1);
    const receipt = rows.find((row) => row.request_id === response.requestId);
    assert.ok(receipt?.occurred_at && Number.isFinite(Date.parse(receipt.occurred_at)));
    const { occurred_at, ...identity } = receipt;
    assert.deepEqual(identity, {
      request_id: response.requestId, workspace_id: workspace, user_id: pagingUser,
      principal_id: "legacy", revision_ids: revisions,
    });
    assert.deepEqual(rows.filter((row) => row.request_id !== response.requestId), prior);
    return receipt;
  };
  const firstRecall = await verifiedRecall([]);
  await database.query("REVOKE INSERT ON lucid_memory.lexical_recall_receipts FROM phase1a_runtime_grants");
  await runCommand("status", 1, '"status":"unavailable"', writableEnv);
  await readinessStatus(503, "background validation to detect the revoked recall receipt grant");
  const failedRecall = await restrictedSearch();
  assertUnavailable(failedRecall);
  assert.deepEqual(await recallRows(), [firstRecall]);
  await database.query("GRANT INSERT ON lucid_memory.lexical_recall_receipts TO phase1a_runtime_grants");
  await runCommand("status", 0, '"status":"ready"', writableEnv);
  await readinessStatus(200, "the restricted service to revalidate after restoring the recall receipt grant");
  const retriedRecall = await verifiedRecall([firstRecall]);
  assert.equal(new Set([firstRecall.request_id, failedRecall.requestId, retriedRecall.request_id]).size, 3);
  console.log("Lexical recall verified: insert-only access committed ordered receipts before and after grant recovery.");

  await database.query("REVOKE EXECUTE ON FUNCTION lucid_memory.valid_history_prune_audit_effects(jsonb) FROM phase1a_runtime_grants");
  await runCommand("status", 1, '"status":"unavailable"', writableEnv);
  await readinessStatus(503, "the restricted service to observe the revoked history pruning validator grant");
  await database.query("GRANT EXECUTE ON FUNCTION lucid_memory.valid_history_prune_audit_effects(jsonb) TO phase1a_runtime_grants");
  await runCommand("status", 0, '"status":"ready"', writableEnv);
  await readinessStatus(200, "the restricted service to revalidate after restoring the history pruning validator grant");
  const restrictedOwner = "fixture-retention-restricted-role";
  assert.deepEqual(await restartedClient.pruneHistory({
    userId: restrictedOwner, idempotencyKey: "restricted-prune",
  }), { prunedCount: 0 });
  assert.deepEqual(await restartedClient.setHistoryHold({
    userId: restrictedOwner, held: true, idempotencyKey: "restricted-set",
  }), { held: true });
  assert.deepEqual(await restartedClient.setHistoryHold({
    userId: restrictedOwner, held: false, idempotencyKey: "restricted-release",
  }), { held: false });
  const restrictedRecord = await restartedClient.add({ userId: restrictedOwner, text: "Synthetic restricted retention" });
  assert.deepEqual(await restartedClient.applyRetention({
    userId: restrictedOwner, createdThrough: restrictedRecord.createdAt,
    items: [{ id: restrictedRecord.id, revision: restrictedRecord.id }],
  }), { deletedIds: [restrictedRecord.id] });
  console.log("Retention audit grants verified: denying and restoring validator EXECUTE changed readiness and explicit grants allowed a new batch.");
  console.log("Retention apply verified: durable receipt replay and least-privilege readiness survived standalone restart.");
  assert.deepEqual(await restartedClient.applyEvidenceWithdrawal(withdrawalReplay.approval), withdrawalReplay.receipt);
  assert.deepEqual(await withdrawalReplay.readAttribution(), withdrawalReplay.firstAttribution);
  assert.deepEqual(await restartedClient.add(withdrawalReplay.withdrawnInput, withdrawalReplay.addOptions), withdrawalReplay.removed);
  await withdrawalReplay.assertAuditReplay();
  const legacyWithdrawalScope = { userId: "fixture-legacy-withdrawal-principal", evidenceRef: "Fixture.Unused.Legacy" };
  const legacyPreview = await restartedClient.previewEvidenceWithdrawal(legacyWithdrawalScope);
  assert.deepEqual(await restartedClient.applyEvidenceWithdrawal({
    ...legacyWithdrawalScope, reviewToken: legacyPreview.reviewToken, items: [],
  }), { deletedIds: [], keptIds: [] });
  assert.deepEqual((await database.query(`
    SELECT principal_id, actor FROM lucid_memory.evidence_withdrawals WHERE workspace_id = $1 AND user_id = $2
  `, [workspace, legacyWithdrawalScope.userId])).rows, [{ principal_id: "legacy", actor: null }]);
  await database.query("REVOKE INSERT ON lucid_memory.evidence_withdrawals FROM phase1a_runtime_grants");
  await runCommand("status", 1, '"status":"unavailable"', writableEnv);
  await readinessStatus(503, "background validation to detect revoked withdrawal grants without a write");
  assertUnavailable(await listing(service, apiKey, readOnlyOwner));
  await database.query("GRANT INSERT ON lucid_memory.evidence_withdrawals TO phase1a_runtime_grants");
  await runCommand("status", 0, '"status":"ready"', writableEnv);
  await readinessStatus(200, "the restricted service to revalidate after restoring withdrawal grants");
  await database.query("REVOKE INSERT ON lucid_memory.withdrawal_audit_events FROM phase1a_runtime_grants");
  await runCommand("status", 1, '"status":"unavailable"', writableEnv);
  await readinessStatus(503, "background validation to detect revoked audit grants without a write");
  await database.query("GRANT INSERT ON lucid_memory.withdrawal_audit_events TO phase1a_runtime_grants");
  await runCommand("status", 0, '"status":"ready"', writableEnv);
  await readinessStatus(200, "the restricted service to revalidate after restoring audit grants");
  await database.query("REVOKE SELECT ON lucid_memory.memories FROM phase1a_runtime_grants");
  status(await request(service, "/ready"), 200, "Status");
  assertUnavailable(await listing(service, apiKey, readOnlyOwner));
  assertUnavailable(await request(service, "/ready"));
  await database.query("GRANT SELECT ON lucid_memory.memories TO phase1a_runtime_grants");
  await readinessStatus(200, "the restricted service to revalidate after an actual memory query failed");
  console.log("Readiness monitor verified: detected unused grant drift without a write, invalidated on a failed read, and recovered on the same listener.");
  console.log("Evidence withdrawal verified: durable receipt replay and least-privilege readiness survived standalone restart.");
  const writableReceipt = status(await submitReadOnly(), 201, "Receipt");
  assert.deepEqual(Object.keys(writableReceipt).sort(), ["created_at", "id"]);
  const writableRecord = status(await byId(service, apiKey, readOnlyOwner, writableReceipt.id), 200, "Memory");
  assert.ok(writableRecord.id === writableReceipt.id && writableRecord.user_id === readOnlyOwner &&
    writableRecord.created_at === writableReceipt.created_at && writableRecord.text === readOnlyText);
  assert.ok(isDeepStrictEqual(status(await submitReadOnly(), 201, "Receipt"), writableReceipt));
  assert.deepEqual(await readOnlyCounts(writableReceipt), { memories: 1, receipts: 1, linked: 1 });
  console.log("Readiness verified: read-only PostgreSQL stayed unavailable with write grants and recovered one linked receipt after reconnection.");
  await restartWith(adminEnv);

  const bootQuery = "SELECT pg_postmaster_start_time() AS started";
  const databaseBoot = (await database.query(bootQuery)).rows[0].started;
  const installed = process.env.LUCID_TEST_SDK_ARTIFACTS;
  sandboxDocker("stop", "--time", "1", container);
  status(await request(service, "/health"), 200, "Status");
  await readinessStatus(503, "readiness to detect the PostgreSQL outage");
  if (installed) await exerciseExportUnavailable(installed, service, apiKey);
  await runCommand("status", 1, '"status":"unavailable"');
  await stopStandalone(child);
  child = await start();
  status(await request(service, "/health"), 200, "Status");
  error(await request(service, "/ready"), 503, "unavailable");
  error(await listing(service, apiKey, user), 503, "unavailable");
  sandboxDocker("start", container);
  assert.equal(sandboxDocker("port", container, "5432/tcp"), mapping);
  await until(async () => (await request(service, "/ready")).status === 200, "readiness after database recovery");
  assert.equal(status(await byId(service, apiKey, user, concurrent.id), 200, "Memory").id, concurrent.id);
  assert.ok((await database.query(bootQuery)).rows[0].started > databaseBoot);
  if (installed) {
    paginationCursors.push(...await exerciseInstalledSdks(installed, service, apiKey, {
      userId: continuationOwner, positions: livePositions.filter(([id]) => id !== b),
    }));
    await exerciseScopedExport(installed, scoped, apiKey, workspaceBKey, async (userId, count) => {
      await database.query(`
        INSERT INTO lucid_memory.memories (workspace_id, user_id, id, text, metadata, created_at, updated_at)
        SELECT $1, $2, gen_random_uuid(), 'Synthetic E07 capacity fixture', '{}'::jsonb,
          transaction_timestamp(), transaction_timestamp()
        FROM generate_series(1, $3)
      `, [workspace, userId, count]);
    });
  }
  const checked = (origin) => async (path, options, expected, schema) =>
    status(await request(origin, path, options), expected, schema);
  const evaluationPrivate = await exerciseLexicalEvaluation({
    call: checked(scoped), ownerCall: checked(service), key: apiKey, otherWorkspaceKey: workspaceBKey,
    postgres: version.version.split(" ")[0],
    async corpusSize() {
      const { rows: [counts] } = await database.query(`
        SELECT count(*)::integer AS rows, count(*) FILTER (WHERE deleted_at IS NULL)::integer AS live_rows
        FROM lucid_memory.memories
      `);
      return counts;
    },
    async setCreated(id, userId, createdAt) {
      const update = await database.query(
        "UPDATE lucid_memory.memories SET created_at=$1 WHERE workspace_id=$2 AND user_id=$3 AND id=$4",
        [createdAt, workspace, userId, id]);
      assert.equal(update.rowCount, 1, "Set one evaluation fixture timestamp");
    },
  });
  await exerciseSemanticEvaluation({ fixture, service, adminEnv, database, apiKey, workspace, workspaceBKey, installed, logs });
  const browserReplayPrivate = [];
  if (runBrowser) {
    const { exerciseBrowser } = await import("./browser-demo.mjs");
    if (installed) await exerciseExamples(installed, service, apiKey);
    const restartFrom = child.pid;
    await exerciseBrowser({
      origin: service, key: apiKey, secrets: [dbPassword, connectionString, cursorSecret],
      async assertBrowserCreate({ sourceRef, createKey, receipt }) {
        const { rows: [persisted] } = await database.query(`
          WITH matching AS (
            SELECT id FROM lucid_memory.memories
            WHERE workspace_id=$1 AND user_id=$2 AND source_ref=$3
          )
          SELECT (SELECT count(*)::integer FROM matching) AS memories, count(*)::integer AS receipts,
            count(*) FILTER (WHERE idempotency_key=$4 AND memory_id=$5 AND created_at=$6)::integer AS linked
          FROM lucid_memory.add_receipts JOIN matching ON matching.id=memory_id
          WHERE workspace_id=$1 AND user_id=$2
        `, [workspace, "demo-mira", sourceRef, createKey, receipt.id, receipt.created_at]);
        assert.deepEqual(persisted, { memories: 1, receipts: 1, linked: 1 },
          "browser create must have one scoped memory and original receipt");
        browserReplayPrivate.push(createKey);
      },
      async stopMemory() {
        const closed = once(child, "close");
        child.kill("SIGTERM");
        assert.equal((await closed)[0], 0);
      },
      async startMemory() {
        child = await start();
        assert.notEqual(child.pid, restartFrom);
        await until(async () => (await request(service, "/ready")).status === 200, "readiness after browser-triggered restart");
      },
    });
  }
  await proveBffReceiptRecovery({ service, database, apiKey, workspace });
  const beforeRotation = status(await byId(service, apiKey, drainOwner, drainedReceipt.id), 200, "Memory");
  const originalPage = status(await listing(service, apiKey, pagingUser, 2, page1.next_cursor), 200, "ListResult");
  assert.deepEqual(originalPage.items.map(({ id }) => id), order.slice(1));
  assert.equal(originalPage.next_cursor, null);
  const databaseBeforeRotation = (await database.query(bootQuery)).rows[0].started;
  const pidBeforeRotation = child.pid;
  const replacementBearer = randomBytes(32).toString("hex");
  await restartWith({ ...adminEnv, MEMORY_API_KEY: replacementBearer });
  assert.notEqual(child.pid, pidBeforeRotation, "Bearer rotation starts a new standalone process.");
  status(await request(service, "/ready"), 200, "Status");
  assert.deepEqual((await database.query(bootQuery)).rows[0].started, databaseBeforeRotation,
    "Bearer rotation reuses the existing PostgreSQL process.");

  const retiredRead = await byId(service, apiKey, drainOwner, drainedReceipt.id);
  assert.equal(retiredRead.status, 401, "Retired bearer must be refused after restart.");
  assert.equal(error(retiredRead, 401, "unauthenticated"), "A valid bearer credential is required.");
  error(await submitDrain(), 401, "unauthenticated");
  const afterRotation = status(await byId(service, replacementBearer, drainOwner, drainedReceipt.id), 200, "Memory");
  assert.ok(isDeepStrictEqual(afterRotation, beforeRotation), "Replacement bearer reads the exact scoped record.");
  error(await byId(service, replacementBearer, otherUser, drainedReceipt.id), 404, "not_found");
  const rotatedReplay = status(await add(service, replacementBearer, drainOwner, drainKey, drainText), 201, "Receipt");
  assert.ok(isDeepStrictEqual(rotatedReplay, drainedReceipt), "Bearer rotation keeps the original create receipt.");
  await assertDrainedCreate("Bearer rotation and replay must keep one linked record and receipt.");
  const continued = status(await listing(service, replacementBearer, pagingUser, 2, page1.next_cursor), 200, "ListResult");
  assert.ok(isDeepStrictEqual(continued, originalPage), "Bearer rotation keeps the exact old cursor continuation.");
  const credentialsDirectory = await mkdtemp(join(tmpdir(), "memory-rotation-fixture-"));
  t.after(() => rm(credentialsDirectory, { recursive: true, force: true }));
  const keysFile = join(credentialsDirectory, "credentials.json");
  const pendingKeysFile = join(credentialsDirectory, "credentials.next.json");
  const fileEnv = { ...adminEnv, MEMORY_API_KEYS_FILE: keysFile };
  delete fileEnv.MEMORY_API_KEY;
  delete fileEnv.MEMORY_WORKSPACE_ID;
  const overlapBearer = randomBytes(32).toString("hex");
  const expiredBearer = randomBytes(32).toString("hex");
  const readerBearer = randomBytes(32).toString("hex");
  const assistantBearer = randomBytes(32).toString("hex");
  const credential = (key, workspaceId = workspace, principalId = "legacy") => ({
    key_sha256: createHash("sha256").update(key).digest("hex"), workspace_id: workspaceId, principal_id: principalId,
  });
  const oldCredential = credential(replacementBearer);
  const newCredential = { ...credential(overlapBearer), role: "write" };
  const readerCredential = { ...credential(readerBearer), role: "read" };
  const assistantCredential = {
    ...credential(assistantBearer, workspace, "synthetic-review-host"),
    role: "assistant_writer", user_id: drainOwner, namespace: "synthetic-preferences",
  };
  const expiredCredential = { ...credential(expiredBearer), not_after: "2000-01-01T00:00:00Z" };
  const otherCredential = credential(workspaceBKey, "fixture-workspace-b", "synthetic-other-host");
  const privateInvalidFile = "{synthetic-private-credential-file-marker";
  async function installCredentials(contents) {
    await writeFile(pendingKeysFile, contents, { mode: 0o600 });
    await rename(pendingKeysFile, keysFile);
  }
  await installCredentials(privateInvalidFile);
  await runCommand("start", 1, "Set MEMORY_API_KEYS_FILE to an absolute path to a valid credential file.", fileEnv);
  await installCredentials(JSON.stringify([oldCredential, expiredCredential, otherCredential]));
  await restartWith(fileEnv);
  error(await byId(service, expiredBearer, drainOwner, drainedReceipt.id), 401, "unauthenticated");
  error(await byId(service, overlapBearer, drainOwner, drainedReceipt.id), 401, "unauthenticated");
  assert.ok(isDeepStrictEqual(status(await byId(service, replacementBearer, drainOwner, drainedReceipt.id), 200, "Memory"), beforeRotation));

  async function reloadCredentials(contents, event) {
    const marker = `"event":"${event}"`;
    const seen = () => logs.join("").split(marker).length;
    const previousCount = seen();
    await installCredentials(contents);
    assert.equal(child.kill("SIGHUP"), true);
    await until(() => seen() > previousCount, "expected safe credential reload result");
    assert.equal(child.exitCode, null);
    status(await request(service, "/ready"), 200, "Status");
  }

  const overlapping = [oldCredential, newCredential, expiredCredential, otherCredential, readerCredential, assistantCredential];
  const stillServing = Promise.all(Array.from({ length: 12 }, () => byId(service, replacementBearer, drainOwner, drainedReceipt.id)));
  void stillServing.catch(() => {});
  await reloadCredentials(JSON.stringify(overlapping), "credentials_reloaded");
  assert.ok((await stillServing).every((result) => result.status === 200));
  error(await byId(service, assistantBearer, drainOwner, drainedReceipt.id), 403, "forbidden");
  await reloadCredentials(JSON.stringify([{ ...assistantCredential, namespace: "Invalid" }]), "credentials_reload_failed");
  error(await add(service, assistantBearer, drainOwner, drainKey, drainText), 403, "forbidden");
  const overlappingReceipts = await Promise.all([replacementBearer, overlapBearer].map((key) =>
    add(service, key, drainOwner, drainKey, drainText)));
  assert.ok(overlappingReceipts.every((result) => isDeepStrictEqual(status(result, 201, "Receipt"), drainedReceipt)));
  error(await byId(service, workspaceBKey, drainOwner, drainedReceipt.id), 404, "not_found");
  error(await byId(service, overlapBearer, otherUser, drainedReceipt.id), 404, "not_found");
  error(await listing(service, workspaceBKey, pagingUser, 2, page1.next_cursor), 400, "invalid_cursor");
  const reader = createMemoryClient({ baseUrl: service, apiKey: readerBearer });
  const writer = createMemoryClient({ baseUrl: service, apiKey: overlapBearer });
  const administrator = createMemoryClient({ baseUrl: service, apiKey: replacementBearer });
  for (const restricted of [reader, writer]) {
    await assert.rejects(restricted.applyRetention(retentionReplay.approval), { status: 403, code: "forbidden" });
  }
  assert.deepEqual(await administrator.applyRetention(retentionReplay.approval), retentionReplay.receipt);
  await retentionReplay.assertAuditReplay();
  assert.deepEqual(status(await byId(service, readerBearer, drainOwner, drainedReceipt.id), 200, "Memory"), beforeRotation);
  error(await byId(service, readerBearer, otherUser, drainedReceipt.id), 404, "not_found");
  await assert.rejects(reader.add({ userId: drainOwner, text: drainText }, { idempotencyKey: drainKey }),
    (failure) => failure.code === "forbidden" && failure.status === 403 && !failure.retryable);
  await assert.rejects(writer.applyEvidenceWithdrawal(withdrawalReplay.approval),
    (failure) => failure.code === "forbidden" && failure.status === 403);
  const changedAssertion = { ...withdrawalReplay.approval, actor: "service:fixture-rotated-assertion" };
  assert.deepEqual(await administrator.applyEvidenceWithdrawal(changedAssertion), withdrawalReplay.receipt);
  assert.deepEqual(await writer.add(withdrawalReplay.withdrawnInput, withdrawalReplay.addOptions), withdrawalReplay.removed);
  assert.deepEqual(await withdrawalReplay.readAttribution(), withdrawalReplay.firstAttribution);
  await withdrawalReplay.assertAuditReplay();
  await assertDrainedCreate("Denied replay must preserve the original scoped record and receipt.");

  const demoted = { ...newCredential, role: "read" };
  const demotedSnapshot = [oldCredential, demoted, expiredCredential, otherCredential, readerCredential];
  await reloadCredentials(JSON.stringify(demotedSnapshot), "credentials_reloaded");
  error(await byId(service, assistantBearer, drainOwner, drainedReceipt.id), 401, "unauthenticated");
  status(await byId(service, overlapBearer, drainOwner, drainedReceipt.id), 200, "Memory");
  error(await add(service, overlapBearer, drainOwner, drainKey, drainText), 403, "forbidden");
  await reloadCredentials(JSON.stringify([{ ...newCredential, role: "synthetic-invalid-role" }]), "credentials_reload_failed");
  error(await add(service, overlapBearer, drainOwner, drainKey, drainText), 403, "forbidden");
  await reloadCredentials(JSON.stringify(overlapping), "credentials_reloaded");
  assert.deepEqual(status(await add(service, overlapBearer, drainOwner, drainKey, drainText), 201, "Receipt"), drainedReceipt);

  await reloadCredentials(privateInvalidFile, "credentials_reload_failed");
  for (const key of [replacementBearer, overlapBearer]) {
    assert.ok(isDeepStrictEqual(status(await byId(service, key, drainOwner, drainedReceipt.id), 200, "Memory"), beforeRotation));
  }
  await reloadCredentials(JSON.stringify(overlapping.slice(1)), "credentials_reloaded");
  error(await byId(service, replacementBearer, drainOwner, drainedReceipt.id), 401, "unauthenticated");
  error(await add(service, replacementBearer, drainOwner, drainKey, drainText), 401, "unauthenticated");
  assert.ok(isDeepStrictEqual(status(await listing(service, overlapBearer, pagingUser, 2, page1.next_cursor), 200, "ListResult"),
    originalPage));
  const retiredPid = child.pid;
  await restartWith(fileEnv);
  assert.notEqual(child.pid, retiredPid, "Persisted replacement is usable on a fresh start.");
  error(await byId(service, assistantBearer, drainOwner, drainedReceipt.id), 403, "forbidden");
  assert.ok(isDeepStrictEqual(status(await add(service, overlapBearer, drainOwner, drainKey, drainText), 201, "Receipt"), drainedReceipt));
  await assertDrainedCreate("File rotation, restart and replay must keep one linked record and receipt.");
  assert.deepEqual((await database.query(bootQuery)).rows[0].started, databaseBeforeRotation);
  console.log("Credential file rotation verified: overlap, reload recovery, expiry, scoped replay and revocation survived restart.");
  await stopStandalone(child);
  await proveStartupDrain(database, fileEnv, service);
  const logged = logs.join("");
  assert.ok(logged.includes("service_stopped"));
  assert.ok(logged.includes('"error_code":"unavailable"'));
  const rotationPrivate = [overlapBearer, expiredBearer, readerBearer, keysFile, privateInvalidFile, otherCredential.principal_id,
    assistantBearer, assistantCredential.principal_id, assistantCredential.namespace,
    "synthetic-invalid-role", "service:fixture-rotated-assertion",
    ...overlapping.map(({ key_sha256 }) => key_sha256)];
  for (const privateValue of [...rotationPrivate, ...evaluationPrivate, ...browserReplayPrivate, ...payloads, conflictingKey, conflictingOwner, cutoff, dateTerm, dateSource, metaKey, metaValue, metaTerm, apiKey, replacementBearer, workspaceBKey, cursorSecret, dbPassword, content, replacement, rollbackText,
    connectionString, user, reference, exactRef, variantRef, filterText, ...unicodeUsers, ...unicodeTexts, unicodeKey,
    ...unicodeUsers.map((owner) => new URLSearchParams({ user_id: owner }).toString()),
    startEdit.revision, winner.revision, edited.revision, historyId, lockEdit.text,
    "historyone", "historycleared", "historyrollback", "fixture-key", "syntheticlostresponse", page1.next_cursor,
    pagingUser, tiedText, ...order, continuationOwner, continuationText, drainOwner, drainKey, drainText, drainedReceipt.id,
    interruptedOwner, interruptedKey, interruptedText, recoveredReceipt.id,
    readOnlyOwner, readOnlyKey, readOnlyText, readOnlyUrl.href, writableUrl.href, writableReceipt.id, ...paginationCursors]) {
    assert.ok(!logged.includes(privateValue), "operational logs must omit fixture data and secrets");
  }
  console.log("Bearer rotation verified: retired key was refused and the replacement preserved the record, receipt and cursor with redacted diagnostics.");
  report("incompatible schema, dependency outage, recovery, graceful shutdown and redacted logs");
});
