import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { createMemoryApp } from "@lucidnodes/memory-server";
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
