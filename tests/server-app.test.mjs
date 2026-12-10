import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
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

test("every memory operation enforces its role before parsing inputs or accessing dependencies", async (t) => {
  const expected = {
    read: [
      "listMemories", "searchMemories", "semanticIndexCoverage", "filteredSemanticIndexCoverage",
      "discoverConsolidationCandidates", "previewConsolidation", "previewRetention", "lookupEvidence",
      "previewEvidenceWithdrawal", "refreshProfile", "getMemory", "getPreviousMemory", "getMemoryHistory",
    ],
    write: ["addMemory", "indexMemory", "patchMemory", "deleteMemory"],
    admin: ["decideConsolidation", "applyRetention", "applyEvidenceWithdrawal"],
  };
  const roles = ["read", "write", "admin"];
  const workspace = "synthetic-workspace";
  const keyFor = (role) => `synthetic-${role}-${"a".repeat(32)}`;
  const cursorSecret = "synthetic-permission-cursor-secret";
  const entries = [...roles, "unscoped"].map((role) => ({
    key_sha256: createHash("sha256").update(keyFor(role)).digest("hex"),
    principal_id: "synthetic-host",
    workspace_id: workspace,
    ...(role === "unscoped" ? {} : { role }),
  }));
  const accesses = [];
  const pool = new Proxy({}, {
    get(_target, property) {
      accesses.push(property);
      throw new Error("This test must never access PostgreSQL.");
    },
  });
  const server = createServer(createMemoryApp({
    pool, cursorSecret, credentialRegistry: createCredentialRegistry(entries, cursorSecret),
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
    const path = operation.path.replace("{id}", "69c05955-a80a-449c-97da-ba08a2c907e8");
    if (!operation.protected) {
      assert.ok(!operation.errors.includes(403));
      error(await request(address, path + "?malformed", { method }), 400, "validation_error");
      continue;
    }
    const minimum = roles.findIndex((role) => expected[role].includes(operation.id));
    assert.equal(operation.permission, roles[minimum], operation.id);
    assert.ok(operation.errors.includes(403));
    error(await request(address, path + "?malformed", { method }), 401, "unauthenticated");
    for (const [index, role] of [...roles, "unscoped"].entries()) {
      const response = await request(address, path + "?malformed", { method, key: keyFor(role) });
      if (index < minimum) {
        assert.equal(error(response, 403, "forbidden"), "This credential cannot perform the requested operation.");
      } else {
        error(response, 400, "validation_error");
      }
    }
  }
  assert.deepEqual(accesses, []);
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
