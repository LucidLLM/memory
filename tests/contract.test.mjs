import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { errorCodes, limits, matchesAssistantApplyReceipt, operations, schemas } from "@lucidllm/memory-contracts";
import { addFingerprint, canonicalJson, embeddingSimilarity, normalizeEmbedding, planConsolidation } from "@lucidllm/memory-core";
import { databaseUrl, readSettings } from "../services/memory/dist/config.js";
import { ollamaEmbedding } from "../services/memory/dist/embedding.js";
import { once } from "node:events";
import { createServer } from "node:http";
import { main } from "../services/memory/dist/cli.js";
import { listCursors, readCursorPosition } from "../packages/server/dist/cursor.js";

const load = async (path) => JSON.parse(await readFile(path, "utf8"));
const fixtures = await load("tests/fixtures/contracts/phase-1a.json");
const assistant = await load("tests/fixtures/contracts/assistant.json");
const reference = await load("docs/schemas/memory.schema.json");
const api = await load("docs/schemas/openapi.json");

test("generated OpenAPI validates and describes every runtime operation", async () => {
  await SwaggerParser.validate(structuredClone(api));
  assert.equal(Object.values(api.paths).reduce((total, path) => total + Object.keys(path).length, 0), operations.length);
  for (const op of operations) {
    const route = api.paths[op.path][op.method];
    assert.equal(route.operationId, op.id);
    assert.deepEqual(route.security, op.protected ? [{ bearer: [] }] : []);
    assert.equal(route.description, op.protected
      ? (op.permission === "auditor" ? "Requires the auditor credential role for the requested user scope."
        : op.permission === "assistant_writer" ? "Requires the assistant_writer credential role for the requested user and namespace."
        : `Minimum Memory credential role: ${op.permission}.`)
      : undefined);
    assert.ok(route.responses[op.success].headers["X-Request-Id"]);
    assert.equal(Boolean(route.responses[op.success].content), Boolean(op.response));
    assert.deepEqual(Object.keys(route.responses).map(Number).sort(), [op.success, ...op.errors].sort());
  }
  for (const schema of [
    "AssistantResolveInput", "Add", "Search", "ConsolidationPreviewInput", "RetentionPreviewInput", "RetentionApplyInput",
    "EvidenceWithdrawalPreviewInput", "EvidenceWithdrawalApplyInput", "RefreshProfileInput", "ListQuery", "UserQuery", "AuditEventRangeQuery",
  ]) {
    assert.equal(reference.$defs[schema].properties.user_id["x-maxUtf8Bytes"], limits.user);
  }
});

test("shared vectors agree with runtime and generated JSON schemas", async () => {
  const ajv = new Ajv2020({ strictSchema: false });
  addFormats(ajv);
  const utf8 = new TextEncoder();
  ajv.addKeyword({
    keyword: "x-maxUtf8Bytes", type: "string", schemaType: "number",
    validate: (maximum, value) => utf8.encode(value).length <= maximum,
  });
  const sdkFixtures = await load("tests/fixtures/contracts/sdk-http.json");
  const auditRange = sdkFixtures.vectors.find(({ call }) => call === "get_audit_event_range");
  for (const vector of [...fixtures.schemas, ...assistant.schemas, {
    schema: "AuditEventRange", input: auditRange.response.body, valid: true,
  }]) {
    assert.equal(schemas[vector.schema].safeParse(vector.input).success, vector.valid, JSON.stringify(vector));
    if (!vector.runtimeOnly) {
      const validate = ajv.compile({ $defs: reference.$defs, $ref: `#/$defs/${vector.schema}` });
      assert.equal(validate(vector.input), vector.valid, JSON.stringify(vector));
    }
  }
});

test("assistant conflicts extend the known codes while v1 accepts unfamiliar errors", async () => {
  const { errors } = await load("tests/fixtures/contracts/sdk-http.json");
  const conflicts = errors.filter(({ status, kind }) => status === 409 && kind === "http");
  for (const code of ["key_taken", "review_expired", "source_review_required", "unchanged"]) {
    assert.ok(errorCodes.includes(code), code);
    assert.ok(conflicts.some((vector) => vector.code === code && !vector.retryable), code);
  }
  assert.ok(!errorCodes.includes("future_safe_code"));
  assert.ok(conflicts.some(({ code }) => code === "future_safe_code"));
  const apply = api.paths["/v1/assistant/apply"].post;
  assert.equal(apply.operationId, "applyAssistantWrite");
  assert.deepEqual(apply.parameters, [{
    name: "Idempotency-Key", in: "header", required: true, schema: { $ref: "#/components/schemas/IdempotencyKey" },
  }]);
  assert.equal(apply.requestBody.content["application/json"].schema.$ref, "#/components/schemas/AssistantApplyInput");
  assert.equal(apply.responses[200].content["application/json"].schema.$ref, "#/components/schemas/AssistantApplyReceipt");
  const ajv = new Ajv2020({ strictSchema: false });
  addFormats(ajv);
  assert.deepEqual(api.components.schemas.Error, reference.$defs.Error);
  assert.deepEqual(reference.$defs.Error.properties.error.properties.code["x-knownCodes"], errorCodes);
  const validate = ajv.compile(reference.$defs.Error);
  for (const { kind, code, body } of errors) {
    if (kind !== "http") continue;
    assert.equal(schemas.Error.parse(body).error.code, code);
    assert.ok(validate(body), code);
  }
});

test("reviewed assistant receipts match the requested action, target and revision", () => {
  const inputs = new Map(assistant.schemas.map(({ name, input }) => [name, input]));
  for (const { request, receipt, matches } of assistant.pairs) {
    const change = schemas.AssistantApplyInput.parse(inputs.get(request));
    const result = schemas.AssistantApplyReceipt.parse(inputs.get(receipt));
    assert.equal(matchesAssistantApplyReceipt(change, result), matches, request + " / " + receipt);
  }
});

test("audit range shape rejects noncanonical effects across the mutation ledger", async () => {
  const { vectors } = await load("tests/fixtures/contracts/sdk-http.json");
  const { body: events } = vectors.find(({ call }) => call === "get_audit_event_range").response;
  const [firstId] = events[1].effects[0];
  const [secondId] = events[6].effects[1];
  const [, , replacement] = events[2].effects[0];
  for (const [index, effects] of [
    [0, [...events[0].effects].reverse()],
    [0, [[firstId, firstId, replacement, 2_147_483_647, 1]]],
    [0, [[firstId, firstId, null, 1, 1]]],
    [1, [[firstId, secondId]]],
    [2, [[firstId, firstId, firstId]]],
    [6, [[firstId, firstId, replacement], [firstId, secondId, null]]],
    [6, [[firstId, firstId, firstId], [secondId, secondId, null]]],
    [6, [[firstId, firstId, replacement], [secondId, secondId, replacement]]],
    [7, [[firstId, firstId, replacement], [secondId, secondId, secondId]]],
    [7, [[firstId, firstId, firstId], [secondId, secondId, null]]],
    [8, [...events[8].effects].reverse()],
    [9, [[firstId, firstId]]],
    [11, [...events[11].effects].reverse()],
    [11, [[secondId, secondId], [firstId, firstId]]],
  ]) {
    assert.equal(schemas.AuditEventRange.safeParse([{ ...events[index], effects }]).success, false, events[index].operation);
  }
  assert.equal(schemas.AuditEventRange.safeParse([{
    ...events[11], effects: [[firstId, replacement], [secondId, secondId]],
  }]).success, true);
});

test("evidence withdrawal receipt bounds the combined set of IDs", () => {
  const maximum = limits.maxPage;
  const split = Math.floor(maximum / 2);
  const ids = Array.from({ length: maximum + 1 }, (_, index) =>
    `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`);
  const deleted_ids = ids.slice(0, split);

  assert.equal(schemas.EvidenceWithdrawalReceipt.safeParse({ deleted_ids, kept_ids: ids.slice(split, maximum) }).success, true);
  assert.equal(schemas.EvidenceWithdrawalReceipt.safeParse({ deleted_ids, kept_ids: ids.slice(split) }).success, false);
});

test("validation counts bytes, bounds depth and preserves metadata keys as data", () => {
  assert.equal(schemas.Add.safeParse({ user_id: "é".repeat(limits.user / 2), text: "valid" }).success, true);
  assert.equal(schemas.Add.safeParse({ user_id: "é".repeat(limits.user / 2 + 1), text: "valid" }).success, false);
  assert.equal(schemas.Add.safeParse({ user_id: "Fixture\u0085A", text: "valid" }).success, false);
  assert.equal(schemas.Add.safeParse({ user_id: "Fixture", text: "é".repeat(limits.text / 2 + 1) }).success, false);
  const special = JSON.parse('{"user_id":"Fixture","text":"valid","metadata":{"__proto__":{"value":1},"constructor":true}}');
  const result = schemas.Add.parse(special);
  assert.equal(Object.hasOwn(result.metadata, "__proto__"), true);
  assert.equal(result.metadata.__proto__.value, 1);
  assert.equal(schemas.Add.safeParse({ ...special, metadata: { value: "a".repeat(limits.metadata) } }).success, false);
  let deep = true;
  for (let level = 0; level < limits.metadataDepth; level += 1) deep = [deep];
  assert.equal(schemas.Add.safeParse({ ...special, metadata: { value: deep } }).success, false);
});

test("runtime metadata validation preserves JSON values and rejects incompatible nested values", () => {
  const base = { user_id: "fixture-scope", text: "synthetic metadata" };
  const accepted = [
    ["finite fraction", () => 1.25],
    ["maximum safe integer", () => Number.MAX_SAFE_INTEGER],
    ["minimum safe integer", () => Number.MIN_SAFE_INTEGER],
    ["ordinary record", () => ({ name: "fixture", flags: [true, null] })],
    ["null-prototype record", () => Object.assign(Object.create(null), { name: "fixture", count: 1 })],
  ];
  for (const [label, makeValue] of accepted) {
    const input = { ...base, metadata: { value: makeValue() } };
    const expected = { ...base, metadata: { value: makeValue() } };
    const parsed = schemas.Add.safeParse(input);
    assert.equal(parsed.success, true, label);
    assert.deepEqual(parsed.data, expected, label);
    assert.deepEqual(input, expected, label);
  }

  const rejected = [
    ["nested undefined", undefined],
    ["nested symbol", Symbol("fixture")],
    ["date prototype", new Date("2026-01-02T03:04:05.678Z")],
    ["custom record prototype", Object.assign(Object.create({ inherited: true }), { own: 1 })],
    ["positive infinity", Infinity],
    ["negative infinity", -Infinity],
    ["NaN", NaN],
    ["above maximum safe integer", Number.MAX_SAFE_INTEGER + 1],
    ["below minimum safe integer", Number.MIN_SAFE_INTEGER - 1],
    ["unsafe value inside an array record", [{ nested: Number.MAX_SAFE_INTEGER + 1 }]],
  ];
  for (const [label, value] of rejected) {
    const parsed = schemas.Add.safeParse({ ...base, metadata: { value } });
    assert.equal(parsed.success, false, label);
    assert.deepEqual(parsed.error.issues.map(({ path }) => path), [["metadata"]], label);
  }
});

test("canonical fingerprint applies defaults, sorts objects and keeps array order", () => {
  const base = { user_id: "Fixture", text: "fact" };
  assert.equal(addFingerprint(base), addFingerprint({ ...base, metadata: {} }));
  assert.equal(addFingerprint(base), "fbb12e0e633420f2503f783631eab7b1bdbbc50f94c769a48d89582849319107");

  const sourced = { user_id: "fixture-user", text: "synthetic receipt", source_ref: "Fixture.CaseSensitive-1" };
  const v2 = "28c7c063a66da74664ceb157bb7f49d5f2525667ca92067ab95f4be2b5f80f2e";
  assert.equal(addFingerprint(sourced), v2, "source-reference receipts keep the literal v2 domain fingerprint");
  assert.equal(addFingerprint({ ...sourced, metadata: {} }), v2, "omitted metadata uses the exact empty-object fingerprint");
  assert.equal(addFingerprint({ ...sourced, source_ref: "fixture.CaseSensitive-1" }),
    "7bf66d93995e218e69d2a3c232478ac280dc5dd10c08364f5b33e547d27b7414",
    "a case change in the source reference changes the fingerprint");

  assert.equal(canonicalJson({ b: [2, 1], a: { z: null, a: true } }), '{"a":{"a":true,"z":null},"b":[2,1]}');
  assert.notEqual(addFingerprint({ ...base, metadata: { tags: [1, 2] } }),
    addFingerprint({ ...base, metadata: { tags: [2, 1] } }));
  assert.throws(() => canonicalJson({ invalid: undefined }), /Expected a JSON value/);
});

test("cursor authenticates the exact position and scope", () => {
  const scope = { workspace: "synthetic-ws", user: "synthetic-user" };
  const position = { id: "f5d16d2b-b99e-4871-ba0f-74885843ddcf", created_at: "2026-01-02T03:04:05.678Z" };
  const cursors = listCursors("cursor-test-secret");
  const token = cursors.encode(scope, position);
  assert.equal(token, "eyJ2IjoxLCJzY29wZSI6IkV3RHRKNXQzbWVDMTBDUVNQX0dFY2FzYjEwMHdZV1doZS1HendJYm5TQU0iLCJpZCI6ImY1ZDE2ZDJiLWI5OWUtNDg3MS1iYTBmLTc0ODg1ODQzZGRjZiIsImNyZWF0ZWRfYXQiOiIyMDI2LTAxLTAyVDAzOjA0OjA1LjY3OFoifQ.niW1VuEr06fOuoSHj-ru39DJbcpylBnczFiuiqfzUmY",
    "list cursors issued before retention pagination still have the same wire encoding");
  assert.deepEqual(cursors.decode(scope, token), position);
  assert.equal(cursors.decode(scope, "bad"), undefined);
  assert.equal(cursors.decode(scope, "a".repeat(53) + "." + "a".repeat(43)), undefined);
  assert.equal(cursors.decode({ ...scope, user: "other" }, token), undefined);
  assert.equal(cursors.decode({ ...scope, workspace: "other" }, token), undefined);
  let workspaceReads = 0;
  const unconsultedScope = { ...scope, get workspace() { workspaceReads += 1; return scope.workspace; } };
  assert.equal(listCursors("rotated").decode(unconsultedScope, token), undefined);
  assert.equal(workspaceReads, 0, "Cursor authentication precedes scope evaluation");
  assert.ok(!Buffer.from(token.split(".")[0], "base64url").toString().includes(scope.user));
});

const internalCursor = {
  v: 1,
  scope: "synthetic-binding",
  id: "f5d16d2b-b99e-4871-ba0f-74885843ddcf",
  created_at: "2026-01-02T03:04:05.678Z",
};

test("cursor parses the exact internal v1 position", () => {
  const { id, created_at } = internalCursor;
  const order = [];
  const position = readCursorPosition(() => {
    order.push("payload");
    return JSON.stringify(internalCursor);
  }, () => {
    order.push("scope");
    return internalCursor.scope;
  });
  assert.deepEqual(position, { id, created_at }, "Cursor retains the exact record position and millisecond timestamp");
  assert.deepEqual(order, ["payload", "scope"]);
});

test("cursor rejects unsupported and invalid internal positions", () => {
  for (const [label, payload, scopeReads] of [
    ["unsupported version", JSON.stringify({ ...internalCursor, v: 2 }), 0],
    ["wrong scope binding", JSON.stringify({ ...internalCursor, scope: "other-synthetic-binding" }), 1],
    ["invalid ID", JSON.stringify({ ...internalCursor, id: "invalid" }), 1],
    ["invalid timestamp", JSON.stringify({ ...internalCursor, created_at: "invalid" }), 1],
    ["malformed JSON", "{", 0],
    ["null payload", "null", 0],
  ]) {
    let reads = 0;
    let decoded;
    assert.doesNotThrow(() => {
      decoded = readCursorPosition(() => payload, () => {
        reads += 1;
        return internalCursor.scope;
      });
    }, `Cursor handles ${label} without throwing`);
    assert.equal(decoded, undefined, `Cursor rejects ${label}`);
    assert.equal(reads, scopeReads, `Cursor evaluates scope only for supported decoded payloads: ${label}`);
  }
  const broken = () => { throw new Error("synthetic internal resolution failure"); };
  assert.equal(readCursorPosition(broken, () => internalCursor.scope), undefined, "Cursor guards payload resolution");
  assert.equal(readCursorPosition(() => JSON.stringify(internalCursor), broken), undefined, "Cursor guards scope resolution");
});

test("standalone configuration is explicit, bounded and import-safe", async () => {
  await assert.rejects(main(undefined), /Supply start, migrate or status/);
  const baseline = {
    MEMORY_DATABASE_URL: "postgresql://127.0.0.1/disposable",
    MEMORY_WORKSPACE_ID: "fixture",
    MEMORY_API_KEY: "A".repeat(32),
    MEMORY_CURSOR_SECRET: "B".repeat(32),
  };
  const settings = readSettings(baseline);
  assert.equal(settings.host, "127.0.0.1");
  assert.equal(settings.port, 8787);
  for (const [field, invalid] of [
    ["MEMORY_DATABASE_URL", "https://bad"],
    ["MEMORY_WORKSPACE_ID", "has space"],
    ["MEMORY_API_KEY", "short"],
    ["MEMORY_CURSOR_SECRET", baseline.MEMORY_API_KEY],
    ["MEMORY_PORT", "65536"],
    ["MEMORY_HOST", "hostname with space"],
  ]) {
    assert.throws(() => readSettings({ ...baseline, [field]: invalid }), new RegExp(field));
  }
});

const malformedDatabaseUrl = "postgresql://fixture:synthetic-config-marker@127.0.0.1:not-a-port/disposable";
const databaseUrlDiagnostic = "Set MEMORY_DATABASE_URL to a PostgreSQL connection URL.";

test("standalone configuration redacts the malformed PostgreSQL URL parser error", () => {
  assert.throws(() => new URL(malformedDatabaseUrl), { code: "ERR_INVALID_URL" });
  assert.throws(() => databaseUrl({ MEMORY_DATABASE_URL: malformedDatabaseUrl }), (error) => {
    assert.ok(error instanceof Error && error.message === databaseUrlDiagnostic,
      "malformed PostgreSQL URL must return the fixed settings error");
    assert.ok(!("input" in error) && !("cause" in error) && !error.stack?.includes("synthetic-config-marker"),
      "settings errors must omit parser input, cause and the synthetic credential marker");
    return true;
  });
});

test("standalone commands exit safely on a malformed PostgreSQL URL", () => {
  const env = {
    MEMORY_DATABASE_URL: malformedDatabaseUrl,
    MEMORY_WORKSPACE_ID: "fixture",
    MEMORY_API_KEY: "A".repeat(32),
    MEMORY_CURSOR_SECRET: "B".repeat(32),
    ...(process.env.NODE_V8_COVERAGE && { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE }),
  };
  for (const command of ["start", "status", "migrate"]) {
    const result = spawnSync(process.execPath, ["services/memory/dist/cli.js", command], {
      env, encoding: "utf8", timeout: 8_000, killSignal: "SIGKILL", maxBuffer: 4_096,
    });
    assert.ok(!result.error && result.status === 1 && result.signal === null,
      `${command} must exit 1 within the deadline without a signal`);
    assert.ok(result.stdout === "" && result.stderr === `${databaseUrlDiagnostic}\n`,
      `${command} must emit only the fixed database URL diagnostic`);
  }
});

test("consolidation planning preserves exact text, JSON equality and bounded evidence", () => {
  const base = { text: "Synthetic café", metadata: { group: { a: 1, b: [true, null] } }, source_ref: null, evidence_refs: null };
  const keep = { ...base, id: "fixture-keep", revision: "keep-revision" };
  const remove = { ...base, id: "fixture-remove", revision: "remove-revision", metadata: { group: { b: [true, null], a: 1 } } };
  const bare = {
    keep: { id: keep.id, revision: keep.revision },
    remove: { id: remove.id, revision: remove.revision },
    replacement: { text: base.text, metadata: base.metadata },
  };
  assert.deepEqual(planConsolidation(keep, remove), bare);
  const linkedKeep = { ...keep, source_ref: "Fixture.Source", evidence_refs: ["Fixture.First", "Fixture.Shared"] };
  const linkedRemove = { ...remove, source_ref: "Fixture.Source", evidence_refs: ["Fixture.Shared", "Fixture.Last"] };
  const withEvidence = {
    keep: { ...bare.keep, source_ref: linkedKeep.source_ref, evidence_refs: linkedKeep.evidence_refs },
    remove: { ...bare.remove, source_ref: linkedRemove.source_ref, evidence_refs: linkedRemove.evidence_refs },
    replacement: { ...bare.replacement, source_ref: linkedKeep.source_ref,
      evidence_refs: ["Fixture.First", "Fixture.Shared", "Fixture.Last"] },
  };
  assert.deepEqual(planConsolidation(linkedKeep, linkedRemove), withEvidence);
  assert.equal(planConsolidation(keep, linkedRemove).replacement.source_ref, "Fixture.Source");
  assert.equal(planConsolidation(linkedKeep, remove).replacement.source_ref, "Fixture.Source");
  for (const ineligible of [
    { ...remove, text: base.text.normalize("NFD") },
    { ...remove, metadata: { group: { a: 1, b: [null, true] } } },
    { ...linkedRemove, source_ref: "fixture.Source" },
    { ...linkedRemove, evidence_refs: Array.from({ length: 7 }, (_, i) => "Fixture.More-" + i) },
  ]) {
    assert.equal(planConsolidation(linkedKeep, ineligible), undefined);
  }
});

test("semantic provider configuration is explicit and remains on an operator-controlled loopback origin", () => {
  const env = { MEMORY_OLLAMA_URL: "http://127.0.0.1:11434", MEMORY_OLLAMA_MODEL: "fixture-model", MEMORY_OLLAMA_DIMENSIONS: "3" };
  assert.equal(ollamaEmbedding({}), undefined);
  const provider = ollamaEmbedding(env);
  assert.equal(provider.dimensions, 3);
  assert.match(provider.identity, /^[a-f0-9]{64}$/);
  assert.equal(provider.identity, ollamaEmbedding({ ...env, MEMORY_OLLAMA_URL: env.MEMORY_OLLAMA_URL + "/" }).identity);
  assert.notEqual(provider.identity, ollamaEmbedding({ ...env, MEMORY_OLLAMA_URL: "http://[::1]:11434" }).identity);
  assert.notEqual(provider.identity, ollamaEmbedding({ ...env, MEMORY_OLLAMA_GENERATION: "2" }).identity);
  for (const invalid of [
    { MEMORY_OLLAMA_MODEL: env.MEMORY_OLLAMA_MODEL },
    { MEMORY_OLLAMA_GENERATION: "2" },
    { ...env, MEMORY_OLLAMA_URL: "http://example.test:11434" },
    { ...env, MEMORY_OLLAMA_URL: "http://127.0.0.1:99999" },
    { ...env, MEMORY_OLLAMA_URL: "http://:@127.0.0.1:11434" },
    { ...env, MEMORY_OLLAMA_URL: "http://127.0.0.1:11434/custom" },
    { ...env, MEMORY_OLLAMA_MODEL: undefined },
    { ...env, MEMORY_OLLAMA_MODEL: "a cloud model" },
    { ...env, MEMORY_OLLAMA_MODEL: "fixture-model:cloud" },
    { ...env, MEMORY_OLLAMA_DIMENSIONS: undefined },
    { ...env, MEMORY_OLLAMA_DIMENSIONS: "NaN" },
    { ...env, MEMORY_OLLAMA_DIMENSIONS: "1" },
    { ...env, MEMORY_OLLAMA_DIMENSIONS: "4097" },
    { ...env, MEMORY_OLLAMA_GENERATION: "a generation" },
  ]) {
    assert.throws(() => ollamaEmbedding(invalid), /Set a loopback MEMORY_OLLAMA_URL/);
  }
});

test("the loopback embedding adapter bounds and validates provider HTTP responses", async () => {
  let sent;
  let status = 200;
  let parts;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    sent = { path: request.url, method: request.method, body: JSON.parse(Buffer.concat(chunks)) };
    response.writeHead(status, { location: "/must-not-redirect", "content-type": "application/json" });
    for (const part of parts) response.write(part);
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const provider = ollamaEmbedding({
      MEMORY_OLLAMA_URL: `http://127.0.0.1:${server.address().port}`,
      MEMORY_OLLAMA_MODEL: "fixture-embed", MEMORY_OLLAMA_DIMENSIONS: "3",
    });
    parts = ['{"embeddings":', "[[1,2,3]]}"];
    assert.deepEqual(await provider.embed("fixture input"), [1, 2, 3]);
    assert.deepEqual(sent, { path: "/api/embed", method: "POST", body: { model: "fixture-embed", input: "fixture input", truncate: false } });
    for (const raw of ['{"embeddings":[]}', '{"embeddings":null}', '{"embeddings":[[1],[2]]}', '{}', 'null', 'bad JSON',
      " ".repeat(257 * 1024), Buffer.from([255])]) {
      parts = [raw];
      await assert.rejects(provider.embed("fixture input"));
    }
    status = 302;
    parts = [""];
    await assert.rejects(provider.embed("fixture input"));
    assert.equal(sent.path, "/api/embed");
    status = 500;
    await assert.rejects(provider.embed("fixture input"));
    status = 204;
    await assert.rejects(provider.embed("fixture input"));
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
});

test("normalized embeddings reject invalid coordinates and use cosine similarity", () => {
  assert.deepEqual(normalizeEmbedding([3, 4], 2), [0.6, 0.8]);
  assert.equal(embeddingSimilarity([1, 0], [0.6, 0.8]), 0.6);
  assert.equal(embeddingSimilarity([0, -1], [0.6, 0.8]), -0.8);
  for (const extreme of [Number.MIN_VALUE, Number.MAX_VALUE]) {
    assert.deepEqual(normalizeEmbedding([extreme, -extreme], 2), [1 / Math.SQRT2, -1 / Math.SQRT2]);
  }
  for (const vector of [undefined, { 0: 1, 1: 0 }, [1], [1, ,], [1, NaN], [1, Infinity], [0, 0],
    ["1", 0]]) {
    assert.equal(normalizeEmbedding(vector, 2), undefined);
  }
});
