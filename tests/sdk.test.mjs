import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { createMemoryClient, MemoryApiError } from "@lucidnodes/memory";
import { createHostMemoryClient, MemoryApiError as BrowserMemoryApiError } from "@lucidnodes/memory/browser";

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
