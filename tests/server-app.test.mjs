import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import express from "express";
import { operations } from "@lucidllm/memory-contracts";
import { createCredentialRegistry, createMemoryApp } from "@lucidllm/memory-server";
import { closeServer, error, listen, request } from "./integration/service-fixture.mjs";
import { handleRequestError, requireAuthority } from "../packages/server/dist/app.js";

test("server rejects invalid operator principals before accessing PostgreSQL", () => {
  const principal = { key: "synthetic-startup-key", workspace: "synthetic-workspace" };
  const cursorSecret = "synthetic-startup-cursor-secret";
  const cases = [
    ["empty key", [{ ...principal, key: "" }]],
    ["empty workspace", [{ ...principal, workspace: "" }]],
    ["duplicate key", [principal, { ...principal, workspace: "other-synthetic-workspace" }]],
  ];
  let accesses = 0;
  const pool = new Proxy({}, {
    get() {
      accesses += 1;
      throw new Error("The startup test does not permit database access.");
    },
  });
  const events = [];
  const log = (event) => events.push(event);
  for (const [name, principals] of cases) {
    assert.throws(() => createMemoryApp({ pool, principals, cursorSecret, log }),
      (failure) => failure instanceof Error && failure.message === "Invalid principal configuration." &&
        !("cause" in failure), name);
  }
  assert.equal(typeof createMemoryApp({
    pool, principals: [principal, { ...principal, key: "other-synthetic-startup-key" }], cursorSecret, log,
  }), "function", "Distinct credentials for one workspace are allowed.");
  assert.equal(accesses, 0);
  assert.equal(events.length, 0);
});

test("server requires resolved workspace authority for scoped operations", () => {
  const trusted = "synthetic-resolved-workspace";
  assert.equal(requireAuthority(trusted), trusted);
  for (const value of [undefined, null, "", { workspace: trusted }]) {
    assert.throws(() => requireAuthority(value), (failure) => failure instanceof Error &&
      failure.status === 401 && failure.code === "unauthenticated" &&
      failure.message === "A valid bearer credential is required." && !("cause" in failure),
    "Absent or invalid internal scope must have a fixed authority refusal.");
  }
});

test("embedded history retention configuration requires a supported duration and time capture", () => {
  const options = { pool: {}, principals: [], cursorSecret: "synthetic-cursor-secret", pointInTimeReads: true };
  const invalid = { message: "History retention requires point-in-time reads and a duration of 1 to 3650 days." };
  for (const historyRetentionDays of [null, "1", 0, -1, 1.5, NaN, 3651]) {
    assert.throws(() => createMemoryApp({ ...options, historyRetentionDays }), invalid);
  }
  for (const pointInTimeReads of [false, "false"]) {
    assert.throws(() => createMemoryApp({ ...options, pointInTimeReads, historyRetentionDays: 1 }), invalid);
  }
  for (const historyRetentionDays of [undefined, 1, 3650]) {
    assert.equal(typeof createMemoryApp({ ...options, historyRetentionDays }), "function");
  }
});

test("every protected operation enforces its role before parsing inputs or accessing dependencies", async (t) => {
  const expected = {
    read: [
      "listMemories", "searchMemories", "semanticIndexCoverage", "filteredSemanticIndexCoverage",
      "discoverConsolidationCandidates", "previewConsolidation", "previewRetention", "lookupEvidence",
      "previewEvidenceWithdrawal", "refreshProfile", "getMemory", "getPreviousMemory", "getMemoryHistory",
    ],
    write: ["addMemory", "indexMemory", "patchMemory", "deleteMemory"],
    admin: ["decideConsolidation", "applyRetention", "applyEvidenceWithdrawal", "setHistoryHold", "pruneHistory", "eraseMemory"],
    assistant_writer: ["resolveAssistantKey", "applyAssistantWrite"],
    auditor: ["getAuditEventHeader", "getAuditEventRange"],
  };
  const roles = ["read", "write", "admin"];
  const workspace = "synthetic-workspace";
  const keyFor = (role) => `synthetic-${role}-${"a".repeat(32)}`;
  const cursorSecret = "synthetic-permission-cursor-secret";
  const fileRoles = [...roles, "unscoped", "auditor", "assistant_writer"];
  const entries = fileRoles.map((role) => ({
    key_sha256: createHash("sha256").update(keyFor(role)).digest("hex"),
    principal_id: "synthetic-host",
    workspace_id: workspace,
    ...(role === "unscoped" ? {} : { role }),
    ...(role === "auditor" || role === "assistant_writer" ? { user_id: "synthetic-subject" } : {}),
    ...(role === "assistant_writer" ? { namespace: "preferences" } : {}),
  }));
  const accesses = [];
  const pool = new Proxy({}, {
    get(_target, property) {
      accesses.push(property);
      throw new Error("This test must never access PostgreSQL.");
    },
  });
  const registry = createCredentialRegistry(entries, cursorSecret);
  const server = createServer(createMemoryApp({
    pool, cursorSecret, credentialRegistry: { authenticate(key) {
      return key === keyFor("malformed-adapter")
        ? { id: "synthetic-host", workspace, role: null }
        : registry.authenticate(key);
    } },
    accepting() {
      accesses.push("readiness");
      return false;
    },
  }));
  const address = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => closeServer(server));
  const protectedOperations = operations.filter((operation) => operation.protected);
  assert.deepEqual(protectedOperations.map(({ id }) => id).sort(), Object.values(expected).flat().sort());

  for (const operation of operations) {
    const method = operation.method.toUpperCase();
    const path = operation.path.replace("{id}", "69c05955-a80a-449c-97da-ba08a2c907e8").replace("{sequence}", "1");
    if (!operation.protected) {
      assert.ok(!operation.errors.includes(403));
      error(await request(address, path + "?malformed", { method }), 400, "validation_error");
      continue;
    }
    const required = Object.keys(expected).find((role) => expected[role].includes(operation.id));
    assert.equal(operation.permission, required, operation.id);
    assert.ok(operation.errors.includes(403));
    error(await request(address, path + "?malformed", { method }), 401, "unauthenticated");
    for (const [index, role] of [...fileRoles, "malformed-adapter"].entries()) {
      const response = await request(address, path + "?malformed", { method, key: keyFor(role) });
      const allowed = roles.includes(required) ? index <= roles.length && index >= roles.indexOf(required) : role === required;
      if (!allowed) {
        assert.equal(error(response, 403, "forbidden"), "This credential cannot perform the requested operation.");
      } else {
        error(response, 400, "validation_error");
      }
    }
  }
  assert.deepEqual(accesses, []);
});

test("assistant resolution checks the user and namespace before readiness and sends one scoped query", async (t) => {
  const { schemas } = JSON.parse(await readFile("tests/fixtures/contracts/assistant.json", "utf8"));
  const input = schemas.find(({ name }) => name === "resolve").input;
  const cursorSecret = "synthetic-permission-cursor-secret";
  const key = "synthetic-assistant-" + "a".repeat(32);
  const workspace = "synthetic-workspace";
  const credentialRegistry = createCredentialRegistry([{
    key_sha256: createHash("sha256").update(key).digest("hex"), principal_id: "synthetic-host",
    workspace_id: workspace, role: "assistant_writer", user_id: input.user_id, namespace: input.namespace,
  }], cursorSecret);
  const queries = [];
  let checks = 0;
  let rows = [];
  const server = createServer(createMemoryApp({
    credentialRegistry, cursorSecret,
    readiness: { isReady() { checks++; return true; } },
    pool: { async query(sql, params) { queries.push({ sql, params }); return { rows }; } },
  }));
  const base = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => closeServer(server));
  const resolve = (body, options) => request(base, "/v1/assistant/resolve", { method: "POST", key, body, ...options });
  for (const vector of schemas.filter(({ schema, valid }) => schema === "AssistantResolveInput" && !valid)) {
    error(await resolve(vector.input), 400, "validation_error");
  }
  error(await request(base, "/v1/assistant/resolve?limit=1", { method: "POST", key, body: input }), 400, "validation_error");
  error(await resolve(input, { headers: { "content-type": "text/plain" } }), 415, "unsupported_media_type");
  error(await resolve({ ...input, key: "a".repeat(65_536) }), 413, "payload_too_large");
  error(await resolve({ ...input, user_id: "Demo" }), 403, "forbidden");
  error(await resolve({ ...input, namespace: "settings" }), 403, "forbidden");
  assert.equal(checks, 0);
  assert.deepEqual(queries, []);
  assert.deepEqual((await resolve(input)).body, { state: "absent" });
  const live = schemas.find(({ name }) => name === "live").input;
  rows = [{ id: live.id, revision: live.revision, retired: false }];
  assert.deepEqual((await resolve(input)).body, live);
  rows[0].retired = true;
  assert.deepEqual((await resolve(input)).body, { state: "retired" });
  assert.equal(queries.length, 3);
  for (const { sql, params } of queries) {
    assert.deepEqual(params, [workspace, input.user_id, input.namespace, input.key]);
    for (const value of params) assert.ok(!sql.includes(value));
  }
});

test("assistant apply validates before readiness and binds the original authority across reloads", async (t) => {
  const { schemas } = JSON.parse(await readFile("tests/fixtures/contracts/assistant.json", "utf8"));
  const input = schemas.find(({ name }) => name === "create").input;
  const cursorSecret = "synthetic-permission-cursor-secret";
  const key = "synthetic-assistant-" + "a".repeat(32);
  const writer = {
    key_sha256: createHash("sha256").update(key).digest("hex"), principal_id: "synthetic-host",
    workspace_id: "synthetic-workspace", role: "assistant_writer", user_id: input.user_id, namespace: input.namespace,
  };
  const credentialRegistry = createCredentialRegistry([writer], cursorSecret);
  let checks = 0;
  let connections = 0;
  let replacement;
  const server = createServer(createMemoryApp({
    credentialRegistry, cursorSecret,
    pool: { connect() { connections++; throw new Error("Unexpected transaction"); } },
    readiness: { isReady() {
      checks++;
      if (!replacement) return false;
      credentialRegistry.replace(replacement);
      return true;
    } },
  }));
  const base = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => closeServer(server));
  const route = "/v1/assistant/apply";
  const apply = (body, options) => request(base, route, { method: "POST", key, replay: "create", body, ...options });
  for (const vector of schemas.filter(({ schema, valid }) => schema === "AssistantApplyInput" && !valid)) {
    error(await apply(vector.input), 400, "validation_error");
  }
  for (const replay of [undefined, "invalid key", "x".repeat(129)]) {
    error(await apply(input, { replay }), 400, "validation_error");
  }
  error(await request(base, route + "?limit=1", { method: "POST", key, replay: "create", body: input }), 400, "validation_error");
  error(await apply(input, { headers: { "content-type": "text/plain" } }), 415, "unsupported_media_type");
  error(await apply({ ...input, text: "x".repeat(65_536) }), 413, "payload_too_large");
  error(await apply({ ...input, user_id: "Demo" }), 403, "forbidden");
  error(await apply({ ...input, namespace: "settings" }), 403, "forbidden");
  assert.equal(checks, 0);
  error(await apply(input), 503, "unavailable");
  for (const change of [{ workspace_id: "other" }, { principal_id: "other" }, { user_id: "other" }, { namespace: "other" }]) {
    replacement = [{ ...writer, ...change }];
    error(await apply(input), 403, "forbidden");
    credentialRegistry.replace([writer]);
  }
  replacement = [];
  error(await apply(input), 401, "unauthenticated");
  assert.equal(checks, 6);
  assert.equal(connections, 0);
});

test("auditor requests bind the explicit subject before readiness and validate bigint sequences", async (t) => {
  const cursorSecret = "synthetic-permission-cursor-secret";
  const key = "synthetic-auditor-" + "a".repeat(32);
  const credentialRegistry = createCredentialRegistry([{
    key_sha256: createHash("sha256").update(key).digest("hex"), principal_id: "synthetic-auditor",
    workspace_id: "synthetic-workspace", role: "auditor", user_id: "Synthetic Subject",
  }], cursorSecret);
  let readyChecks = 0;
  const server = createServer(createMemoryApp({
    pool: {}, credentialRegistry, cursorSecret,
    accepting() { readyChecks += 1; return false; },
  }));
  const address = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => closeServer(server));
  const path = (sequence, user = "Synthetic Subject") => `/v1/audit/events/${sequence}?${new URLSearchParams({ user_id: user })}`;
  error(await request(address, path("1", "synthetic subject"), { key }), 403, "forbidden");
  error(await request(address, path("1") + "&workspace_id=synthetic-workspace", { key }), 400, "validation_error");
  error(await request(address, path("1") + "&user_id=Synthetic+Subject", { key }), 400, "validation_error");
  for (const sequence of ["0", "01", "-1", "1.0", "1e0", "9223372036854775808", "10000000000000000000", "1%0A", "%2F"]) {
    error(await request(address, path(sequence), { key }), 400, "validation_error");
  }
  assert.equal(readyChecks, 0);
  for (const sequence of ["1", "9223372036854775807"]) {
    error(await request(address, path(sequence), { key }), 503, "unavailable");
  }
  assert.equal(readyChecks, 2);
});

test("auditor range accepts only complete scoped sequences with safe effects", async (t) => {
  const cursorSecret = "synthetic-permission-cursor-secret";
  const key = "synthetic-auditor-" + "a".repeat(32);
  const workspace = "synthetic-workspace";
  const user = "Synthetic Subject";
  const credentialRegistry = createCredentialRegistry([{
    key_sha256: createHash("sha256").update(key).digest("hex"), principal_id: "synthetic-auditor",
    workspace_id: workspace, role: "auditor", user_id: user,
  }], cursorSecret);
  const id = "00000000-0000-4000-8000-000000000001";
  const makeRow = (sequence) => ({
    workspace_id: workspace, user_id: user, sequence, format_version: 2, operation: "memory.created",
    occurred_at: new Date("2026-01-02T03:04:05.678Z"), principal_id: "synthetic-writer",
    previous_hash: "0".repeat(64), event_hash: "a".repeat(64), approval_digest: null, effects: [[id, id]],
    ignored_storage_field: "synthetic private detail",
  });
  const queries = [];
  let ready = true;
  let queryFailure;
  let rows = [makeRow("9"), makeRow("10")];
  const server = createServer(createMemoryApp({
    pool: { async query(sql, values) {
      queries.push({ sql, values });
      if (queryFailure) throw queryFailure;
      return { rows };
    } },
    credentialRegistry, cursorSecret, readiness: { isReady: () => ready, invalidate() { ready = false; } },
  }));
  const address = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => closeServer(server));
  const path = (start, end, subject = user) => "/v1/audit/events?" + new URLSearchParams({
    user_id: subject, start_sequence: start, end_sequence: end,
  });
  const read = (target) => request(address, target, { key });
  error(await read(path("8", "10", "Unbound Subject")), 403, "forbidden");
  for (const bounds of [["0", "0"], ["2", "1"], ["1", "1002"], ["01", "2"], ["bad", "2"],
    ["1", "9223372036854775808"], ["0", "10\n"], ["0", "1.0"]]) {
    error(await read(path(...bounds)), 400, "validation_error");
  }
  error(await read(path("8", "10") + "&workspace_id=untrusted"), 400, "validation_error");
  error(await read(path("8", "10") + "&end_sequence=10"), 400, "validation_error");
  assert.equal(queries.length, 0);
  const result = await read(path("8", "10"));
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.map(({ sequence }) => sequence), ["9", "10"]);
  assert.equal(Object.keys(result.body[0]).length, 11);
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /ORDER BY event\.sequence/);
  assert.deepEqual(queries[0].values, [workspace, user, "8", "10"]);
  rows = [makeRow("9"), makeRow("11")];
  error(await read(path("8", "10")), 404, "not_found");
  rows = [makeRow("9"), { ...makeRow("10"), workspace_id: "another-workspace" }];
  error(await read(path("8", "10")), 404, "not_found");
  rows = [makeRow("9"), { ...makeRow("10"), operation: "evidence.withdrawn", format_version: 1,
    approval_digest: "b".repeat(64), effects: [[id, id, "synthetic private detail", 0, 0]] }];
  error(await read(path("8", "10")), 500, "internal_error");
  queryFailure = Object.assign(new Error("synthetic storage detail"), { code: "ECONNREFUSED" });
  error(await read(path("8", "10")), 503, "unavailable");
  const queried = queries.length;
  error(await read(path("8", "10")), 503, "unavailable");
  assert.equal(queries.length, queried);
});

test("mounted authenticator logs fixed route templates for protected namespaces", async (t) => {
  const events = [];
  const app = express();
  app.use("/gateway/:tenant", createMemoryApp({ pool: {}, principals: [], cursorSecret: "synthetic-cursor-secret",
    log: (event) => events.push(event) }));
  const server = createServer(app);
  const address = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => closeServer(server));

  error(await request(address, "/gateway/Private-Tenant/v1/memories?user_id=private-subject"), 401, "unauthenticated");
  error(await request(address, "/gateway/Private-Tenant/v1/audit/events/1?user_id=private-subject"), 401, "unauthenticated");
  assert.deepEqual(events.map(({ route }) => route), ["/v1/memories", "/v1/audit"]);
  assert.ok(!JSON.stringify(events).includes("Private-Tenant"));
  assert.ok(!JSON.stringify(events).includes("private-subject"));
});

test("server maps body dependency failures to exact correlated safe responses", () => {
  const requestId = "dd423a20-c85a-4fa8-be79-1d3b1aadfc48";
  const privateMessage = "Synthetic private dependency detail";
  for (const [type, statusCode, code, message] of [
    ["entity.too.large", 413, "payload_too_large", "The request exceeds the size limit."],
    ["encoding.unsupported", 415, "unsupported_media_type", "Send uncompressed UTF-8 application/json."],
    ["request.aborted", 400, "validation_error", "Check the request fields."],
    ["request.size.invalid", 400, "validation_error", "Check the request fields."],
    ["unknown", 500, "internal_error", "The request could not be completed."],
  ]) {
    const writes = [];
    const response = {
      headersSent: false,
      locals: {},
      setHeader(name, value) { writes.push(["setHeader", name, value]); },
      getHeader(name) {
        assert.equal(name, "X-Request-Id");
        return requestId;
      },
      status(value) { writes.push(["status", value]); return this; },
      json(value) { writes.push(["json", value]); return this; },
    };
    const failure = Object.assign(new Error(privateMessage, { cause: new Error(privateMessage) }), { type });
    handleRequestError(failure, {}, response, () => assert.fail("An unsent response must be handled once."));
    assert.ok(isDeepStrictEqual(writes, [
      ["status", statusCode], ["json", { error: { code, message, request_id: requestId } }],
    ]), `The dependency outcome ${type} must expose only its safe correlated response.`);
    assert.ok(isDeepStrictEqual(response.locals, { errorCode: code }), "Only the fixed error code is added to request metadata.");
  }
});

test("server delegates a failed started response once with a safe error", () => {
  const original = new Error("Synthetic original failure details", { cause: new Error("Synthetic cause") });
  const response = new Proxy(Object.freeze({ headersSent: true }), {
    get(target, key) {
      assert.equal(key, "headersSent", "The error adapter cannot touch a response already started.");
      return Reflect.get(target, key);
    },
    set() {
      assert.fail("The error adapter cannot write to a response already started.");
    },
  });
  const next = [];
  handleRequestError(original, {}, response, (error) => next.push(error));
  assert.equal(next.length, 1);
  const [failure] = next;
  assert.ok(failure instanceof Error && failure !== original &&
    failure.message === "The response could not be completed." && !("cause" in failure) &&
    !String(failure.stack).includes(original.message) && !String(failure.stack).includes(original.cause.message),
  "A started response must delegate a fresh safe error.");
});
