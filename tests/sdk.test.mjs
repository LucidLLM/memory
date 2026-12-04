import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { createMemoryClient, MemoryApiError } from "@lucidnodes/memory";
import { createHostMemoryClient } from "@lucidnodes/memory/browser";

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
  const { user_id: userId, idempotency_key: idempotencyKey, source_ref: sourceRef, created_from: createdFrom, metadata_equals: metadataEquals, ...rest } = args;
  if (call === "update" && rest.patch.if_revision !== undefined) {
    const { if_revision: ifRevision, retain_previous: retainPrevious, ...patch } = rest.patch;
    rest.patch = { ...patch, ifRevision, ...(retainPrevious === undefined ? {} : { retainPrevious }) };
  }
  return [{ userId, ...rest, ...(sourceRef === undefined ? {} : { sourceRef }),
    ...(createdFrom === undefined ? {} : { createdFrom }),
    ...(metadataEquals === undefined ? {} : { metadataEquals }) }, ...(idempotencyKey ? [{ idempotencyKey }] : [])];
}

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
    const result = await sdk[vector.call](...publicArgs(vector.call, vector.args));
    assert.equal(sent, 1);
    if (vector.call === "delete") assert.equal(result, undefined);
    if (vector.call === "previous") {
      assert.equal(result.currentRevision, incoming.body.current_revision);
      const previous = incoming.body.previous;
      assert.deepEqual(result.previous, previous && {
        revision: previous.revision, text: previous.text, metadata: previous.metadata, updatedAt: previous.updated_at,
      });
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
      assert.equal(record.revision, expected.revision);
      assert.equal(Object.hasOwn(record, "revision"), expected.revision !== undefined);
    }
  }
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

test("safe error categories preserve bounded correlation without messages or injected faults", async () => {
  for (const vector of fixture.errors) {
    let attempts = 0;
    const sdk = createMemoryClient({ baseUrl: address, apiKey: key, fetch: async () => {
      attempts += 1;
      return response(vector.status, vector.body, vector.request_id, vector.content_type, vector.raw);
    } });
    await assert.rejects(sdk.health(), (error) =>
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
