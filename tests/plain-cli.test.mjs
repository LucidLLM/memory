import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { MemoryApiError } from "@lucidllm/memory";
import { formatFailure, main as plainMain } from "../examples/plain/dist/cli.js";
import { withdrawEvidence } from "../examples/plain/dist/withdraw-evidence.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../examples/plain/dist/cli.js", import.meta.url));
const id = "34e7b109-7c67-4685-aec4-575a28d43ab7";
const revision = "72e74645-ab5c-4808-b69f-b7b653ee597e";
const requestId = "aace788a-23ec-41ba-a684-dee69bb71ca9";
const date = "2026-01-02T03:04:05.000Z";
const user = "fixture-cli-user";
const apiKey = "synthetic-plain-cli-key";
const suppliedKey = "synthetic-plain-cli-replay";
const memory = "/v1/memories";
const scoped = (path) => path + "?user_id=" + user;
const endpoint = scoped(memory + "/" + id);
const visible = {
  id, userId: user, text: "Synthetic record text", metadata: { kind: "Synthetic record metadata" },
  createdAt: date, updatedAt: date, sourceRef: "Fixture.Plain-Origin", revision,
};
const record = {
  id, user_id: user, text: visible.text, metadata: visible.metadata, created_at: date, updated_at: date,
  source_ref: visible.sourceRef, revision,
};
const editedText = "Synthetic edited text";
const createdText = "Synthetic create text";
const query = "Synthetic recall query";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const receipt = { id, createdAt: date };
const usage = "Use status, add TEXT, search QUERY, list, get ID, show ID, update ID TEXT, or delete ID.";

const request = (method, path, { body, key = null, authenticated = true } = {}) =>
  ({ method, path, body, key, authorization: authenticated ? `Bearer ${apiKey}` : null });
const reply = (status, body) => ({ status, body });

test("withdrawal example requires configuration before calling Memory", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch");
  const missingSettings = /Set MEMORY_BASE_URL and MEMORY_API_KEY for the disposable service/;
  await assert.rejects(withdrawEvidence({ MEMORY_API_KEY: apiKey }), missingSettings);
  await assert.rejects(withdrawEvidence({ MEMORY_BASE_URL: "http://127.0.0.1:8787" }), missingSettings);
  assert.equal(fetch.mock.callCount(), 0);
  const launcher = fileURLToPath(new URL("../examples/plain/dist/withdraw-evidence.js", import.meta.url));
  const env = process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {};
  await assert.rejects(run(process.execPath, [launcher], { env, timeout: 5_000 }), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.match(JSON.parse(error.stderr).error, missingSettings);
    return true;
  });
});

function assertJsonLine(text, expected, description) {
  assert.ok(text.endsWith("\n") && !text.slice(0, -1).includes("\n"), description);
  let actual;
  try {
    actual = JSON.parse(text);
  } catch {
    assert.fail(description);
  }
  assert.ok(isDeepStrictEqual(actual, expected), description);
}

async function openPlainCli(t) {
  const staged = [];
  const observed = [];
  const server = createServer((incoming, outgoing) => {
    const call = {
      method: incoming.method, path: incoming.url, body: undefined,
      key: incoming.headers["idempotency-key"] ?? null, authorization: incoming.headers.authorization ?? null,
    };
    observed.push(call);
    const chunks = [];
    incoming.on("data", (chunk) => { chunks.push(chunk); });
    incoming.on("end", () => {
      call.body = Buffer.concat(chunks).toString();
      const response = staged.shift() ?? reply(500, { error: { code: "internal_error", message: "Fixture mismatch", request_id: requestId } });
      outgoing.writeHead(response.status, { "Content-Type": "application/json", "X-Request-Id": requestId });
      outgoing.end(response.body === undefined ? undefined : JSON.stringify(response.body));
    });
  });
  t.after(() => {
    if (!server.listening) return;
    return new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });
  const listening = once(server, "listening", { signal: t.signal });
  server.listen(0, "127.0.0.1");
  await listening;
  const base = `http://127.0.0.1:${server.address().port}`;
  const env = { PATH: process.env.PATH, LANG: "C.UTF-8", MEMORY_BASE_URL: base, MEMORY_API_KEY: apiKey, MEMORY_USER_ID: user };
  const coverage = process.env.NODE_V8_COVERAGE;
  if (coverage) env.NODE_V8_COVERAGE = coverage;

  function commandEnvironment({ createKey, omit, settings }) {
    const supplied = { ...env, ...settings };
    if (createKey !== undefined) supplied.MEMORY_IDEMPOTENCY_KEY = createKey;
    if (omit !== undefined) delete supplied[omit];
    return supplied;
  }

  async function exchange(steps, execute, label) {
    const before = observed.length;
    staged.push(...steps.map(([, response]) => response));
    const [outcome] = await Promise.allSettled([execute()]);
    assert.equal(staged.length, 0, "every scripted response was used");
    const calls = observed.slice(before);
    assert.equal(calls.length, steps.length,
      label ? `the CLI sends only the expected requests: ${label}` : "the CLI sends only the expected requests");
    for (const [index, [expected]] of steps.entries()) {
      const actual = calls[index];
      let body;
      try {
        body = actual.body ? JSON.parse(actual.body) : undefined;
      } catch {
        assert.fail("the CLI request body is valid JSON");
      }
      const key = expected.key instanceof RegExp ? actual.key : expected.key;
      if (expected.key instanceof RegExp) {
        assert.ok(typeof actual.key === "string" && expected.key.test(actual.key), "the SDK generates a UUID create key");
      }
      assert.ok(isDeepStrictEqual({ ...actual, body }, { ...expected, key }),
        "the CLI forwards the exact path, scope, headers and body");
    }
    if (outcome.status === "rejected") throw outcome.reason;
    return outcome.value;
  }

  function call(args, steps, options = {}) {
    return exchange(steps, () => plainMain(args, commandEnvironment(options)), options.label);
  }

  async function invoke(args, steps, output, options = {}) {
    const { failure, preload, label } = options;
    const { exit, outcome } = await exchange(steps, async () => {
      try {
        const nodeArgs = ["--enable-source-maps", ...(preload === undefined ? [] : ["--import", preload]), cli, ...args];
        const result = await run(process.execPath, nodeArgs,
          { env: commandEnvironment(options), signal: t.signal, timeout: 12_000, killSignal: "SIGKILL", maxBuffer: 16_384 });
        return { exit: 0, outcome: result };
      } catch (error) {
        assert.ok(Number.isInteger(error.code) && !error.signal, "the CLI exits within the execution and output limits");
        return { exit: error.code, outcome: error };
      }
    }, label);
    assert.equal(exit, failure === undefined ? 0 : 1);
    if (failure !== undefined) {
      assert.ok(outcome.stdout === "", "a failed CLI command emits no stdout");
      assert.ok(outcome.stderr === JSON.stringify(failure) + "\n",
        label ? `CLI stderr contains only the expected safe error envelope: ${label}` : "CLI stderr contains only the expected safe error envelope");
    } else {
      assert.ok(outcome.stderr === "", "a successful CLI command emits no stderr");
      assertJsonLine(outcome.stdout, output, args[0] === "get" ? "get prints only the record ID" : "CLI stdout contains only the expected JSON");
    }
  }

  return { invoke, call };
}

test("plain CLI entrypoint sends scoped requests and prints only explicitly requested data", { timeout: 45_000 }, async (t) => {
  const { invoke } = await openPlainCli(t);
  const step = (method, path, response, options) => [request(method, path, options), response];
  await invoke(["status"], [step("GET", "/health", reply(200, { status: "ok" }), { authenticated: false }),
    step("GET", "/ready", reply(200, { status: "ok" }), { authenticated: false })], { health: "ok", readiness: "ok" });
  const create = (key) => step("POST", memory, reply(201, { id, created_at: date }), { body: { user_id: user, text: createdText }, key });
  await invoke(["add", createdText], [create(suppliedKey)], receipt, { createKey: suppliedKey });
  await invoke(["add", createdText], [create(suppliedKey)], receipt, { createKey: suppliedKey });
  await invoke(["add", createdText], [create(uuid)], receipt);
  await invoke(["search", query], [step("POST", memory + "/search", reply(200, { items: [record] }),
    { body: { user_id: user, query } })], { ids: [id] });
  await invoke(["list"], [step("GET", scoped(memory), reply(200, { items: [record], next_cursor: null }))], { ids: [id] });
  await invoke(["get", id], [step("GET", endpoint, reply(200, record))], { id });
  await invoke(["show", id], [step("GET", endpoint, reply(200, record))], visible);
  await invoke(["update", id, editedText], [step("PATCH", endpoint, reply(200, { ...record, text: editedText }),
    { body: { text: editedText } })], { id });
  await invoke(["delete", id], [step("DELETE", endpoint, reply(204))], { id, deleted: true });
  await invoke(["get", id], [step("GET", endpoint, reply(404, { error: {
    code: "not_found", message: "Synthetic private upstream diagnostic", request_id: requestId,
  } }))], undefined, { failure: { error: "not_found", request_id: requestId } });
  await invoke(["show", id], [step("GET", endpoint, reply(200, { id, text: visible.text }))], undefined,
    { failure: { error: "response", request_id: requestId } });
});

test("plain CLI refuses invalid local inputs before dispatch and redacts bootstrap failures", { timeout: 45_000 }, async (t) => {
  const { invoke } = await openPlainCli(t);
  const refuseUsage = (args, label) => invoke(args, [], undefined, { failure: { error: usage }, label });
  await refuseUsage([], "empty invocation");
  await refuseUsage(["fixture-unknown-command"], "unknown command");
  for (const [command, value] of [["add", createdText], ["search", query], ["get", id], ["show", id], ["delete", id]]) {
    await refuseUsage([command], `${command} missing argument`);
    await refuseUsage([command, value, "fixture-extra"], `${command} surplus argument`);
  }
  await refuseUsage(["update"], "update missing ID");
  await refuseUsage(["update", id], "update missing text");
  await refuseUsage(["update", id, ""], "update empty text");
  await refuseUsage(["update", id, editedText, "fixture-extra"], "update surplus argument");

  const missing = "Set MEMORY_BASE_URL, MEMORY_API_KEY and MEMORY_USER_ID.";
  for (const omit of ["MEMORY_BASE_URL", "MEMORY_API_KEY", "MEMORY_USER_ID"]) {
    await invoke(["status"], [], undefined, { omit, failure: { error: missing }, label: `missing ${omit}` });
  }
  await invoke(["status"], [], undefined, {
    settings: { MEMORY_API_KEY: "synthetic invalid key" }, failure: { error: "validation" }, label: "invalid SDK setting",
  });

  for (const bootstrap of [
    'new Error("synthetic plain CLI bootstrap detail")',
    '"synthetic plain CLI bootstrap value"',
  ]) {
    const preload = "data:text/javascript," + encodeURIComponent(
      `Object.defineProperty(globalThis, "fetch", { get() { throw ${bootstrap}; } });`,
    );
    await invoke(["status"], [], undefined, { preload, failure: { error: "Example failed." }, label: "bootstrap fault" });
  }
});

test("plain CLI main covers both command outcomes in one process", { timeout: 30_000 }, async (t) => {
  const { call } = await openPlainCli(t);
  const step = (method, path, response, options) => [request(method, path, options), response];
  const health = [
    step("GET", "/health", reply(200, { status: "ok" }), { authenticated: false }),
    step("GET", "/ready", reply(200, { status: "ok" }), { authenticated: false }),
  ];
  const create = (key) => step("POST", memory, reply(201, { id, created_at: date }), { body: { user_id: user, text: createdText }, key });
  for (const [args, steps, output, options] of [
    [["status", "fixture-extra"], health, { health: "ok", readiness: "ok" }],
    [["add", createdText], [create(suppliedKey)], receipt, { createKey: suppliedKey }],
    [["add", createdText], [create(uuid)], receipt],
    [["search", query], [step("POST", memory + "/search", reply(200, { items: [record] }),
      { body: { user_id: user, query } })], { ids: [id] }],
    [["list", "fixture-extra"], [step("GET", scoped(memory), reply(200, { items: [record], next_cursor: null }))], { ids: [id] }],
    [["get", id], [step("GET", endpoint, reply(200, record))], { id }],
    [["show", id], [step("GET", endpoint, reply(200, record))], visible],
    [["update", id, editedText], [step("PATCH", endpoint, reply(200, { ...record, text: editedText }),
      { body: { text: editedText } })], { id }],
    [["delete", id], [step("DELETE", endpoint, reply(204))], { id, deleted: true }],
  ]) {
    assert.ok(isDeepStrictEqual(await call(args, steps, options), output), "the imported CLI returns exactly its command result");
  }

  const refusals = [
    [[], "empty invocation"],
    [["fixture-unknown-command"], "unknown command"],
    [["update"], "update missing ID"],
    [["update", id], "update missing text"],
    [["update", id, ""], "update empty text"],
    [["update", id, editedText, "fixture-extra"], "update surplus argument"],
    ...[["add", createdText], ["search", query], ["get", id], ["show", id], ["delete", id]]
      .flatMap(([command, value]) => [
        [[command], `${command} missing argument`],
        [[command, value, "fixture-extra"], `${command} surplus argument`],
      ]),
  ];
  for (const [args, label] of refusals) {
    const [outcome] = await Promise.allSettled([call(args, [], { label })]);
    assert.ok(outcome.status === "rejected" && outcome.reason instanceof Error && outcome.reason.message === usage,
      "the imported CLI rejects invalid arguments with the fixed usage message");
  }

  const missing = "Set MEMORY_BASE_URL, MEMORY_API_KEY and MEMORY_USER_ID.";
  for (const omit of ["MEMORY_BASE_URL", "MEMORY_API_KEY", "MEMORY_USER_ID"]) {
    const [outcome] = await Promise.allSettled([call(["status"], [], { omit, label: `missing ${omit}` })]);
    assert.ok(outcome.status === "rejected" && outcome.reason instanceof Error && outcome.reason.message === missing,
      "the imported CLI rejects missing settings with the fixed diagnostic");
  }
});

test("plain CLI formats typed and ordinary failures without exposing unexpected details", { timeout: 20_000 }, async (t) => {
  const { call } = await openPlainCli(t);
  const get = (response) => [[request("GET", endpoint), response]];
  const cases = [
    { args: ["status"], steps: [], settings: { MEMORY_API_KEY: "synthetic invalid key" }, kind: "validation" },
    { args: ["get", id], steps: get(reply(404, { error: {
      code: "not_found", message: "Synthetic private upstream diagnostic", request_id: requestId,
    } })), kind: "http", code: "not_found", correlation: requestId },
    { args: ["show", id], steps: get(reply(200, { id, text: visible.text })), kind: "response", correlation: requestId },
  ];
  for (const { args, steps, settings, kind, code, correlation } of cases) {
    const [outcome] = await Promise.allSettled([call(args, steps, { settings })]);
    assert.ok(outcome.status === "rejected" && outcome.reason instanceof MemoryApiError &&
      outcome.reason.kind === kind && outcome.reason.code === code && outcome.reason.requestId === correlation,
      "the imported CLI receives the expected public SDK failure");
    assert.ok(isDeepStrictEqual(formatFailure(outcome.reason), { error: code ?? kind, request_id: correlation }),
      "the plain formatter preserves only the typed error and safe correlation");
  }

  for (const [args, options, message] of [
    [[], {}, usage],
    [["status"], { omit: "MEMORY_USER_ID" }, "Set MEMORY_BASE_URL, MEMORY_API_KEY and MEMORY_USER_ID."],
  ]) {
    const [outcome] = await Promise.allSettled([call(args, [], options)]);
    assert.ok(outcome.status === "rejected" && isDeepStrictEqual(formatFailure(outcome.reason), { error: message }),
      "the plain formatter preserves the fixed usage and settings errors");
  }
  for (const failure of [new Error("Synthetic unexpected startup detail"), "Synthetic unexpected startup value"]) {
    assert.ok(isDeepStrictEqual(formatFailure(failure), { error: "Example failed." }),
      "the plain formatter omits every unexpected startup detail");
  }
});
