import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createMemoryClient } from "@lucidnodes/memory";
import { createDemoApp } from "../demo/server/dist/index.js";
import { demoConfig } from "../demo/server/dist/config.js";
import { main as startDemo } from "../demo/server/dist/cli.js";
import { App } from "../demo/frontend/dist/app.js";
import { Example } from "../examples/react/dist/app.js";
import { main as plain } from "../examples/plain/dist/cli.js";

const id = "b968e4d8-3055-4a0c-90b3-1c1a48cb770d";
const date = "2026-01-02T03:04:05.678Z";
const origin = "http://127.0.0.1:5173";
const actor = "demo-mira";
const sessionUrl = "/api/demo/session";
const memory = "/api/memory/v1/memories";

test("demo and example modules are import-safe and private settings fail closed", async () => {
  assert.equal(typeof App, "function");
  assert.equal(typeof Example, "function");
  await assert.rejects(startDemo({}), /Set DEMO_MEMORY_BASE_URL/);
  await assert.rejects(plain([], {}), /Set MEMORY_BASE_URL/);
  const valid = { DEMO_MEMORY_BASE_URL: "http://127.0.0.1:8787", DEMO_MEMORY_API_KEY: "synthetic" };
  assert.equal(demoConfig(valid).port, 3001);
  assert.throws(() => demoConfig({ ...valid, DEMO_FRONTEND_ORIGIN: "https://unapproved.test" }), /exact loopback/);
  assert.throws(() => demoConfig({ ...valid, DEMO_MEMORY_BASE_URL: "http://unapproved.test" }), /Check DEMO_MEMORY_BASE_URL/);
});

test("BFF rotates and expires opaque sessions, validates ingress, and safely maps the public SDK", async (t) => {
  const sent = [];
  let clock = 1_000;
  let behavior = "ok";
  const key = "synthetic-bff-private-key";
  const raw = (status, payload) => new Response(payload === undefined ? null : JSON.stringify(payload), { status, headers: {
    "X-Request-Id": id, "Content-Type": "application/json",
  } });
  const client = createMemoryClient({ baseUrl: "http://127.0.0.1:8787", apiKey: key, fetch: async (url, init) => {
    sent.push({ url, init });
    if (behavior === "forbidden") return raw(401, { error: { code: "unauthenticated", message: key, request_id: id } });
    if (behavior === "conflict") return raw(409, { error: { code: "idempotency_conflict", message: key, request_id: id } });
    if (behavior === "other-scope") return raw(200, { items: [{ id, user_id: "demo-riley", text: "wrong scope",
      metadata: {}, created_at: date, updated_at: date }], next_cursor: null });
    if (String(url).endsWith("/health") || String(url).endsWith("/ready")) return raw(200, { status: "ok" });
    if (init.method === "POST") return raw(201, { id, created_at: date });
    return raw(200, { items: [], next_cursor: null });
  } });
  const logged = [];
  const listener = createServer(createDemoApp({ client, origin, now: () => clock, sessionTtlMs: 1_000, log: (event) => logged.push(event) }));
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => {
    listener.closeAllConnections();
    return new Promise((resolve) => listener.close(resolve));
  });
  const base = `http://127.0.0.1:${listener.address().port}`;
  async function request(path, { method = "GET", token, csrf, from, body, extra = {} } = {}) {
    const headers = new Headers(extra);
    if (token) headers.set("Cookie", token);
    if (from !== undefined) headers.set("Origin", from);
    if (csrf) headers.set("X-Memory-CSRF", csrf);
    if (body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const reply = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.equal(reply.headers.get("cache-control"), "no-store");
    const text = await reply.text();
    const data = text ? JSON.parse(text) : null;
    if (reply.status >= 400) {
      assert.equal(data.error.request_id, reply.headers.get("X-Request-Id"));
      assert.ok(!text.includes(key));
    }
    return { status: reply.status, data, cookie: reply.headers.get("set-cookie"), text };
  }
  const rejects = (reply, status, code) => {
    assert.equal(reply.status, status);
    assert.equal(reply.data.error.code, code);
  };

  assert.deepEqual((await request(sessionUrl)).data, { session: null });
  rejects(await request(memory), 401, "session_required");
  rejects(await request(memory, { extra: { Authorization: "Bearer attempted" } }), 400, "forbidden_header");
  for (const from of [undefined, "null", "http://other.test"]) {
    rejects(await request(sessionUrl, { method: "POST", from, body: { alias: "Mira" } }), 403, "origin_rejected");
  }
  rejects(await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Other" } }), 400, "validation_error");
  const first = await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  assert.equal(first.status, 200);
  assert.match(first.cookie, /Path=\/api\b/);
  assert.match(first.cookie, /HttpOnly/);
  assert.match(first.cookie, /SameSite=Strict/);
  const token = first.cookie.split(";")[0];
  const csrf = first.data.session.csrf;
  assert.equal(first.data.session.userId, actor);
  assert.ok(!first.text.includes(token.split("=")[1]));

  const add = (input, options = {}) => request(memory, { method: "POST", token, csrf, from: origin, body: input,
    extra: { "Idempotency-Key": "fixture-1c" }, ...options });
  rejects(await add({ user_id: actor, text: "fixture" }, { csrf: "wrong" }), 403, "csrf_rejected");
  rejects(await add({ user_id: "demo-riley", text: "fixture" }), 403, "scope_mismatch");
  rejects(await add({ user_id: actor, text: "fixture", workspace_id: "attempted" }), 400, "validation_error");
  rejects(await request(memory + "?user_id=a&user_id=b", { token }), 400, "validation_error");
  rejects(await request(memory + "?user_id=%FF", { token }), 400, "validation_error");
  assert.equal(sent.length, 0);

  const complete = await add({ user_id: actor, text: "synthetic BFF fact", metadata: { MixedCase: true } });
  assert.equal(complete.status, 201);
  assert.deepEqual(complete.data, { id, created_at: date });
  assert.deepEqual(JSON.parse(sent[0].init.body), { user_id: actor, text: "synthetic BFF fact", metadata: { MixedCase: true } });
  assert.equal(sent[0].init.headers.get("authorization"), `Bearer ${key}`);
  assert.equal(sent[0].init.headers.get("idempotency-key"), "fixture-1c");

  behavior = "conflict";
  const conflict = await add({ text: "synthetic changed" });
  rejects(conflict, 409, "idempotency_conflict");
  assert.equal(conflict.data.error.request_id, id);
  behavior = "forbidden";
  rejects(await request(memory, { token }), 503, "unavailable");
  behavior = "other-scope";
  rejects(await request(memory, { token }), 503, "unavailable");
  behavior = "ok";
  assert.equal((await request("/api/demo/health")).data.service, "ready");

  const search = (body) => request(memory + "/search", { method: "POST", token, csrf, from: origin, body });
  const searchCalls = [];
  const originalSearch = client.search;
  let result;
  client.search = async (input) => {
    searchCalls.push(input);
    return result;
  };
  result = { items: [] };
  rejects(await search({ query: "fixture", explain: true }), 503, "unavailable");
  result = { items: [], explanation: { mode: "lexical", matchedOn: "live_text", sourceFilterApplied: true, query: key } };
  rejects(await search({ query: "fixture", explain: true }), 503, "unavailable");
  assert.deepEqual((await search({ query: "fixture", explain: false })).data, { items: [] });
  assert.deepEqual((await search({ query: "fixture", source_ref: "Source.A", explain: true })).data, {
    items: [], explanation: { mode: "lexical", matched_on: "live_text", source_filter_applied: true },
  });
  assert.deepEqual(searchCalls, [
    { userId: actor, query: "fixture", explain: true },
    { userId: actor, query: "fixture", explain: true },
    { userId: actor, query: "fixture" },
    { userId: actor, query: "fixture", sourceRef: "Source.A", explain: true },
  ]);
  client.search = originalSearch;

  const switchTo = (alias, options = {}) => request(sessionUrl, { method: "POST", from: origin, token, csrf, body: { alias }, ...options });
  rejects(await switchTo("Riley", { csrf: undefined }), 403, "csrf_rejected");
  const switched = await switchTo("Riley");
  assert.equal(switched.data.session.userId, "demo-riley");
  assert.notEqual(switched.data.session.csrf, csrf);
  assert.notEqual(switched.cookie.split(";")[0], token);
  rejects(await request(memory, { token }), 401, "session_required");
  const newToken = switched.cookie.split(";")[0];
  assert.deepEqual((await request(memory + "?limit=1", { token: newToken })).data, { items: [], next_cursor: null });
  assert.equal(new URL(sent.at(-1).url).searchParams.get("user_id"), "demo-riley");
  clock += 1_000;
  rejects(await request(memory, { token: newToken }), 401, "session_required");
  assert.deepEqual((await request(sessionUrl, { token: newToken })).data, { session: null });
  const renewed = await request(sessionUrl, { method: "POST", from: origin, token: newToken, body: { alias: "Mira" } });
  const renewedToken = renewed.cookie.split(";")[0];
  const ended = await request(sessionUrl, { method: "DELETE", from: origin, token: renewedToken, csrf: renewed.data.session.csrf });
  assert.equal(ended.status, 204);
  assert.equal(ended.text, "");
  assert.match(ended.cookie, /Expires=Thu, 01 Jan 1970/);
  rejects(await request(memory, { token: renewedToken }), 401, "session_required");
  const traces = JSON.stringify(logged);
  for (const value of [key, token, csrf, actor, "synthetic BFF fact", "fixture-1c"]) assert.ok(!traces.includes(value));
});
