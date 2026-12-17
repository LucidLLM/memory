import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { createMemoryClient, MemoryApiError } from "@lucidllm/memory";
import { createHostMemoryClient, MemoryApiError as BrowserMemoryApiError } from "@lucidllm/memory/browser";

const fixture = JSON.parse(await readFile("tests/fixtures/contracts/sdk-http.json", "utf8"));
const key = "synthetic-bearer";
const address = "https://example.test/memory-host";
const response = (status, payload, requestId = fixture.request_id, media = "application/json", raw) =>
  new Response(status === 204 ? null : raw ?? JSON.stringify(payload), { status, headers: {
    "content-type": media, "x-request-id": requestId,
  } });
const sampleId = fixture.request_id;
const user = "fixture +/青";
const receipt = { id: sampleId, created_at: "2026-01-02T03:04:05.678Z" };

function publicArgs(call, args) {
  if (call === "health" || call === "ready") return [];
  const {
    user_id: userId, idempotency_key: idempotencyKey, source_ref: sourceRef, evidence_refs: evidenceRefs,
    evidence_ref: evidenceRef, review_token: reviewToken, created_from: createdFrom, created_through: createdThrough,
    metadata_equals: metadataEquals, as_of: asOf, ...rest
  } = args;
  if (call === "get_audit_event_range") return [{ userId, startSequence: rest.start_sequence, endSequence: rest.end_sequence }];
  if (call === "erase_memory") return [{ userId, id: rest.id, ifRevision: rest.if_revision, idempotencyKey }];
  if (call === "prune_history") return [{ userId, idempotencyKey }];
  if (call === "set_history_hold") return [{ userId, held: rest.held, idempotencyKey }];
  if (call === "index_memory") return [{ userId, id: rest.id, ifRevision: rest.if_revision }];
  if (call === "preview_consolidation") return [{ userId, keepId: rest.keep_id, removeId: rest.remove_id }];
  if (call === "decide_consolidation") return [{
    userId, keepId: rest.keep_id, removeId: rest.remove_id, keepRevision: rest.keep_revision,
    removeRevision: rest.remove_revision, decision: rest.decision,
  }];
  if (call === "update") {
    const { if_revision: ifRevision, retain_previous: retainPrevious, retain_history: retainHistory, change_reason: changeReason, evidence_refs: patchEvidenceRefs, ...patch } = rest.patch;
    rest.patch = { ...patch,
      ...(ifRevision === undefined ? {} : { ifRevision }),
      ...(retainPrevious === undefined ? {} : { retainPrevious }),
      ...(retainHistory === undefined ? {} : { retainHistory }),
      ...(changeReason === undefined ? {} : { changeReason }),
      ...(patchEvidenceRefs === undefined ? {} : { evidenceRefs: patchEvidenceRefs }),
    };
  }
  return [{ userId, ...rest, ...(sourceRef === undefined ? {} : { sourceRef }),
    ...(createdFrom === undefined ? {} : { createdFrom }),
    ...(createdThrough === undefined ? {} : { createdThrough }),
    ...(asOf === undefined ? {} : { asOf }),
    ...(evidenceRef === undefined ? {} : { evidenceRef }),
    ...(reviewToken === undefined ? {} : { reviewToken }),
    ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
    ...(metadataEquals === undefined ? {} : { metadataEquals }) }, ...(idempotencyKey ? [{ idempotencyKey }] : [])];
}

test("evidence lookup validates requests and browser responses without leaking the selector into the URL", async () => {
  const { schemas } = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  let payload;
  let sent = 0;
  const sdk = createHostMemoryClient({
    basePath: "/memory-host", csrfToken: () => "fixture-csrf",
    fetch: async (url, init) => {
      assert.equal(url, "/memory-host/v1/memories/evidence/lookup");
      assert.equal(init.method, "POST");
      assert.equal(init.headers.get("authorization"), null);
      assert.equal(init.headers.get("x-memory-csrf"), "fixture-csrf");
      assert.deepEqual(JSON.parse(init.body), { user_id: user, evidence_ref: "Fixture.Revoked" });
      sent++;
      return response(200, payload);
    },
  });
  for (const { input, valid } of schemas.filter(({ schema }) => schema === "EvidenceLookupInput")) {
    if (!valid) await assert.rejects(sdk.lookupEvidence(...publicArgs("lookup_evidence", input)), { kind: "validation" });
  }
  assert.equal(sent, 0);
  for (const { input, valid } of schemas.filter(({ schema }) => schema === "EvidenceLookupPage")) {
    payload = input;
    const pending = sdk.lookupEvidence({ userId: user, evidenceRef: "Fixture.Revoked" });
    if (valid) assert.equal((await pending).nextCursor, input.next_cursor);
    else await assert.rejects(pending, { kind: "response", requestId: sampleId });
  }
});

test("evidence withdrawal validates review and receipt bindings through the browser client", async () => {
  const preview = fixture.vectors.find(({ call }) => call === "preview_evidence_withdrawal");
  const approval = fixture.vectors.find(({ call }) => call === "apply_evidence_withdrawal");
  const { schemas } = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  const previewInput = publicArgs(preview.call, preview.args)[0];
  const approvedInput = publicArgs(approval.call, approval.args)[0];
  let sent = 0;
  let vector = preview;
  let payload;
  const sdk = createHostMemoryClient({
    basePath: "/memory-host",
    csrfToken: () => "fixture-csrf",
    async fetch(url, init) {
      sent++;
      assert.equal(url, "/memory-host" + vector.request.path);
      assert.equal(init.method, "POST");
      assert.equal(init.headers.get("authorization"), null);
      assert.equal(init.headers.get("x-memory-csrf"), "fixture-csrf");
      assert.deepEqual(JSON.parse(init.body), vector.request.body);
      return response(200, payload);
    },
  });

  for (const { schema, input, valid } of schemas) {
    if (valid) continue;
    if (schema === "EvidenceWithdrawalPreviewInput") {
      await assert.rejects(sdk.previewEvidenceWithdrawal(...publicArgs(preview.call, input)), { kind: "validation" });
    }
    if (schema === "EvidenceWithdrawalApplyInput") {
      await assert.rejects(sdk.applyEvidenceWithdrawal(...publicArgs(approval.call, input)), { kind: "validation" });
    }
  }
  assert.equal(sent, 0);
  const malformedPreviews = schemas.filter(({ schema, valid }) => schema === "EvidenceWithdrawalPreview" && !valid);
  for (const invalid of malformedPreviews) {
    payload = invalid.input;
    await assert.rejects(sdk.previewEvidenceWithdrawal(previewInput), { kind: "response", requestId: sampleId });
  }
  payload = {
    ...preview.response.body,
    items: [{ ...preview.response.body.items[1], remaining_evidence_refs: [previewInput.evidenceRef] }],
  };
  await assert.rejects(sdk.previewEvidenceWithdrawal(previewInput), { kind: "response", requestId: sampleId });

  vector = approval;
  for (const invalid of [
    ...schemas.filter(({ schema, valid }) => schema === "EvidenceWithdrawalReceipt" && !valid).map(({ input }) => input),
    { ...approval.response.body, kept_ids: [] },
    { ...approval.response.body, kept_ids: ["64613621-94aa-480f-8d69-665c9a468b20"] },
  ]) {
    payload = invalid;
    await assert.rejects(sdk.applyEvidenceWithdrawal(approvedInput), { kind: "response", requestId: sampleId });
  }
  payload = approval.response.body;
  assert.deepEqual(await sdk.applyEvidenceWithdrawal(approvedInput),
    { deletedIds: payload.deleted_ids, keptIds: payload.kept_ids });
});

test("browser filtered semantic coverage validates selectors and bounded counts", async () => {
  const { args, request } = fixture.vectors.find(({ call }) => call === "filtered_semantic_index_coverage");
  const { schemas } = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  let payload;
  let sent = 0;
  const sdk = createHostMemoryClient({
    basePath: "/memory-host", csrfToken: () => "fixture-csrf",
    async fetch(url, init) {
      assert.equal(url, "/memory-host" + request.path);
      assert.equal(init.method, "POST");
      assert.equal(init.headers.get("authorization"), null);
      assert.equal(init.headers.get("x-memory-csrf"), "fixture-csrf");
      assert.deepEqual(JSON.parse(init.body), request.body);
      sent++;
      return response(200, payload);
    },
  });
  for (const { input, valid } of schemas.filter(({ schema }) => schema === "FilteredSemanticIndexCoverageInput")) {
    if (!valid) await assert.rejects(sdk.filteredSemanticIndexCoverage(...publicArgs("filtered_semantic_index_coverage", input)),
      { kind: "validation" });
  }
  assert.equal(sent, 0);
  for (const { input, valid } of schemas.filter(({ schema }) => schema === "FilteredSemanticIndexCoverage")) {
    payload = input;
    const pending = sdk.filteredSemanticIndexCoverage(...publicArgs("filtered_semantic_index_coverage", args));
    if (valid) assert.deepEqual(await pending, {
      scannedCount: input.scanned_count, matchingCount: input.matching_count,
      indexedCount: input.indexed_count, truncated: input.truncated,
    });
    else await assert.rejects(pending, { kind: "response", requestId: sampleId });
  }
});

test("browser semantic coverage binds the scoped query and validates counts", async () => {
  const { request } = fixture.vectors.find(({ call }) => call === "semantic_index_coverage");
  const contracts = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  let payload;
  let sent = 0;
  const sdk = createHostMemoryClient({
    basePath: "/memory-host",
    csrfToken: () => { throw new Error("A read needs no CSRF token."); },
    async fetch(url, init) {
      const target = new URL(url, "https://example.test");
      assert.equal(target.pathname, "/memory-host" + request.path);
      assert.deepEqual(Object.fromEntries(target.searchParams), request.query);
      assert.equal(init.method, "GET");
      assert.equal(init.headers.get("authorization"), null);
      sent++;
      return response(200, payload);
    },
  });
  await assert.rejects(sdk.semanticIndexCoverage({ userId: "" }), { kind: "validation" });
  await assert.rejects(sdk.semanticIndexCoverage({ userId: user, workspaceId: key }), { kind: "validation" });
  assert.equal(sent, 0);
  for (const { input, valid } of contracts.schemas.filter(({ schema }) => schema === "SemanticIndexCoverage")) {
    payload = input;
    const pending = sdk.semanticIndexCoverage({ userId: user });
    if (valid) {
      assert.deepEqual(await pending, {
        scannedCount: input.scanned_count, indexedCount: input.indexed_count, truncated: input.truncated,
      });
    } else {
      await assert.rejects(pending, { kind: "response", requestId: sampleId });
    }
  }
});

test("TypeScript erasure preserves the reviewed target and explicit key after a lost response", async () => {
  const vector = fixture.vectors.find(({ call }) => call === "erase_memory");
  const [target] = publicArgs(vector.call, vector.args);
  const attempts = [];
  let outcome;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (url, init) => {
    attempts.push([url, init.headers.get("idempotency-key"), JSON.parse(init.body)]);
    if (!outcome) throw new TypeError("synthetic response lost");
    return outcome();
  } });
  for (const invalid of [
    { ...target, idempotencyKey: undefined }, { ...target, id: "bad-id" }, { ...target, ifRevision: undefined },
    { ...target, userId: "" }, { ...target, workspaceId: "other" },
  ]) await assert.rejects(sdk.eraseMemory(invalid), { kind: "validation" });
  assert.equal(attempts.length, 0);
  await assert.rejects(sdk.eraseMemory(target), { kind: "network", retryable: false });
  outcome = () => response(204, null);
  assert.equal(await sdk.eraseMemory(target), undefined);
  assert.deepEqual(attempts, Array(2).fill([address + vector.request.path, target.idempotencyKey, vector.request.body]));
  outcome = () => response(200, {});
  await assert.rejects(sdk.eraseMemory(target), { kind: "response" });
  const browser = createHostMemoryClient({ basePath: "/memory-host", csrfToken: () => "fixture-csrf" });
  assert.equal(browser.eraseMemory, undefined);
});

test("TypeScript history pruning validates counts and reuses an explicit key after an ambiguous response", async () => {
  const { schemas } = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  const input = { userId: user, idempotencyKey: "prune-fixture" };
  const sent = [];
  let payload;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (url, init) => {
    assert.equal(new URL(url).pathname, "/memory-host/v1/memories/history/prune");
    sent.push(init.headers.get("idempotency-key"));
    if (payload === undefined) throw new TypeError("response lost");
    return response(200, payload);
  } });
  for (const invalid of [{ ...input, idempotencyKey: undefined }, { ...input, userId: "" }, { ...input, workspaceId: "other" }]) {
    await assert.rejects(sdk.pruneHistory(invalid), { kind: "validation" });
  }
  assert.equal(sent.length, 0);
  await assert.rejects(sdk.pruneHistory(input), { kind: "network" });
  assert.deepEqual(sent, [input.idempotencyKey]);
  for (const { input: wire, valid } of schemas.filter(({ schema }) => schema === "HistoryPruneReceipt")) {
    payload = wire;
    const pending = sdk.pruneHistory(input);
    if (valid) assert.deepEqual(await pending, { prunedCount: wire.pruned_count });
    else await assert.rejects(pending, { kind: "response" });
  }
  assert.ok(sent.every((replay) => replay === input.idempotencyKey));
  const browser = createHostMemoryClient({ basePath: "/memory-host", csrfToken: () => "fixture-csrf" });
  assert.equal(browser.pruneHistory, undefined);
});

test("TypeScript hold requires a replay key and rejects malformed or mismatched receipts", async () => {
  let sent = 0;
  let payload;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => {
    sent += 1;
    return response(200, payload);
  } });
  const hold = { userId: user, held: false, idempotencyKey: "hold-release" };
  for (const input of [{ ...hold, idempotencyKey: undefined }, { ...hold, held: "false" }, { ...hold, workspaceId: "other" }]) {
    await assert.rejects(sdk.setHistoryHold(input), { kind: "validation" });
  }
  assert.equal(sent, 0);
  for (const invalid of [{ held: true }, { held: "false" }, {}]) {
    payload = invalid;
    await assert.rejects(sdk.setHistoryHold(hold), { kind: "response" });
  }
  assert.equal(sent, 3);
  const browser = createHostMemoryClient({ basePath: "/memory-host", csrfToken: () => "fixture-csrf" });
  assert.equal(browser.setHistoryHold, undefined);
});

test("assistant resolution is server-only and refuses invalid scopes, malformed results and unsupported routes", async () => {
  const { schemas } = JSON.parse(await readFile("tests/fixtures/contracts/assistant.json", "utf8"));
  const args = schemas.find(({ name }) => name === "resolve").input;
  const input = publicArgs("resolve_assistant_key", args)[0];
  const calls = [];
  let next;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (url, init) => {
    calls.push([url, init.method]);
    return next;
  } });
  assert.equal(createHostMemoryClient({ basePath: "/memory-host" }).resolveAssistantKey, undefined);
  for (const vector of schemas.filter(({ schema, valid }) => schema === "AssistantResolveInput" && !valid)) {
    await assert.rejects(sdk.resolveAssistantKey(...publicArgs("resolve_assistant_key", vector.input)), { kind: "validation" });
  }
  assert.equal(calls.length, 0);
  for (const vector of schemas.filter(({ schema }) => schema === "AssistantResolveResult")) {
    next = response(200, vector.input);
    const result = sdk.resolveAssistantKey(input);
    if (vector.valid) assert.deepEqual(await result, vector.input);
    else await assert.rejects(result, { kind: "response", requestId: sampleId });
  }
  for (const [status, code] of [[403, "forbidden"], [404, "not_found"], [503, "unavailable"]]) {
    next = response(status, { error: { code, message: "Rejected.", request_id: sampleId } });
    calls.length = 0;
    await assert.rejects(sdk.resolveAssistantKey(input), { kind: "http", status, code, retryable: status === 503 });
    assert.deepEqual(calls, [[address + "/v1/assistant/resolve", "POST"]]);
  }
});

test("assistant apply requires an explicit key and matches the reviewed change before accepting a receipt", async () => {
  const { schemas, pairs } = JSON.parse(await readFile("tests/fixtures/contracts/assistant.json", "utf8"));
  const byName = Object.fromEntries(schemas.map(({ name, input }) => [name, input]));
  const idempotencyKey = "review-17";
  const args = ({ user_id: userId, expires_at: expiresAt, ...review }) => ({ userId, expiresAt, ...review, idempotencyKey });
  const calls = [];
  let next;
  const client = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (url, init) => {
    calls.push([url, init.method, init.headers.get("authorization"), init.headers.get("idempotency-key"), JSON.parse(init.body)]);
    if (!next) throw new Error("Lost response");
    return next;
  } });
  assert.equal(createHostMemoryClient({ basePath: "/memory-host" }).applyAssistantWrite, undefined);
  for (const { schema, valid, input } of schemas) {
    if (schema === "AssistantApplyInput" && !valid) {
      await assert.rejects(client.applyAssistantWrite(args(input)), { kind: "validation" });
    }
  }
  const create = args(byName.create);
  for (const change of [{ idempotencyKey: undefined }, { idempotencyKey: null }, { idempotencyKey: "bad key" },
    { action: "patch" }, { namespace: "UPPER" }, { key: "invalid" }, { text: null }, { userId: null }]) {
    await assert.rejects(client.applyAssistantWrite({ ...create, ...change }), { kind: "validation" });
  }
  await assert.rejects(client.applyAssistantWrite(create, { signal: AbortSignal.abort() }), { kind: "cancelled" });
  assert.deepEqual(calls, []);
  const checkCall = (input) => assert.deepEqual(calls.splice(0), [
    [address + "/v1/assistant/apply", "POST", "Bearer " + key, idempotencyKey, input],
  ]);
  for (const { request, receipt, matches } of pairs) {
    next = response(200, byName[receipt]);
    const result = client.applyAssistantWrite(args(byName[request]));
    if (matches) assert.deepEqual(await result, byName[receipt]);
    else await assert.rejects(result, { kind: "response", requestId: sampleId, retryable: false });
    checkCall(byName[request]);
  }
  for (const { schema, valid, input } of schemas) {
    if (schema !== "AssistantApplyReceipt" || valid) continue;
    const request = { created: byName.create, deleted: byName.delete }[input.outcome] ?? byName.correct;
    next = response(200, input);
    await assert.rejects(client.applyAssistantWrite(args(request)), { kind: "response", requestId: sampleId });
    checkCall(request);
  }
  for (const [status, code] of [[403, "forbidden"], [404, "not_found"], [409, "idempotency_conflict"], [503, "unavailable"]]) {
    next = response(status, { error: { code, message: "Rejected.", request_id: sampleId } });
    await assert.rejects(client.applyAssistantWrite(create), { kind: "http", status, code, retryable: false });
    checkCall(byName.create);
  }
  next = undefined;
  await assert.rejects(client.applyAssistantWrite(create), { kind: "network", retryable: false });
  checkCall(byName.create);
  next = response(200, byName.created);
  assert.deepEqual(await client.applyAssistantWrite(create), byName.created);
  checkCall(byName.create);
});

test("TypeScript executes shared routes, status and cross-language mapping vectors", async () => {
  for (const vector of fixture.vectors) {
    const incoming = vector.response;
    let sent = 0;
    const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (url, init) => {
      sent += 1;
      const { request } = vector;
      const target = new URL(url);
      assert.equal(target.pathname, "/memory-host" + request.path);
      assert.deepEqual(Object.fromEntries(target.searchParams), request.query);
      assert.equal(init.method, request.method);
      assert.equal(init.redirect, "manual");
      assert.equal(init.credentials, "omit");
      assert.equal(init.mode, undefined);
      assert.equal(init.headers.get("authorization"), request.protected ? `Bearer ${key}` : null);
      assert.equal(init.headers.get("idempotency-key"), request.idempotency_key);
      assert.deepEqual(init.body === undefined ? null : JSON.parse(init.body), request.body);
      return response(incoming.status, incoming.body);
    } });
    const methods = {
      resolve_assistant_key: "resolveAssistantKey",
      get_audit_event_header: "getAuditEventHeader", get_audit_event_range: "getAuditEventRange",
      set_history_hold: "setHistoryHold", prune_history: "pruneHistory", erase_memory: "eraseMemory",
      lookup_evidence: "lookupEvidence", preview_evidence_withdrawal: "previewEvidenceWithdrawal",
      apply_evidence_withdrawal: "applyEvidenceWithdrawal", refresh_profile: "refreshProfile",
      apply_retention: "applyRetention", preview_retention: "previewRetention", index_memory: "indexMemory",
      semantic_index_coverage: "semanticIndexCoverage", filtered_semantic_index_coverage: "filteredSemanticIndexCoverage",
      discover_consolidation_candidates: "discoverConsolidationCandidates", preview_consolidation: "previewConsolidation",
      decide_consolidation: "decideConsolidation",
    };
    const method = methods[vector.call] ?? vector.call;
    const result = await sdk[method](...publicArgs(vector.call, vector.args));
    assert.equal(sent, 1);
    if (vector.call === "resolve_assistant_key") assert.deepEqual(result, incoming.body);
    if (vector.call === "get_audit_event_header") assert.deepEqual(result, {
      workspaceId: incoming.body.workspace_id, userId: incoming.body.user_id, sequence: incoming.body.sequence,
      formatVersion: incoming.body.format_version, operation: incoming.body.operation, occurredAt: incoming.body.occurred_at,
      principalId: incoming.body.principal_id, previousHash: incoming.body.previous_hash, eventHash: incoming.body.event_hash,
    });
    if (vector.call === "get_audit_event_range") assert.deepEqual(result, incoming.body.map((event) => ({
      workspaceId: event.workspace_id, userId: event.user_id, sequence: event.sequence, formatVersion: event.format_version,
      operation: event.operation, occurredAt: event.occurred_at, principalId: event.principal_id,
      previousHash: event.previous_hash, eventHash: event.event_hash, approvalDigest: event.approval_digest, effects: event.effects,
    })));
    if (vector.call === "refresh_profile") assert.deepEqual(result, {
      attributes: incoming.body.attributes.map(({ key, value, evidence: { id, revision, source_ref, evidence_refs } }) => ({
        key, value, evidence: { id, revision, ...(source_ref === undefined ? {} : { sourceRef: source_ref }),
          ...(evidence_refs === undefined ? {} : { evidenceRefs: evidence_refs }) },
      })),
    });
    if (vector.call === "lookup_evidence") assert.deepEqual(result, {
      items: incoming.body.items.map(({ id, current_revision, live, retained }) => ({ id, currentRevision: current_revision, live, retained })),
      nextCursor: incoming.body.next_cursor,
    });
    if (vector.call === "preview_evidence_withdrawal") assert.deepEqual(result, {
      reviewToken: incoming.body.review_token,
      items: incoming.body.items.map(({ id, revision, action, remaining_evidence_refs, retained_removed, retained_updated }) => ({
        id, revision, action, remainingEvidenceRefs: remaining_evidence_refs,
        retainedRemoved: retained_removed, retainedUpdated: retained_updated,
      })),
    });
    if (vector.call === "apply_evidence_withdrawal") assert.deepEqual(result,
      { deletedIds: incoming.body.deleted_ids, keptIds: incoming.body.kept_ids });
    if (vector.call === "apply_retention") assert.deepEqual(result, { deletedIds: incoming.body.deleted_ids });
    if (vector.call === "prune_history") assert.deepEqual(result, { prunedCount: incoming.body.pruned_count });
    if (vector.call === "set_history_hold") assert.deepEqual(result, { held: incoming.body.held });
    if (vector.call === "preview_retention") assert.deepEqual(result, {
      items: incoming.body.items.map(({ id, revision, created_at }) => ({ id, revision, createdAt: created_at })),
      hasMore: incoming.body.has_more,
      ...(Object.hasOwn(incoming.body, "next_cursor") ? { nextCursor: incoming.body.next_cursor } : {}),
    });
    if (vector.call === "semantic_index_coverage") assert.deepEqual(result, {
      scannedCount: incoming.body.scanned_count, indexedCount: incoming.body.indexed_count, truncated: incoming.body.truncated,
    });
    if (vector.call === "filtered_semantic_index_coverage") assert.deepEqual(result, {
      scannedCount: incoming.body.scanned_count, matchingCount: incoming.body.matching_count,
      indexedCount: incoming.body.indexed_count, truncated: incoming.body.truncated,
    });
    if (vector.call === "index_memory") assert.deepEqual(result, incoming.body);
    if (["delete", "erase_memory"].includes(vector.call)) assert.equal(result, undefined);
    if (vector.call === "previous") {
      assert.equal(result.currentRevision, incoming.body.current_revision);
      const previous = incoming.body.previous;
      assert.deepEqual(result.previous, previous && {
        revision: previous.revision, text: previous.text, metadata: previous.metadata, updatedAt: previous.updated_at,
        ...(previous.evidence_refs === undefined ? {} : { evidenceRefs: previous.evidence_refs }),
      });
    }
    if (vector.call === "discover_consolidation_candidates") assert.deepEqual(result, {
      groups: incoming.body.groups, scannedCount: incoming.body.scanned_count, truncated: incoming.body.truncated,
    });
    if (vector.call === "preview_consolidation") {
      const { keep, remove, replacement } = incoming.body;
      assert.deepEqual(result, {
        keep: { id: keep.id, revision: keep.revision, evidenceRefs: keep.evidence_refs },
        remove: { id: remove.id, revision: remove.revision, sourceRef: remove.source_ref },
        replacement: { text: replacement.text, metadata: replacement.metadata,
          sourceRef: replacement.source_ref, evidenceRefs: replacement.evidence_refs },
      });
    }
    if (vector.call === "decide_consolidation") assert.deepEqual(result, {
      keepId: incoming.body.keep_id, removeId: incoming.body.remove_id,
      keepRevision: incoming.body.keep_revision, decision: incoming.body.decision,
    });
    if (vector.call === "history") {
      assert.equal(result.currentRevision, incoming.body.current_revision);
      assert.deepEqual(result.items, incoming.body.items.map(({ revision, text, metadata, updated_at, change_reason, evidence_refs, consolidated_from }) => ({
        revision, text, metadata, updatedAt: updated_at,
        ...(change_reason === undefined ? {} : { changeReason: change_reason }),
        ...(consolidated_from === undefined ? {} : { consolidatedFrom: { id: consolidated_from.id, revision: consolidated_from.revision } }),
        ...(evidence_refs === undefined ? {} : { evidenceRefs: evidence_refs }),
      })));
    }
    if (vector.call === "add") assert.deepEqual(result, { id: sampleId, createdAt: receipt.created_at });
    if (vector.call === "search") {
      const explanation = incoming.body.explanation;
      if (explanation) assert.deepEqual(result.explanation, {
        mode: explanation.mode, matchedOn: explanation.matched_on, sourceFilterApplied: explanation.source_filter_applied,
      });
      else assert.equal(Object.hasOwn(result, "explanation"), false);
    }
    if (["list", "search", "get", "update"].includes(vector.call)) {
      const record = result.items?.[0] ?? result;
      assert.equal(record.userId, user);
      assert.ok(Object.hasOwn(record.metadata.MixedCase, "__proto__"));
      assert.equal(record.createdAt, receipt.created_at);
      assert.equal("futureField" in record, false);
      const expected = incoming.body.items?.[0] ?? incoming.body;
      assert.equal(record.sourceRef, expected.source_ref);
      assert.equal(Object.hasOwn(record, "sourceRef"), expected.source_ref !== undefined);
      assert.deepEqual(record.evidenceRefs, expected.evidence_refs);
      assert.equal(record.revision, expected.revision);
      assert.equal(Object.hasOwn(record, "revision"), expected.revision !== undefined);
    }
  }
});

test("audit event header SDK rejects invalid requests, mismatched evidence, and insufficient authority", async () => {
  const vector = fixture.vectors.find(({ call }) => call === "get_audit_event_header");
  const input = publicArgs(vector.call, vector.args)[0];
  let calls = 0;
  let incoming;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => { calls++; return incoming; } });
  assert.equal(createHostMemoryClient({ basePath: "/memory-host" }).getAuditEventHeader, undefined);
  for (const sequence of ["0", "01", 1, "9223372036854775808"]) {
    await assert.rejects(sdk.getAuditEventHeader({ ...input, sequence }), { kind: "validation" });
  }
  assert.equal(calls, 0);
  for (const override of [{ user_id: "another subject" }, { sequence: "1" }, { previous_hash: "a" }, { format_version: 1 }]) {
    incoming = response(200, { ...vector.response.body, ...override });
    await assert.rejects(sdk.getAuditEventHeader(input), { kind: "response", requestId: sampleId });
  }
  incoming = response(403, { error: { code: "forbidden", message: "Denied.", request_id: sampleId } });
  await assert.rejects(sdk.getAuditEventHeader(input), { kind: "http", status: 403, code: "forbidden", retryable: false });
});

test("TypeScript decodes only complete audit ranges in a single matching subject and workspace", async () => {
  const vector = fixture.vectors.find(({ call }) => call === "get_audit_event_range");
  const [input] = publicArgs(vector.call, vector.args);
  const { body } = vector.response;
  let payload;
  let accesses = 0;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => {
    accesses++;
    return response(200, payload);
  } });
  assert.equal(createHostMemoryClient({ basePath: "/memory-host" }).getAuditEventRange, undefined);
  for (const override of [{ startSequence: "00" }, { endSequence: "0" }, { endSequence: "1001" },
    { endSequence: "9223372036854775808" }, { startSequence: 0 }, { workspaceId: "untrusted" }]) {
    await assert.rejects(sdk.getAuditEventRange({ ...input, ...override }), { kind: "validation" });
  }
  assert.equal(accesses, 0);
  for (const invalid of [body.slice(1), [body[1], body[0], ...body.slice(2)],
    [body[0], { ...body[1], user_id: "other" }, ...body.slice(2)],
    [body[0], { ...body[1], workspace_id: "other" }, ...body.slice(2)],
    [{ ...body[0], effects: [["synthetic invalid effect"]] }, ...body.slice(1)]]) {
    payload = invalid;
    await assert.rejects(sdk.getAuditEventRange(input), { kind: "response", requestId: sampleId });
  }
});

test("profile refresh validates field selection and rejects unrequested or misordered results", async () => {
  const contract = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  const vector = fixture.vectors.find(({ call }) => call === "refresh_profile");
  const [input] = publicArgs(vector.call, vector.args);
  const never = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => assert.fail("Unexpected request") });
  for (const entry of contract.schemas.filter(({ schema, valid }) => schema === "RefreshProfileInput" && !valid)) {
    await assert.rejects(never.refreshProfile(...publicArgs(vector.call, entry.input)), { kind: "validation" });
  }
  const make = (payload) => createHostMemoryClient({ basePath: "/memory-host", csrfToken: () => "synthetic-csrf",
    fetch: async (path, init) => {
      assert.equal(path, "/memory-host/v1/memories/profile/refresh");
      assert.equal(init.headers.get("x-memory-csrf"), "synthetic-csrf");
      assert.equal(init.headers.has("authorization"), false);
      assert.deepEqual(JSON.parse(init.body), vector.request.body);
      return response(200, payload);
    },
  });
  const [first, second] = vector.response.body.attributes;
  assert.deepEqual(await make({ attributes: [] }).refreshProfile(input), { attributes: [] });
  for (const payload of [
    ...contract.schemas.filter(({ schema, valid }) => schema === "DerivedProfile" && !valid).map(({ input }) => input),
    { attributes: [{ ...first, key: "unsolicited" }] }, { attributes: [second, first] },
  ]) await assert.rejects(make(payload).refreshProfile(input), { kind: "response" });
});

test("retention apply validates the reviewed set and rejects receipts for another set", async () => {
  const contract = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  const vector = fixture.vectors.find(({ call }) => call === "apply_retention");
  const [input] = publicArgs(vector.call, vector.args);
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => assert.fail("Unexpected request") });
  for (const { schema, valid, input: wire } of contract.schemas) {
    if (schema === "RetentionApplyInput" && !valid) {
      await assert.rejects(sdk.applyRetention(...publicArgs(vector.call, wire)), { kind: "validation" });
    }
  }
  const { deleted_ids: ids } = vector.response.body;
  const make = (payload) => createHostMemoryClient({ basePath: "/memory-host", csrfToken: () => "synthetic-csrf",
    fetch: async (path, init) => {
      assert.equal(path, "/memory-host/v1/memories/retention/apply");
      assert.equal(init.headers.get("x-memory-csrf"), "synthetic-csrf");
      assert.equal(init.headers.has("authorization"), false);
      assert.deepEqual(JSON.parse(init.body), vector.request.body);
      return response(200, payload);
    },
  });
  assert.deepEqual(await make(vector.response.body).applyRetention(input), { deletedIds: ids });
  for (const payload of [
    ...contract.schemas.filter(({ schema, valid }) => schema === "RetentionApplyReceipt" && !valid).map(({ input }) => input),
    { deleted_ids: [ids[0]] },
    { deleted_ids: ids.slice().reverse() },
    { deleted_ids: [ids[0], "00000000-0000-0000-0000-000000000000"] },
  ]) await assert.rejects(make(payload).applyRetention(input), { kind: "response" });
});

test("retention preview validates inputs and browser responses", async () => {
  const contract = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => assert.fail("Unexpected request") });
  const vector = fixture.vectors.find(({ call }) => call === "preview_retention");
  const [input] = publicArgs(vector.call, vector.args);
  for (const { schema, valid, input } of contract.schemas) {
    if (schema === "RetentionPreviewInput" && !valid) {
      await assert.rejects(sdk.previewRetention(...publicArgs("preview_retention", input)), { kind: "validation" });
    }
  }
  const malformed = contract.schemas.filter(({ schema, valid }) => schema === "RetentionPreview" && !valid);
  for (const { input: payload } of malformed) {
    const browser = createHostMemoryClient({ basePath: "/memory-host", csrfToken: () => "synthetic-csrf",
      fetch: async (path, init) => {
        assert.equal(path, "/memory-host/v1/memories/retention/preview");
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.headers.get("x-memory-csrf"), "synthetic-csrf");
        assert.equal(init.headers.has("authorization"), false);
        assert.deepEqual(JSON.parse(init.body), vector.request.body);
        return response(200, payload);
      } });
    await assert.rejects(browser.previewRetention(input), { kind: "response" });
  }
  const legacy = createMemoryClient({ baseUrl: address, apiKey: key,
    fetch: async () => response(200, { items: [], has_more: false }) });
  await assert.rejects(legacy.previewRetention({ ...input, cursor: null }), { kind: "response" });
});

test("Node and browser clients enforce revision history contracts", async () => {
  const contract = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => assert.fail("Unexpected request") });
  const browser = createHostMemoryClient({ basePath: "/memory-host", fetch: async (path, init) => {
    assert.equal(path, "/memory-host/v1/memories/" + sampleId + "/history?user_id=fixture");
    assert.equal(init.headers.has("authorization"), false);
    return response(200, { current_revision: sampleId, items: [{ revision: sampleId }] });
  } });
  for (const { schema, valid, input } of contract.schemas) {
    if (schema !== "Patch" || valid || !Object.hasOwn(input, "retain_history") && !Object.hasOwn(input, "change_reason")) continue;
    await assert.rejects(sdk.update(...publicArgs("update", { user_id: user, id: sampleId, patch: input })),
      (failure) => failure.kind === "validation");
  }
  await assert.rejects(browser.history({ userId: "fixture", id: sampleId }), (failure) => failure.kind === "response");
});

test("TypeScript rejects malformed evidence references at the SDK boundary", async () => {
  const contract = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => assert.fail("Unexpected request") });
  for (const { schema, valid, input } of contract.schemas) {
    if (valid || !Object.hasOwn(input, "evidence_refs")) continue;
    if (schema === "Add") await assert.rejects(sdk.add(...publicArgs("add", input)), { kind: "validation" });
    if (schema === "Patch") {
      await assert.rejects(sdk.update(...publicArgs("update", { user_id: user, id: sampleId, patch: input })),
        { kind: "validation" });
    }
  }
  const invalid = contract.schemas.find(({ schema, valid, input }) => schema === "RevisionHistoryResult" && !valid &&
    input.items.some((item) => Object.hasOwn(item, "evidence_refs")));
  assert.ok(invalid);
  const browser = createHostMemoryClient({ basePath: "/memory-host", fetch: async () => response(200, invalid.input) });
  await assert.rejects(browser.history({ userId: user, id: sampleId }), { kind: "response" });
});

test("TypeScript rejects malformed search cutoffs before transport", async () => {
  const contract = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => assert.fail("Unexpected request") });
  for (const { schema, valid, input } of contract.schemas) {
    if (schema !== "Search" || valid || !Object.hasOwn(input, "created_from")) continue;
    await assert.rejects(sdk.search({ userId: user, query: "fact", createdFrom: input.created_from }),
      (failure) => failure.kind === "validation");
  }
});

test("TypeScript rejects malformed metadata filters before transport", async () => {
  const contract = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => assert.fail("Unexpected request") });
  for (const { schema, valid, input } of contract.schemas) {
    if (schema !== "Search" || valid || !Object.hasOwn(input, "metadata_equals")) continue;
    await assert.rejects(sdk.search({ userId: user, query: "fact", metadataEquals: input.metadata_equals }),
      (failure) => failure.kind === "validation");
  }
});

test("explained search fails closed on malformed and unsupported responses", async () => {
  const input = { userId: user, query: "fixture", sourceRef: "Notebook.Page-12", explain: true };
  let attempts = 0;
  let payload;
  let status = 200;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (_url, init) => {
    attempts += 1;
    assert.equal(JSON.parse(init.body).explain, true);
    return response(status, payload);
  } });
  for (const invalid of [null, 1, "true", {}]) {
    await assert.rejects(sdk.search({ ...input, explain: invalid }), (error) => error.kind === "validation");
  }
  assert.equal(attempts, 0);
  for (payload of Object.values(fixture.invalid_search_explanations)) {
    await assert.rejects(sdk.search(input), (error) => error.kind === "response" && error.requestId === sampleId);
  }
  assert.equal(attempts, Object.keys(fixture.invalid_search_explanations).length);
  status = 400;
  payload = { error: { code: "validation_error", message: "Check the request fields.", request_id: sampleId } };
  await assert.rejects(sdk.search(input), (error) => error.status === 400 && error.code === "validation_error" && !error.retryable);
  assert.equal(attempts, Object.keys(fixture.invalid_search_explanations).length + 1);
});

test("TypeScript rejects unsolicited lexical search explanations", async () => {
  const text = "Synthetic unrequested search record";
  const payload = {
    items: [{ ...receipt, user_id: user, text, updated_at: receipt.created_at, metadata: {} }],
    explanation: { mode: "lexical", matched_on: "live_text", source_filter_applied: false },
  };
  const input = { userId: user, query: "fixture" };
  const requests = [];
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (url, init) => {
    requests.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
    return response(200, payload);
  } });
  const ordinary = { url: `${address}/v1/memories/search`, method: "POST", body: { user_id: user, query: input.query } };
  for (const options of [{}, { explain: false }]) {
    const error = await sdk.search({ ...input, ...options }).then(() => undefined, (failure) => failure);
    assert.ok(error instanceof MemoryApiError && error.kind === "response",
      "unsolicited explanations must be rejected by the TypeScript client");
    assert.equal(error.requestId, sampleId);
    assert.equal(error.status, 200);
    assert.equal(error.retryable, false);
    assert.ok(error.message === "The Memory service returned an invalid response." &&
      !("cause" in error) && !error.stack?.includes(text), "the response error must omit the unsolicited content");
  }
  assert.deepEqual(requests, [ordinary, ordinary]);
  const accepted = await sdk.search({ ...input, explain: true });
  assert.deepEqual(requests, [ordinary, ordinary, { ...ordinary, body: { ...ordinary.body, explain: true } }]);
  assert.deepEqual(accepted, {
    items: [{ id: sampleId, userId: user, text, metadata: {}, createdAt: receipt.created_at, updatedAt: receipt.created_at }],
    explanation: { mode: "lexical", matchedOn: "live_text", sourceFilterApplied: false },
  });
});

test("public SDK error constructors preserve kind, fixed messages and correlation defaults", () => {
  assert.equal(BrowserMemoryApiError, MemoryApiError);
  const cases = [
    [new MemoryApiError("validation"), "Check the Memory request settings and fields.", {
      kind: "validation", status: undefined, code: undefined, requestId: undefined, retryable: false,
    }],
    [new BrowserMemoryApiError("http", {
      status: 503, code: "unavailable", requestId: sampleId, retryable: true,
    }), "The Memory request was rejected.", {
      kind: "http", status: 503, code: "unavailable", requestId: sampleId, retryable: true,
    }],
  ];
  for (const [failure, message, expected] of cases) {
    assert.ok(failure instanceof Error && failure instanceof MemoryApiError);
    assert.equal(failure.name, "MemoryApiError");
    assert.equal(failure.message, message);
    assert.equal(Object.hasOwn(failure, "kind"), true);
    assert.equal("cause" in failure, false);
    const { kind, status, code, requestId, retryable } = failure;
    assert.deepEqual({ kind, status, code, requestId, retryable }, expected);
  }
});

test("point-in-time get rejects malformed instants and preserves scoped missing errors", async () => {
  let sent = 0;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => {
    sent++;
    return response(404, { error: { code: "not_found", message: "The resource was not found.", request_id: sampleId } });
  } });
  await assert.rejects(sdk.get({ userId: user, id: sampleId, asOf: "0000-01-01T00:00:00.000Z" }), { kind: "validation" });
  assert.equal(sent, 0);
  await assert.rejects(sdk.get({ userId: user, id: sampleId, asOf: receipt.created_at }), {
    kind: "http", status: 404, code: "not_found", requestId: sampleId,
  });
  assert.equal(sent, 1);
});

test("safe error categories preserve bounded correlation without messages or injected faults", async () => {
  for (const vector of fixture.errors) {
    let attempts = 0;
    const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => {
      attempts += 1;
      return response(vector.status, vector.body, vector.request_id, vector.content_type, vector.raw);
    } });
    const call = vector.code === "forbidden" ? sdk.add({ userId: user, text: "Synthetic denied add" }) : sdk.health();
    await assert.rejects(call, (error) =>
      error instanceof MemoryApiError && error.kind === vector.kind && error.code === vector.code &&
      error.status === vector.status && error.requestId === (vector.request_id ?? fixture.request_id) &&
      error.retryable === Boolean(vector.retryable) && !String(error).includes("Synthetic"));
    assert.equal(attempts, 1);
  }
  const malformedUtf8 = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => {
    const prefix = new TextEncoder().encode('{"status":"ok","extra":"');
    const suffix = new TextEncoder().encode('"}');
    return new Response(Uint8Array.from([...prefix, 0xff, ...suffix]), {
      status: 200, headers: { "content-type": "application/json", "x-request-id": sampleId },
    });
  } });
  await assert.rejects(malformedUtf8.health(), (error) => error.kind === "response");
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => { throw new Error(key); } });
  await assert.rejects(sdk.ready(), (error) => error.kind === "network" && !error.cause && !String(error).includes(key));
});

test("invalid inputs do not dispatch and implicit add keys differ, including after a network outcome", async () => {
  const keys = [];
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (_url, init) => {
    keys.push(init.headers.get("idempotency-key"));
    if (keys.length === 1) throw new Error("synthetic lost response");
    return response(201, receipt);
  } });
  for (const input of [{ userId: user, text: " " }, { userId: user, text: "fact", metadata: null },
    { userId: user, text: "fact", sourceRef: null }, { userId: user, text: "fact", sourceRef: "line\n" },
    { userId: user, text: "fact", workspaceId: "blocked" }]) {
    await assert.rejects(sdk.add(input), (failure) => failure.kind === "validation");
  }
  for (const sourceRef of [null, "", "space ", "source/ref", "x".repeat(129)]) {
    await assert.rejects(sdk.search({ userId: user, query: "fact", sourceRef }), (failure) => failure.kind === "validation");
  }
  assert.equal(keys.length, 0);
  for (const patch of [{}, { ifRevision: sampleId }, { text: "fact", ifRevision: null }, { text: "fact", if_revision: sampleId },
    { text: "fact", retainPrevious: true }]) {
    await assert.rejects(sdk.update({ userId: user, id: sampleId, patch }), (failure) => failure.kind === "validation");
  }
  await assert.rejects(sdk.add({ userId: user, text: "fact" }), (failure) => failure.kind === "network" && !failure.retryable);
  await sdk.add({ userId: user, text: "fact" });
  assert.equal(keys.length, 2);
  assert.notEqual(...keys);
  const fake = { status: 204, headers: new Headers({ "x-request-id": sampleId }), arrayBuffer: async () => Uint8Array.of(1).buffer };
  await assert.rejects(createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => fake })
    .delete({ userId: user, id: sampleId }), (error) => error.kind === "response");
});

test("TypeScript rejects invalid create metadata before dispatch and sends one corrected create", async () => {
  const requests = [];
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (url, init) => {
    requests.push({ url: String(url), init });
    return response(201, receipt);
  } });
  const input = { userId: user, text: "synthetic metadata", sourceRef: "Fixture.Metadata" };
  const options = { idempotencyKey: "fixture-metadata-recovery" };
  for (const [label, value] of [
    ["nested undefined", undefined],
    ["nested symbol", Symbol("fixture")],
    ["date prototype", new Date("2026-01-02T03:04:05.678Z")],
    ["positive infinity", Infinity],
    ["negative infinity", -Infinity],
    ["NaN", NaN],
    ["above maximum safe integer", Number.MAX_SAFE_INTEGER + 1],
    ["below minimum safe integer", Number.MIN_SAFE_INTEGER - 1],
  ]) {
    const failure = await sdk.add({ ...input, metadata: { value } }, options).then(() => undefined, (error) => error);
    assert.equal(requests.length, 0, `Invalid metadata must not reach fetch: ${label}`);
    assert.ok(
      failure instanceof MemoryApiError && failure.kind === "validation" &&
        failure.message === "Check the Memory request settings and fields." &&
        failure.status === undefined && failure.requestId === undefined && !Object.hasOwn(failure, "cause"),
      `Expected safe local metadata validation: ${label}`,
    );
  }

  const values = { fraction: 1.25, minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER };
  const metadata = { value: Object.assign(Object.create(null), values) };
  assert.deepEqual(await sdk.add({ ...input, metadata }, options), { id: sampleId, createdAt: receipt.created_at });
  assert.equal(requests.length, 1);
  const [{ url, init }] = requests;
  assert.equal(url, `${address}/v1/memories`);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.equal(init.credentials, "omit");
  assert.equal(init.headers.get("idempotency-key"), options.idempotencyKey);
  assert.equal(init.headers.get("authorization"), `Bearer ${key}`);
  assert.equal(init.headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(init.body), {
    user_id: user, text: input.text, source_ref: input.sourceRef, metadata: { value: values },
  });
});

test("TypeScript refuses to dispatch when implicit idempotency key generation fails", async (t) => {
  const marker = "Synthetic UUID failure detail";
  const generator = t.mock.method(globalThis.crypto, "randomUUID", () => { throw new Error(marker); });
  const input = { userId: user, text: "Synthetic explicit-key create" };
  const requests = [];
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (url, init) => {
    requests.push({ url: String(url), method: init.method, key: init.headers.get("idempotency-key"), body: JSON.parse(init.body) });
    return response(201, receipt);
  } });
  const error = await sdk.add(input).then(() => undefined, (failure) => failure);
  assert.equal(requests.length, 0, "a failed key generator must never dispatch a create");
  assert.ok(error instanceof MemoryApiError && error.kind === "validation",
    "the client must report key generation failure as local validation");
  assert.ok(error.message === "Check the Memory request settings and fields." &&
    !("cause" in error) && !error.stack?.includes(marker), "the validation error must omit the generator's internal detail");
  assert.equal(error.requestId, undefined);
  assert.equal(error.status, undefined);
  assert.equal(error.code, undefined);
  assert.equal(error.retryable, false);

  const supplied = "fixture-explicit-while-generator-fails";
  assert.deepEqual(await sdk.add(input, { idempotencyKey: supplied }), { id: sampleId, createdAt: receipt.created_at });
  assert.deepEqual(requests, [
    { url: `${address}/v1/memories`, method: "POST", key: supplied, body: { user_id: user, text: input.text } },
  ]);
  assert.equal(generator.mock.callCount(), 1, "the caller's key must bypass the failed generator");
});

test("browser host sends only same-origin credentials and narrow CSRF policy", async () => {
  const calls = [];
  const sdk = createHostMemoryClient({ basePath: "/api/memory/", csrfToken: () => "fixture-token", fetch: async (url, init) => {
    calls.push([url, init]);
    if (init.method === "POST") return response(201, receipt);
    return response(200, { status: "ok" });
  } });
  await sdk.health();
  await sdk.add({ userId: user, text: "fact" });
  assert.deepEqual(calls.map(([url]) => url), ["/api/memory/health", "/api/memory/v1/memories"]);
  for (const [, init] of calls) {
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.mode, "same-origin");
    assert.equal(init.headers.has("Authorization"), false);
    assert.equal(init.redirect, "manual");
  }
  assert.equal(calls[0][1].headers.has("x-memory-csrf"), false);
  assert.equal(calls[1][1].headers.get("x-memory-csrf"), "fixture-token");
  for (const path of ["https://remote/api", "//example.test", "/api/../private", "/api/%2e%2e/private",
    "/api/%2fprivate", "/api\\private", "/api?x=1", "/api#x", "/"]) {
    assert.throws(() => createHostMemoryClient({ basePath: path }), (error) => error.kind === "validation");
  }
  for (const url of ["http://example.test", "https://user:pass@example.test", address + "#fragment", address + "?query",
    address + "/../unsafe", address + "/%2e", address + "/%5c", address + "\\other"]) {
    assert.throws(() => createMemoryClient({ baseUrl: url, apiKey: key }), (error) => error.kind === "validation");
  }
  assert.throws(() => createMemoryClient({ baseUrl: address }), (error) => error.kind === "validation");
});

test("browser SDK rejects a non-string host path without inspecting it", () => {
  let inspections = 0;
  let requests = 0;
  const basePath = {
    endsWith() { inspections += 1; return true; },
    slice() { inspections += 1; return "/api/memory"; },
    toString() { inspections += 1; return "/api/memory/"; },
  };
  const fetch = async () => { requests += 1; return response(200, { status: "ok" }); };
  let error;
  try {
    createHostMemoryClient({ basePath, fetch });
  } catch (failure) {
    error = failure;
  }
  assert.equal(inspections, 0, "a non-string browser path must be rejected before its methods run");
  assert.ok(error instanceof MemoryApiError && error.kind === "validation");
  assert.equal(requests, 0);
});

test("browser SDK validates CSRF callback failures before dispatch and recovers on retry", async () => {
  const marker = "Synthetic CSRF callback detail";
  let csrfToken = () => { throw new Error(marker); };
  const requests = [];
  const sdk = createHostMemoryClient({ basePath: "/api/memory/", csrfToken: () => csrfToken(), fetch: async (url, init) => {
    requests.push({
      url: String(url), method: init.method, key: init.headers.get("idempotency-key"),
      token: init.headers.get("x-memory-csrf"), bearer: init.headers.get("authorization"),
      credentials: init.credentials, mode: init.mode, redirect: init.redirect, body: JSON.parse(init.body),
    });
    return response(201, receipt);
  } });
  const input = { userId: user, text: "Synthetic CSRF recovery" };
  const supplied = { idempotencyKey: "fixture-csrf-recovery" };
  const callbackError = await sdk.add(input, supplied).then(() => undefined, (failure) => failure);
  assert.equal(requests.length, 0, "a throwing CSRF callback must not send a request");
  assert.ok(
    callbackError instanceof MemoryApiError && callbackError.kind === "validation" &&
      callbackError.message === "Check the Memory request settings and fields.",
    "a throwing CSRF callback must return the safe SDK validation error",
  );
  assert.ok(!("cause" in callbackError) && !callbackError.stack?.includes(marker));

  for (const token of [null, "fixture-invalid!"]) {
    csrfToken = () => token;
    const tokenError = await sdk.add(input, supplied).then(() => undefined, (failure) => failure);
    assert.equal(requests.length, 0, "an invalid CSRF token must not send a request");
    assert.ok(
      tokenError instanceof MemoryApiError && tokenError.kind === "validation" &&
        tokenError.message === "Check the Memory request settings and fields.",
      "an invalid CSRF token must return the safe SDK validation error",
    );
    assert.ok(!("cause" in tokenError));
  }

  csrfToken = () => "fixture-valid-csrf";
  assert.deepEqual(await sdk.add(input, supplied), { id: sampleId, createdAt: receipt.created_at });
  assert.deepEqual(requests, [{
    url: "/api/memory/v1/memories", method: "POST", key: supplied.idempotencyKey, token: "fixture-valid-csrf",
    bearer: null, credentials: "same-origin", mode: "same-origin", redirect: "manual",
    body: { user_id: user, text: input.text },
  }]);
});

test("TypeScript rejects a malformed base URL without exposing the parser error", () => {
  const marker = "synthetic-base-url-marker";
  const baseUrl = `https://fixture:${marker}@example.test:not-a-port/memory-host`;
  assert.throws(() => new URL(baseUrl), { code: "ERR_INVALID_URL" });
  let requests = 0;
  const fetch = async () => { requests += 1; return response(200, { status: "ok" }); };
  assert.throws(() => createMemoryClient({ baseUrl, apiKey: key, fetch }), (error) => {
    assert.ok(
      error instanceof MemoryApiError && error.kind === "validation" &&
        error.message === "Check the Memory request settings and fields.",
      "a malformed base URL must return the fixed SDK validation error",
    );
    assert.ok(!("input" in error) && !("cause" in error) && !error.stack?.includes(marker),
      "the SDK must omit parser input, cause and the synthetic URL marker");
    return true;
  });
  assert.equal(requests, 0);
});

test("TypeScript rejects a non-string base URL without coercing it", () => {
  let coercions = 0;
  let requests = 0;
  const baseUrl = { toString() { coercions += 1; return address; } };
  const fetch = async () => { requests += 1; return response(200, { status: "ok" }); };
  let error;
  try {
    createMemoryClient({ baseUrl, apiKey: key, fetch });
  } catch (failure) {
    error = failure;
  }
  assert.equal(coercions, 0, "the Node SDK must reject a non-string base URL without coercion");
  assert.ok(error instanceof MemoryApiError && error.kind === "validation");
  assert.equal(requests, 0);
});

async function local(handler, t) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("real redirects never dispatch a second request with service credentials", async (t) => {
  let secondHop = 0;
  const sink = await local((_request, output) => { secondHop += 1; output.end(); }, t);
  const baseUrl = await local((request, output) => {
    output.writeHead(request.method === "POST" ? 307 : 308, { Location: sink + "/unexpected" });
    output.end();
  }, t);
  const sdk = createMemoryClient({ baseUrl, apiKey: key });
  const browser = createHostMemoryClient({ basePath: "/api/memory", fetch: (path, init) => fetch(baseUrl + path, init) });
  await assert.rejects(sdk.add({ userId: user, text: "fact" }), (error) => error.kind === "redirect" && error.status === 307);
  await assert.rejects(sdk.get({ userId: user, id: sampleId }), (error) => error.kind === "redirect" && error.status === 308);
  await assert.rejects(browser.add({ userId: user, text: "fact" }), (error) => error.kind === "redirect");
  assert.equal(secondHop, 0);
});

test("response body stream failures retain safe correlation and read retry eligibility", { timeout: 5_000 }, async (t) => {
  const diagnostic = "synthetic upstream body failure";
  const calls = [
    { invoke: (client) => client.health(), status: 200, retryable: true },
    { invoke: (client) => client.add({ userId: user, text: "Synthetic body stream fixture" }), status: 201, retryable: false },
  ];
  for (const { invoke, status, retryable } of calls) {
    let requests = 0;
    let pulls = 0;
    const client = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => {
      requests += 1;
      const stream = new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.error(new Error(diagnostic));
        },
      }, { highWaterMark: 0 });
      return response(status, null, sampleId, "application/json", stream);
    } });
    await assert.rejects(invoke(client), (failure) => {
      assert.ok(failure instanceof MemoryApiError);
      assert.equal(failure.kind, "network");
      assert.equal(failure.status, status, "body read failure must retain the verified response status");
      assert.equal(failure.requestId, sampleId, "body read failure must retain the verified request ID");
      assert.equal(failure.retryable, retryable);
      assert.ok(failure.cause === undefined, "body read failure must omit its original cause");
      assert.ok(!String(failure).includes(diagnostic), "raw body failure diagnostics must stay private");
      return true;
    });
    assert.equal(requests, 1);
    assert.equal(pulls, 1);
  }

  const caller = new AbortController();
  const { promise: bodyStarted, resolve: markBodyStarted } = Promise.withResolvers();
  const { promise: bodySettled, resolve: markBodySettled } = Promise.withResolvers();
  let requests = 0;
  let bodyAborts = 0;
  let releaseBody;
  const client = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (_url, { signal }) => {
    requests += 1;
    const stream = new ReadableStream({
      start(controller) {
        releaseBody = () => controller.error(new Error(diagnostic));
        signal.addEventListener("abort", () => {
          bodyAborts += 1;
          releaseBody();
        }, { once: true });
      },
      pull() {
        markBodyStarted();
      },
    }, { highWaterMark: 0 });
    const reply = response(200, null, sampleId, "application/json", stream);
    const read = reply.arrayBuffer.bind(reply);
    reply.arrayBuffer = () => {
      const body = read();
      void body.then(() => markBodySettled("read"), () => markBodySettled("failed"));
      return body;
    };
    return reply;
  } });
  t.after(() => {
    caller.abort();
    releaseBody?.();
  });

  const outcome = client.health({ signal: caller.signal, timeoutMs: 120_000 }).then(
    () => ({ failure: undefined }),
    (failure) => ({ failure }),
  );
  const phase = await Promise.race([
    bodyStarted.then(() => "body"),
    outcome.then(() => "settled"),
  ]);
  assert.equal(phase, "body", "Cancellation must occur after the response body is being read.");
  caller.abort();
  const [{ failure }, bodyResult] = await Promise.all([outcome, bodySettled]);
  assert.ok(failure instanceof MemoryApiError && failure.kind === "cancelled" &&
    !failure.retryable && failure.status === undefined && failure.requestId === undefined &&
    !("cause" in failure) && !String(failure).includes(diagnostic),
    "Caller cancellation must take precedence over a simultaneous body failure.");
  assert.equal(bodyResult, "failed", "Reading the response body must reject after cancellation.");
  assert.equal(bodyAborts, 1, "The body stream must observe the request's abort signal.");
  assert.equal(requests, 1, "An interrupted read must not dispatch another request.");
  assert.deepEqual(getEventListeners(caller.signal, "abort"), []);
});

test("SDK transport refuses invalid timeouts and fetch implementations before dispatch", async () => {
  const calls = [];
  const fetch = async (url) => {
    calls.push(String(url));
    return response(200, { status: "ok" });
  };
  const settings = { baseUrl: address, apiKey: key, fetch };
  const safeValidation = (error) => error instanceof MemoryApiError && error.kind === "validation" &&
    error.message === "Check the Memory request settings and fields." && error.retryable === false &&
    error.status === undefined && error.requestId === undefined && !("cause" in error);

  for (const [label, timeoutMs] of [
    ["zero", 0], ["fraction", 1.5], ["NaN", NaN], ["over maximum", 120_001], ["string", "25"],
  ]) {
    assert.throws(() => createMemoryClient({ ...settings, timeoutMs }), safeValidation, label);
    await assert.rejects(createMemoryClient(settings).health({ timeoutMs }), safeValidation, label);
  }
  assert.throws(() => createMemoryClient({ ...settings, fetch: {} }), safeValidation, "non-callable fetch");
  assert.equal(calls.length, 0);

  const sdk = createMemoryClient({ ...settings, timeoutMs: 1 });
  assert.deepEqual(await sdk.health({ timeoutMs: 120_000 }), { status: "ok" });
  assert.deepEqual(calls, [`${address}/health`]);
});

test("SDK transport classifies loss before headers and cleans up the request", async (t) => {
  const requests = [];
  const external = new AbortController();
  const unrelated = () => {};
  external.signal.addEventListener("abort", unrelated);
  const timeoutMs = 117_023;
  const timers = [];
  const schedule = setTimeout;
  const clear = clearTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    const timer = schedule(callback, delay, ...args);
    if (delay === timeoutMs) timers.push(timer);
    return timer;
  });
  const clearTimer = t.mock.method(globalThis, "clearTimeout", clear);
  t.after(() => {
    timers.forEach(clear);
    external.signal.removeEventListener("abort", unrelated);
  });
  const diagnostic = "synthetic dispatch failure detail";
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (url, init) => {
    requests.push({
      url: String(url), method: init.method, signal: init.signal,
      listenerCount: getEventListeners(external.signal, "abort").length,
      key: init.headers.get("idempotency-key"), body: JSON.parse(init.body),
    });
    throw new Error(diagnostic);
  } });

  for (const [label, call, retryable] of [
    ["POST search", () => sdk.search({ userId: user, query: "fixture" }, { signal: external.signal, timeoutMs }), true],
    ["POST evidence lookup", () => sdk.lookupEvidence({ userId: user, evidenceRef: "Fixture.Revoked" },
      { signal: external.signal, timeoutMs }), true],
    ["POST evidence withdrawal preview", () => sdk.previewEvidenceWithdrawal({ userId: user, evidenceRef: "Fixture.Revoked" },
      { signal: external.signal, timeoutMs }), true],
    ["POST evidence withdrawal apply", () => sdk.applyEvidenceWithdrawal({
      userId: user, evidenceRef: "Fixture.Revoked", reviewToken: "a".repeat(64), items: [],
    },
      { signal: external.signal, timeoutMs }), false],
    ["POST filtered coverage", () => sdk.filteredSemanticIndexCoverage({ userId: user },
      { signal: external.signal, timeoutMs }), true],
    ["POST create", () => sdk.add({ userId: user, text: "fixture" }, {
      signal: external.signal, timeoutMs, idempotencyKey: "fixture-lost-dispatch",
    }), false],
  ]) {
    const failure = await call().then(() => undefined, (error) => error);
    assert.ok(
      failure instanceof MemoryApiError && failure.kind === "network" && failure.retryable === retryable &&
        failure.message === "The Memory service could not be reached." && failure.status === undefined &&
        failure.requestId === undefined && !("cause" in failure) && !String(failure.stack).includes(diagnostic),
      `Safe pre-header rejection for ${label}`,
    );
    assert.equal(requests.at(-1).listenerCount, 2);
    assert.deepEqual(getEventListeners(external.signal, "abort"), [unrelated], "Keep only the caller's original listener.");
    assert.equal(requests.at(-1).signal.aborted, true);
    assert.equal(timers.length, requests.length);
    assert.ok(clearTimer.mock.calls.some(({ arguments: [timer] }) => timer === timers.at(-1)), "Clear the request deadline timer.");
  }
  assert.deepEqual(requests.map(({ listenerCount, signal, ...request }) => request), [
    { url: `${address}/v1/memories/search`, method: "POST", key: null, body: { user_id: user, query: "fixture" } },
    { url: `${address}/v1/memories/evidence/lookup`, method: "POST", key: null,
      body: { user_id: user, evidence_ref: "Fixture.Revoked" } },
    { url: `${address}/v1/memories/evidence/withdrawal/preview`, method: "POST", key: null,
      body: { user_id: user, evidence_ref: "Fixture.Revoked" } },
    { url: `${address}/v1/memories/evidence/withdrawal/apply`, method: "POST", key: null,
      body: { user_id: user, evidence_ref: "Fixture.Revoked", review_token: "a".repeat(64), items: [] } },
    { url: `${address}/v1/memories/semantic-index/coverage`, method: "POST", key: null, body: { user_id: user } },
    { url: `${address}/v1/memories`, method: "POST", key: "fixture-lost-dispatch", body: { user_id: user, text: "fixture" } },
  ]);
});

test("SDK transport keeps the first interruption when abort causes a second signal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [label, start, deadline, kind, retryable] of [
    ["search deadline", (sdk, options) => sdk.search({ userId: user, query: "fixture" }, options), true, "timeout", true],
    ["create deadline", (sdk, options) => sdk.add({ userId: user, text: "fixture" }, {
      ...options, idempotencyKey: "fixture-timeout-create",
    }), true, "timeout", false],
    ["caller cancellation", (sdk, options) => sdk.health(options), false, "cancelled", false],
  ]) {
    const external = new AbortController();
    let dispatches = 0;
    let internalAborts = 0;
    const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: (_url, { signal }) => new Promise((_resolve, reject) => {
      dispatches += 1;
      signal.addEventListener("abort", () => {
        internalAborts += 1;
        external.abort();
        reject(new Error("synthetic rejection from the interrupted dispatch"));
      }, { once: true });
    }) });
    const pending = start(sdk, { signal: external.signal, timeoutMs: 30 });
    assert.equal(dispatches, 1, label);
    if (deadline) t.mock.timers.tick(30);
    else external.abort();
    await assert.rejects(pending, (failure) => failure instanceof MemoryApiError && failure.kind === kind &&
      failure.retryable === retryable && failure.status === undefined && failure.requestId === undefined &&
      !("cause" in failure), label);
    t.mock.timers.tick(30);
    assert.equal(internalAborts, 1, label);
    assert.equal(dispatches, 1, label);
  }
});

test("SDK transport rejects a successful response with no JSON media type before decoding", async (t) => {
  const body = new TextEncoder().encode('{"status":"ok"}');
  const reply = new Response(body, { status: 200, headers: { "x-request-id": sampleId } });
  assert.equal(reply.headers.has("content-type"), false);
  const read = t.mock.method(reply, "arrayBuffer");
  let attempts = 0;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => {
    attempts += 1;
    return reply;
  } });
  await assert.rejects(sdk.health(), (error) => error instanceof MemoryApiError && error.kind === "response" &&
    error.status === 200 && error.requestId === sampleId && error.retryable === false);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(attempts, 1);
});

function stageTransportBody() {
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const { promise: body, resolve: deliver } = Promise.withResolvers();
  const reply = response(200, { status: "ok" });
  reply.arrayBuffer = () => {
    markStarted();
    return body;
  };
  return { reply, started, deliver: () => deliver(new TextEncoder().encode('{"status":"ok"}').buffer) };
}

test("SDK transport keeps caller cancellation that arrives during completed response delivery", { timeout: 5_000 }, async (t) => {
  const external = new AbortController();
  const staged = stageTransportBody();
  let internal;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (_url, { signal }) => {
    internal = signal;
    return staged.reply;
  } });
  t.after(() => {
    external.abort();
    staged.deliver();
  });
  const pending = sdk.health({ signal: external.signal, timeoutMs: 120_000 });
  const phase = await Promise.race([
    staged.started.then(() => "body"),
    pending.then(() => "settled", () => "settled"),
  ]);
  assert.equal(phase, "body", "The response body must start before the request settles.");
  staged.deliver();
  // Let the body continuation finish and the result settle the race before the caller resumes.
  queueMicrotask(() => queueMicrotask(() => external.abort()));
  await assert.rejects(pending, (error) => error instanceof MemoryApiError && error.kind === "cancelled" && !error.retryable);
  assert.equal(internal.aborted, true);
  assert.deepEqual(getEventListeners(external.signal, "abort"), []);
});

test("SDK transport rechecks the deadline before returning a completed response", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const external = new AbortController();
  const staged = stageTransportBody();
  let internal;
  const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async (_url, { signal }) => {
    internal = signal;
    return staged.reply;
  } });
  t.after(() => {
    external.abort();
    staged.deliver();
  });
  const pending = sdk.health({ signal: external.signal, timeoutMs: 30 });
  const phase = await Promise.race([
    staged.started.then(() => "body"),
    pending.then(() => "settled", () => "settled"),
  ]);
  assert.equal(phase, "body", "The response body must start before the request settles.");
  now += 30;
  staged.deliver();
  await assert.rejects(pending, (error) => error instanceof MemoryApiError && error.kind === "timeout" && error.retryable);
  assert.equal(internal.aborted, true);
  assert.equal(external.signal.aborted, false);
  assert.deepEqual(getEventListeners(external.signal, "abort"), []);
});

test("deadline covers a slow-trickled response and caller cancellation reaches fetch", async (t) => {
  const baseUrl = await local((_request, output) => {
    output.writeHead(200, { "content-type": "application/json", "x-request-id": sampleId });
    let bytes = '{"status":"ok","slow":"' + "a".repeat(100) + '"}';
    const timer = setInterval(() => {
      if (bytes) { output.write(bytes[0]); bytes = bytes.slice(1); } else output.end();
    }, 10);
    output.once("close", () => clearInterval(timer));
  }, t);
  await assert.rejects(createMemoryClient({ baseUrl, apiKey: key, timeoutMs: 65 }).health(),
    (error) => error.kind === "timeout" && error.retryable);
  let received;
  const never = new Promise(() => {});
  const client = createMemoryClient({ baseUrl, apiKey: key, fetch: (_url, init) => {
    received = init.signal;
    return never;
  } });
  const external = new AbortController();
  const pending = client.health({ signal: external.signal });
  external.abort(new Error(key));
  await assert.rejects(pending, (failure) => failure.kind === "cancelled" && !String(failure).includes(key));
  assert.equal(received.aborted, true);
  await assert.rejects(client.health({ signal: external.signal }), (failure) => failure.kind === "cancelled");
  await assert.rejects(client.ready({ timeoutMs: 15 }), (failure) => failure.kind === "timeout");
});

test("browser discovery uses a scoped GET and rejects inconsistent candidate groups", async () => {
  const contract = JSON.parse(await readFile("tests/fixtures/contracts/phase-1a.json", "utf8"));
  const vectors = contract.schemas.filter(({ schema }) => schema === "ConsolidationCandidates");
  let output;
  let calls = 0;
  const browser = createHostMemoryClient({
    basePath: "/memory-host", csrfToken() { assert.fail("A read needs no CSRF token."); },
    fetch: async (path, init) => {
      calls++;
      const url = new URL(path, "https://example.test");
      assert.equal(url.pathname, "/memory-host/v1/memories/consolidation/candidates");
      assert.equal(url.searchParams.get("user_id"), user);
      assert.equal(init.method, "GET");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.headers.has("authorization"), false);
      return response(200, output);
    },
  });
  await assert.rejects(browser.discoverConsolidationCandidates({ userId: user, workspaceId: key }), { kind: "validation" });
  await assert.rejects(browser.discoverConsolidationCandidates({ userId: "" }), { kind: "validation" });
  assert.equal(calls, 0);
  for (const { input, valid } of vectors) {
    output = input;
    const pending = browser.discoverConsolidationCandidates({ userId: user });
    if (valid) assert.deepEqual(await pending, { groups: input.groups, scannedCount: input.scanned_count, truncated: input.truncated });
    else await assert.rejects(pending, { kind: "response", requestId: sampleId });
  }
});

test("browser consolidation preview rejects ambiguous IDs and unrecognized response roles", async () => {
  const vector = fixture.vectors.find(({ call }) => call === "preview_consolidation");
  const [input] = publicArgs(vector.call, vector.args);
  const valid = vector.response.body;
  let payload = valid;
  let calls = 0;
  const browser = createHostMemoryClient({
    basePath: "/memory-host", csrfToken: () => "fixture-csrf", fetch: async (path, init) => {
      calls += 1;
      assert.equal(path, "/memory-host/v1/memories/consolidation/preview");
      assert.equal(init.method, "POST");
      assert.equal(init.headers.get("x-memory-csrf"), "fixture-csrf");
      assert.equal(init.headers.has("authorization"), false);
      assert.deepEqual(JSON.parse(init.body), vector.request.body);
      return response(200, payload);
    },
  });
  await assert.rejects(browser.previewConsolidation({ ...input, removeId: input.keepId.toLowerCase() }), { kind: "validation" });
  assert.equal(calls, 0);
  assert.equal((await browser.previewConsolidation(input)).remove.id, valid.remove.id);
  for (payload of [
    { ...valid, remove: { ...valid.remove, id: valid.keep.id } },
    { ...valid, keep: { ...valid.keep, id: valid.remove.id } },
    { ...valid, replacement: { ...valid.replacement, evidence_refs: [] } },
  ]) {
    await assert.rejects(browser.previewConsolidation(input), { kind: "response", requestId: sampleId });
  }
  assert.equal(calls, 4);
});

test("browser consolidation decisions use session CSRF and reject inconsistent receipts", async () => {
  const vector = fixture.vectors.find((row) => row.call === "decide_consolidation");
  const [input] = publicArgs(vector.call, vector.args);
  const expected = vector.response.body;
  let output = expected;
  let sent = 0;
  const browser = createHostMemoryClient({
    basePath: "/memory-host", csrfToken: () => "fixture-csrf",
    fetch: async (path, init) => {
      sent++;
      assert.equal(path, "/memory-host" + vector.request.path);
      assert.equal(init.headers.get("x-memory-csrf"), "fixture-csrf");
      assert.equal(init.headers.get("authorization"), null);
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(init.body), vector.request.body);
      return response(200, output);
    },
  });
  await assert.rejects(browser.decideConsolidation({ ...input, decision: "merge" }), { kind: "validation" });
  await assert.rejects(browser.decideConsolidation({ ...input, removeRevision: undefined }), { kind: "validation" });
  await assert.rejects(browser.decideConsolidation({ ...input, removeId: input.keepId.toLowerCase() }), { kind: "validation" });
  assert.equal(sent, 0);
  assert.equal((await browser.decideConsolidation(input)).keepRevision, expected.keep_revision);
  for (const overrides of [
    { decision: "reject" },
    { keep_revision: input.keepRevision },
    { keep_id: input.removeId },
    { remove_id: input.keepId },
    { keep_revision: {} },
  ]) {
    output = { ...expected, ...overrides };
    await assert.rejects(browser.decideConsolidation(input), { kind: "response", requestId: sampleId });
  }
  assert.equal(sent, 6);
});

test("same-origin semantic indexing carries CSRF and validates the scoped receipt and search mode", async () => {
  const { args, request, response: indexed } = fixture.vectors.find(({ call }) => call === "index_memory");
  const valid = publicArgs("index_memory", args)[0];
  const search = { userId: valid.userId, query: "icy paths", mode: "semantic", explain: true };
  let payload = indexed.body;
  let dispatched = 0;
  const client = createHostMemoryClient({ basePath: "/host", csrfToken: () => "fixture-csrf", async fetch(url, init) {
    dispatched += 1;
    assert.equal(init.headers.get("x-memory-csrf"), "fixture-csrf");
    assert.equal(init.headers.has("authorization"), false);
    assert.equal(init.method, "POST");
    if (String(url).endsWith("/semantic-index")) {
      assert.equal(url, "/host" + request.path);
      assert.deepEqual(JSON.parse(init.body), request.body);
    } else {
      assert.equal(url, "/host/v1/memories/search");
      assert.deepEqual(JSON.parse(init.body), { user_id: search.userId, query: search.query, mode: "semantic", explain: true });
    }
    return response(200, payload);
  } });
  await assert.rejects(client.indexMemory({ ...valid, ifRevision: "invalid" }), { kind: "validation" });
  await assert.rejects(client.search({ ...search, mode: "hybrid" }), { kind: "validation" });
  assert.equal(dispatched, 0);
  assert.deepEqual(await client.indexMemory(valid), indexed.body);
  for (const malformed of [{ ...indexed.body, id: indexed.body.revision }, { ...indexed.body, revision: indexed.body.id }]) {
    payload = malformed;
    await assert.rejects(client.indexMemory(valid), { kind: "response", requestId: sampleId });
  }
  payload = { items: [], explanation: { mode: "lexical", matched_on: "live_text", source_filter_applied: false } };
  await assert.rejects(client.search(search), { kind: "response", requestId: sampleId });
  payload = { items: [], explanation: { mode: "semantic", matched_on: "live_embedding", source_filter_applied: true } };
  await assert.rejects(client.search(search), { kind: "response", requestId: sampleId });
  payload.explanation.source_filter_applied = false;
  assert.equal((await client.search(search)).explanation.matchedOn, "live_embedding");
});
