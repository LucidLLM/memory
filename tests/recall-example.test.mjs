import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MemoryApiError } from "@lucidllm/memory";
import { formatRecallFailure, verifyRecallReceipts } from "../examples/plain/dist/recall-receipts.js";

const env = {
  MEMORY_BASE_URL: "http://127.0.0.1:8787",
  MEMORY_API_KEY: "fixture-recall-caller",
  MEMORY_ERASE_API_KEY: "fixture-recall-operator",
};
const path = "/v1/memories";
const requestId = "aace788a-23ec-41ba-a684-dee69bb71ca9";
const ids = ["34e7b109-7c67-4685-aec4-575a28d43ab7", "72e74645-ab5c-4808-b69f-b7b653ee597e"];
const dates = ["2026-01-02T03:04:05.000Z", "2026-01-02T03:04:06.000Z"];
const launcher = fileURLToPath(new URL("../examples/plain/dist/recall-receipts.js", import.meta.url));
const run = promisify(execFile);

function json(body, status = 200, headers = { "X-Request-Id": requestId }) {
  return Response.json(body, { status, headers });
}

function fixture({ searchFault, historicalFault, erasedFault } = {}) {
  const seeded = [];
  const paths = [];
  let erased = false;
  function respond(resource, { method, headers, body }) {
    const url = new URL(resource);
    const operator = url.pathname.endsWith("/erase");
    paths.push(url.pathname);
    assert.equal(headers.get("authorization"),
      "Bearer " + env[operator ? "MEMORY_ERASE_API_KEY" : "MEMORY_API_KEY"]);
    if (url.pathname === path) {
      assert.equal(method, "POST");
      const id = ids[seeded.length];
      const date = dates[seeded.length];
      seeded.push({ id, user_id: body.user_id, text: body.text, revision: id,
        metadata: {}, created_at: date, updated_at: date });
      return json({ id, created_at: date }, 201);
    }
    const [selected, sibling] = seeded;
    if (url.pathname === path + "/search") {
      assert.equal(method, "POST");
      assert.deepEqual(body, { user_id: selected.user_id, query: "notebook", mode: "lexical", limit: 2 });
      const items = [sibling, selected];
      return searchFault ? searchFault(items) : json({ items });
    }
    if (operator) {
      assert.equal(url.pathname, `${path}/${selected.id}/erase`);
      assert.deepEqual(body, { user_id: selected.user_id, if_revision: selected.revision });
      assert.equal(method, "POST");
      assert.ok(headers.get("idempotency-key"));
      erased = true;
      return new Response(null, { status: 204, headers: { "X-Request-Id": requestId } });
    }
    assert.equal(url.pathname, `${path}/${selected.id}`);
    assert.equal(method, "GET");
    assert.equal(url.searchParams.get("user_id"), selected.user_id);
    assert.equal(url.searchParams.get("as_of"), sibling.created_at);
    if (erased) {
      return erasedFault ? erasedFault() : json({
        error: { code: "not_found", message: "Synthetic unavailable revision", request_id: requestId },
      }, 404);
    }
    return historicalFault ? historicalFault(selected) : json(selected);
  }
  return { respond, seeded, paths };
}

function mockFixture(t, faults) {
  const source = fixture(faults);
  t.mock.method(globalThis, "fetch", async (resource, { method, headers, body }) =>
    source.respond(resource, { method, headers, body: body && JSON.parse(body) }));
  return source;
}

test("recall example joins exact ordered service and model inputs with a separate erasure key", async (t) => {
  const { seeded, paths } = mockFixture(t);
  const events = [];
  const invocations = [];
  await verifyRecallReceipts(env, (event) => events.push(event), async (invocation) => {
    assert.equal(events.at(-1).event, "service_response");
    assert.equal(paths.length, 4);
    invocations.push(invocation);
  });
  assert.equal(paths.length, 6);
  const selected = seeded[0];
  const correlation = { request_id: requestId, user_id: selected.user_id };
  assert.match(selected.user_id, /^recall-receipts-demo-[0-9a-f-]+$/);
  assert.equal(seeded[1].user_id, selected.user_id);
  assert.equal(invocations.length, 1);
  const [{ id, memories }] = invocations;
  assert.match(id, /^[0-9a-f-]+$/);
  assert.deepEqual(memories, [{ id: selected.id, revision: selected.revision, text: selected.text }]);
  assert.deepEqual(events, [
    { event: "service_response", ...correlation, revision_ids: [ids[1], ids[0]] },
    { event: "model_invocation", ...correlation, invocation_id: id, revision_ids: [selected.revision] },
    { event: "revision_availability", ...correlation, id: selected.id, revision: selected.revision, status: "unavailable" },
  ]);
});

test("recall example rejects incomplete inputs before calling the SDK", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const invalid of [{ MEMORY_BASE_URL: "" }, { MEMORY_API_KEY: "" }, { MEMORY_ERASE_API_KEY: "" },
    { MEMORY_ERASE_API_KEY: env.MEMORY_API_KEY }]) {
    await assert.rejects(verifyRecallReceipts({ ...env, ...invalid }, assert.fail, assert.fail),
      /Set MEMORY_BASE_URL and distinct MEMORY_API_KEY and MEMORY_ERASE_API_KEY values/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("recall example blocks model input after failed correlation or an unexpected revision", async (t) => {
  const badCases = [
    ["missing request ID", { searchFault: (items) => json({ items }, 200, {}) }, 3],
    ["failed receipt commit", { searchFault: () => json({
      error: { code: "unavailable", message: "Synthetic unavailable database", request_id: requestId },
    }, 503) }, 3],
    ["missing revision", { searchFault: ([{ revision, ...record }, sibling]) => json({ items: [record, sibling] }) }, 3],
    ["different scope", { searchFault: ([record, sibling]) => json({
      items: [{ ...record, user_id: "fixture-neighbor-user" }, sibling],
    }) }, 3],
    ["different historical revision", { historicalFault: (record) => json({ ...record, revision: ids[1] }) }, 4],
  ];
  for (const [name, faults, expectedRequests] of badCases) {
    await t.test(name, async (t) => {
      const { paths } = mockFixture(t, faults);
      const events = [];
      let modelCalls = 0;
      await assert.rejects(verifyRecallReceipts(env, (event) => events.push(event.event), () => { modelCalls++; }));
      assert.equal(modelCalls, 0);
      assert.equal(paths.length, expectedRequests);
      assert.deepEqual(events, expectedRequests === 4 ? ["service_response"] : []);
    });
  }
});

test("recall example preserves the correlation through a failed availability check", async (t) => {
  const { paths } = mockFixture(t, { erasedFault: () => json({
    error: { code: "unavailable", message: "Synthetic database outage", request_id: requestId },
  }, 503) });
  const events = [];
  await assert.rejects(verifyRecallReceipts(
    env,
    (event) => events.push(event.event),
    ({ memories }) => { assert.equal(memories.length, 1); },
  ), assert.AssertionError);
  assert.equal(paths.length, 6);
  assert.deepEqual(events, ["service_response", "model_invocation"]);
});

test("recall example preserves typed status and request ID while redacting error details", () => {
  const error = new MemoryApiError("http", { status: 503, code: "Synthetic upstream detail", requestId });
  assert.deepEqual(formatRecallFailure(error), { error: "http", status: 503, request_id: requestId });
  assert.deepEqual(formatRecallFailure(new Error("Synthetic transport detail")), { error: "Example failed." });
});

test("recall example CLI prints content-free JSON and keeps early failures redacted", async (t) => {
  const coverage = process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {};
  for (const [settings, error] of [
    [coverage, "Set MEMORY_BASE_URL and distinct MEMORY_API_KEY and MEMORY_ERASE_API_KEY values."],
    [{ ...coverage, ...env, MEMORY_BASE_URL: "invalid://fixture" }, "validation"],
  ]) {
    await assert.rejects(run(process.execPath, [launcher], { env: settings, timeout: 5_000 }), (failure) => {
      assert.equal(failure.code, 1);
      assert.equal(failure.stdout, "");
      assert.deepEqual(JSON.parse(failure.stderr), { error });
      return true;
    });
  }

  const { respond, seeded } = fixture();
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks = [];
      for await (const part of incoming) chunks.push(part);
      const body = Buffer.concat(chunks).toString();
      const reply = respond(new URL(incoming.url, env.MEMORY_BASE_URL), {
        method: incoming.method, headers: new Headers(incoming.headers), body: body && JSON.parse(body),
      });
      outgoing.writeHead(reply.status, Object.fromEntries(reply.headers));
      outgoing.end(await reply.text());
    })().catch((error) => {
      t.diagnostic(error.message);
      outgoing.writeHead(500);
      outgoing.end();
    });
  });
  const listening = once(server, "listening", { signal: t.signal });
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const { stdout, stderr } = await run(process.execPath, [launcher], {
    env: { ...coverage, ...env, MEMORY_BASE_URL: `http://127.0.0.1:${server.address().port}` },
    timeout: 5_000,
  });
  assert.equal(stderr, "");
  const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events.map(({ event }) => event), ["service_response", "model_invocation", "revision_availability"]);
  for (const value of [...seeded.map(({ text }) => text), ...Object.values(env)]) assert.ok(!stdout.includes(value));
});
