import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request as socketRequest } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createMemoryClient, MemoryApiError } from "@lucidllm/memory";
import { schemas } from "@lucidllm/memory-contracts";
import { createDemoApp } from "../demo/server/dist/index.js";
import { handleDemoError } from "../demo/server/dist/app.js";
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

async function requestWithoutFraming(url, method, headers) {
  const target = new URL(url);
  const outgoing = socketRequest(target, {
    method, setDefaultHeaders: false, signal: AbortSignal.timeout(5_000),
    headers: { ...Object.fromEntries(headers), host: target.host },
  });
  const received = once(outgoing, "response");
  const closed = new Promise((resolve) => outgoing.once("close", resolve));
  let failed = false;
  outgoing.on("error", () => { failed = true; });
  outgoing.end();
  let response;
  try {
    const [reply] = await received;
    const chunks = [];
    for await (const chunk of reply) chunks.push(chunk);
    response = new Response(chunks.length ? Buffer.concat(chunks) : null, { status: reply.statusCode, headers: reply.headers });
  } finally {
    outgoing.destroy();
    await closed;
  }
  assert.equal(failed, false, "The absent-body fixture must receive a complete response.");
  return response;
}

async function serveDemo(t, options, key, inspectRequest) {
  const app = createDemoApp({ origin, ...options });
  const listener = createServer((incoming, response) => {
    inspectRequest?.(incoming);
    app(incoming, response);
  });
  t.after(() => new Promise((resolve) => {
    listener.close(resolve);
    listener.closeAllConnections();
  }));
  const listening = once(listener, "listening", { signal: AbortSignal.timeout(5_000) });
  listener.listen(0, "127.0.0.1");
  await listening;
  const base = `http://127.0.0.1:${listener.address().port}`;
  return async function request(path, { method = "GET", token, csrf, from, body, rawBody, extra = {}, unframed = false } = {}) {
    const headers = new Headers(extra);
    if (token) headers.set("Cookie", token);
    if (from !== undefined) headers.set("Origin", from);
    if (csrf) headers.set("X-Memory-CSRF", csrf);
    if (body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const payload = rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
    const reply = unframed
      ? await requestWithoutFraming(base + path, method, headers)
      : await fetch(base + path, { method, headers, signal: AbortSignal.timeout(5_000),
        ...(payload === undefined ? {} : { body: payload }) });
    assert.equal(reply.headers.get("cache-control"), "no-store");
    const requestId = reply.headers.get("x-request-id");
    const text = await reply.text();
    assert.ok(!text.includes(key), "The host response omits the private upstream credential");
    let data = null;
    if (text) {
      try { data = JSON.parse(text); }
      catch { assert.fail("The demo response must contain valid JSON"); }
    }
    if (reply.status === 503 && path === "/api/demo/health") {
      assert.ok(isDeepStrictEqual(data, { status: "ok", service: "unavailable" }), "The demo health failure uses its public status envelope");
    } else if (reply.status >= 400 && method !== "HEAD") {
      assert.ok(data?.error?.request_id === requestId, "The host error matches its response correlation");
    }
    return { status: reply.status, data, cookie: reply.headers.get("set-cookie"), text, requestId };
  };
}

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

const compiledDemo = fileURLToPath(new URL("../demo/server/dist/cli.js", import.meta.url));
const syntheticDemoEnv = {
  DEMO_MEMORY_BASE_URL: "http://127.0.0.1:8787",
  DEMO_MEMORY_API_KEY: "synthetic-demo-cli-key",
};

function closeDemoListener(listener) {
  return new Promise((resolve, reject) => {
    listener.close((error) => error ? reject(error) : resolve());
    listener.closeAllConnections();
  });
}

async function listenForDemoTest(t, listener) {
  t.after(async () => {
    if (listener.listening) await closeDemoListener(listener);
  });
  const ready = once(listener, "listening", { signal: AbortSignal.timeout(5_000) });
  listener.listen(0, "127.0.0.1");
  await ready;
  const address = listener.address();
  assert.equal(address.address, "127.0.0.1");
  return address.port;
}

async function demoObservation(promise, description, timeout = 7_000) {
  let timer;
  const limit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}.`)), timeout);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function launchCompiledDemo(t, settings, preload, coverage = process.env.NODE_V8_COVERAGE) {
  const env = { PATH: process.env.PATH, LANG: "C.UTF-8", ...settings };
  if (coverage) env.NODE_V8_COVERAGE = coverage;
  const args = ["--enable-source-maps", ...(preload ? ["--import", preload] : []), compiledDemo];
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let overflow = false;
  const closed = once(child, "close").then(([code, signal]) => ({ code, signal, overflow }),
    () => ({ spawnFailed: true, overflow }));
  const { promise: firstLine, resolve: started } = Promise.withResolvers();
  const output = { stdout: "", stderr: "" };
  for (const pipe of ["stdout", "stderr"]) {
    child[pipe].setEncoding("utf8");
    child[pipe].on("data", (chunk) => {
      if (output[pipe].length + chunk.length > 16_384) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      output[pipe] += chunk;
      const end = output.stdout.indexOf("\n");
      if (end !== -1) started(output.stdout.slice(0, end));
    });
  }
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await demoObservation(closed, "owned demo child cleanup");
  });
  return { child, closed, firstLine, output };
}

test("demo configuration accepts exact loopback origins and validates startup settings", () => {
  const defaults = demoConfig(syntheticDemoEnv);
  assert.equal(defaults.origin, origin);
  assert.equal(defaults.port, 3001);
  for (const [DEMO_FRONTEND_ORIGIN, DEMO_PORT] of [["http://localhost:5173", "1"], ["https://[::1]:5173", "65535"]]) {
    const settings = demoConfig({ ...syntheticDemoEnv, DEMO_FRONTEND_ORIGIN, DEMO_PORT });
    assert.equal(settings.origin, DEMO_FRONTEND_ORIGIN);
    assert.equal(settings.port, Number(DEMO_PORT));
  }
  const requireMemory = { message: "Set DEMO_MEMORY_BASE_URL and DEMO_MEMORY_API_KEY." };
  assert.throws(() => demoConfig({ DEMO_MEMORY_BASE_URL: syntheticDemoEnv.DEMO_MEMORY_BASE_URL }), requireMemory);
  assert.throws(() => demoConfig({ DEMO_MEMORY_API_KEY: syntheticDemoEnv.DEMO_MEMORY_API_KEY }), requireMemory);
  assert.throws(() => demoConfig({ ...syntheticDemoEnv, DEMO_MEMORY_BASE_URL: "http://127.0.0.1:bad-port" }),
    { message: "Check DEMO_MEMORY_BASE_URL and DEMO_MEMORY_API_KEY." });
  for (const DEMO_FRONTEND_ORIGIN of ["fixture-not-a-url", origin + "/", "ftp://127.0.0.1:5173", "https://fixture.invalid"]) {
    assert.throws(() => demoConfig({ ...syntheticDemoEnv, DEMO_FRONTEND_ORIGIN }),
      { message: "Set DEMO_FRONTEND_ORIGIN to an exact loopback HTTP or HTTPS origin." },
      "Reject a malformed or unsupported demo origin.");
  }
  for (const DEMO_PORT of ["fixture", "0", "65536"]) {
    assert.throws(() => demoConfig({ ...syntheticDemoEnv, DEMO_PORT }),
      { message: "Set DEMO_PORT from 1 to 65535." }, "Reject an invalid demo port.");
  }

  const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  assert.ok(fetchDescriptor, "The Node test host supplies fetch.");
  const unavailable = new Error("synthetic upstream adapter bootstrap detail");
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    get() { throw unavailable; },
  });
  try {
    assert.throws(() => demoConfig(syntheticDemoEnv), (error) => error === unavailable);
  } finally {
    Object.defineProperty(globalThis, "fetch", fetchDescriptor);
  }
});

async function startupFixture(t) {
  let upstreamRequests = 0;
  const holder = createServer((_incoming, outgoing) => {
    upstreamRequests += 1;
    outgoing.writeHead(500);
    outgoing.end();
  });
  const port = await listenForDemoTest(t, holder);
  const settings = {
    ...syntheticDemoEnv, DEMO_MEMORY_BASE_URL: `http://127.0.0.1:${port}`, DEMO_PORT: String(port),
  };
  return {
    settings,
    assertNoTraffic() {
      assert.equal(holder.listening, true);
      assert.equal(upstreamRequests, 0);
    },
  };
}

async function assertStartupDiagnostic(t, settings, expected, preload) {
  const focusedCoverage = process.env.NODE_V8_COVERAGE ? undefined : process.env.LUCID_DEMO_CLI_COVERAGE;
  const demo = launchCompiledDemo(t, settings, preload, focusedCoverage || process.env.NODE_V8_COVERAGE);
  assert.deepEqual(await demoObservation(demo.closed, "demo diagnostic exit"), { code: 1, signal: null, overflow: false });
  assert.equal(demo.output.stdout, "");
  assert.ok(demo.output.stderr === expected + "\n", "Emit only the expected safe startup diagnostic.");
  if (focusedCoverage) t.diagnostic(`Demo startup coverage child: ${demo.child.pid}`);
}

test("compiled demo CLI reports an occupied bind safely", { timeout: 20_000 }, async (t) => {
  const fixture = await startupFixture(t);
  const bound = launchCompiledDemo(t, fixture.settings);
  assert.deepEqual(await demoObservation(bound.closed, "occupied demo bind exit"), { code: 1, signal: null, overflow: false });
  assert.equal(bound.output.stdout, "");
  assert.ok(bound.output.stderr === "Demo host could not bind the configured port.\n", "Emit only the fixed bind diagnostic.");
  await assert.rejects(startDemo(fixture.settings), { message: "Demo host could not bind the configured port." });
  fixture.assertNoTraffic();
});

test("compiled demo CLI emits the allowlisted configuration diagnostic", { timeout: 20_000 }, async (t) => {
  const fixture = await startupFixture(t);
  await assertStartupDiagnostic(t, { ...fixture.settings, DEMO_FRONTEND_ORIGIN: "fixture-not-a-url" },
    "Set DEMO_FRONTEND_ORIGIN to an exact loopback HTTP or HTTPS origin.");
  fixture.assertNoTraffic();
});

for (const [kind, failure] of [
  ["an unexpected Error", 'new Error("synthetic upstream adapter bootstrap detail")'],
  ["a non-Error", '"synthetic non-Error bootstrap detail"'],
]) {
  test(`compiled demo CLI redacts ${kind} startup failure`, { timeout: 20_000 }, async (t) => {
    const fixture = await startupFixture(t);
    const preload = "data:text/javascript," + encodeURIComponent(
      `Object.defineProperty(globalThis, "fetch", { get() { throw ${failure}; } });`,
    );
    await assertStartupDiagnostic(t, fixture.settings, "Demo host could not start.", preload);
    fixture.assertNoTraffic();
  });
}

test("compiled demo CLI reports upstream health and shuts down cleanly after one SIGTERM", { timeout: 20_000 }, async (t) => {
  const probes = [];
  const upstream = createServer((incoming, outgoing) => {
    probes.push({ method: incoming.method, path: incoming.url, authorization: incoming.headers.authorization });
    outgoing.writeHead(200, { "Content-Type": "application/json", "X-Request-Id": id });
    outgoing.end('{"status":"ok"}');
  });
  const upstreamPort = await listenForDemoTest(t, upstream);
  const slot = createServer();
  const port = await listenForDemoTest(t, slot);
  await closeDemoListener(slot);

  const demo = launchCompiledDemo(t, {
    ...syntheticDemoEnv, DEMO_MEMORY_BASE_URL: `http://127.0.0.1:${upstreamPort}`, DEMO_PORT: String(port),
  });
  const first = await demoObservation(Promise.race([demo.firstLine, demo.closed.then(() => undefined)]), "demo startup event");
  assert.equal(first, JSON.stringify({ event: "demo_host_listening", port }));
  const reply = await fetch(`http://127.0.0.1:${port}/api/demo/health`, {
    headers: { Connection: "close" }, signal: AbortSignal.timeout(5_000),
  });
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), { status: "ok", service: "ready" });
  assert.deepEqual(probes, [
    { method: "GET", path: "/health", authorization: undefined },
    { method: "GET", path: "/ready", authorization: undefined },
  ]);

  assert.equal(demo.child.kill("SIGTERM"), true);
  assert.deepEqual(await demoObservation(demo.closed, "demo SIGTERM shutdown"), { code: 0, signal: null, overflow: false },
    "One SIGTERM must result in a clean daemon exit.");
  assert.equal(demo.output.stderr, "");
  const logs = demo.output.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(logs.filter(({ event }) => event === "demo_host_stopped"), [{ event: "demo_host_stopped" }]);
});

test("compiled demo CLI forces an incomplete create to close before a fresh session starts", { timeout: 25_000 }, async (t) => {
  const upstreamRequests = [];
  const upstream = createServer((incoming, outgoing) => {
    upstreamRequests.push({ method: incoming.method, path: incoming.url, authorization: incoming.headers.authorization });
    incoming.resume();
    const healthy = incoming.method === "GET" && ["/health", "/ready"].includes(incoming.url);
    outgoing.writeHead(healthy ? 200 : 500, { "Content-Type": "application/json", "X-Request-Id": id });
    outgoing.end('{"status":"ok"}');
  });
  const upstreamPort = await listenForDemoTest(t, upstream);
  const slot = createServer();
  const port = await listenForDemoTest(t, slot);
  await closeDemoListener(slot);
  const address = `http://127.0.0.1:${port}`;
  const settings = {
    ...syntheticDemoEnv,
    DEMO_MEMORY_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
    DEMO_FRONTEND_ORIGIN: address,
    DEMO_PORT: String(port),
  };
  async function startDemoChild() {
    const demo = launchCompiledDemo(t, settings);
    const first = await demoObservation(Promise.race([demo.firstLine, demo.closed.then(() => undefined)]), "demo startup event");
    assert.ok(first === JSON.stringify({ event: "demo_host_listening", port }), "The owned demo child reports its startup.");
    return demo;
  }
  const call = (path, options = {}) => fetch(address + path, {
    ...options, headers: { Connection: "close", ...options.headers }, signal: AbortSignal.timeout(5_000),
  });
  async function newSession() {
    const reply = await call(sessionUrl, {
      method: "POST", headers: { Origin: address, "Content-Type": "application/json" }, body: '{"alias":"Mira"}',
    });
    assert.equal(reply.status, 200);
    const cookie = reply.headers.get("set-cookie")?.split(";")[0];
    const { session } = await reply.json().catch(() => assert.fail("The demo session must return JSON."));
    assert.ok(/^memory_demo_session=[a-f0-9]{64}$/.test(cookie ?? "") &&
      session?.userId === actor && /^[a-f0-9]{64}$/.test(session.csrf), "The demo issues its normal scoped session.");
    return { cookie, csrf: session.csrf };
  }

  const demo = await startDemoChild();
  const session = await newSession();
  const createKey = "fixture-demo-forced-drain";
  const text = "Synthetic incomplete demo BFF create";
  const payload = JSON.stringify({ user_id: actor, text });
  const partial = socketRequest(address + memory, { method: "POST", headers: {
    Origin: address, Cookie: session.cookie, "X-Memory-CSRF": session.csrf, "Idempotency-Key": createKey,
    "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) + 1, Expect: "100-continue",
  } });
  const socketClosed = Promise.withResolvers();
  const accepted = once(partial, "continue", { signal: AbortSignal.timeout(2_000) }).then(() => true, () => false);
  let socket;
  const finalStatuses = [];
  partial.once("socket", (assigned) => {
    socket = assigned;
    assigned.once("close", () => socketClosed.resolve(performance.now()));
  });
  partial.on("error", () => {});
  partial.on("response", (reply) => {
    finalStatuses.push(reply.statusCode);
    reply.resume();
  });

  let elapsed;
  let processElapsed;
  let stopped;
  try {
    partial.flushHeaders();
    assert.ok(await accepted && socket && !socket.destroyed, "The active demo socket receives HTTP 100 Continue.");
    // The body contains valid JSON. One advertised trailing whitespace byte remains unwritten.
    assert.ok(partial.write(payload) && !partial.writableEnded, "The authenticated create remains incomplete.");
    assert.equal(upstreamRequests.length, 0, "The complete JSON prefix must not dispatch before the frame ends.");
    const signaledAt = performance.now();
    const exitDeadline = signaledAt + 7_250;
    assert.equal(demo.child.kill("SIGTERM"), true);
    elapsed = await demoObservation(socketClosed.promise, "the demo forced-drain deadline to close its active socket") - signaledAt;
    assert.ok(elapsed >= 4_500 && elapsed < 6_750, "The active demo socket closes near its five-second drain deadline.");
    stopped = await demoObservation(demo.closed, "the demo child to exit within the forced-drain deadline",
      Math.max(1, exitDeadline - performance.now()));
    processElapsed = performance.now() - signaledAt;
    assert.ok(stopped.signal === null && stopped.overflow === false && Number.isInteger(stopped.code) && processElapsed < 7_250,
      "The demo child exits within the forced-drain deadline without a terminating signal.");
    assert.equal(finalStatuses.length, 0, "The incomplete create receives no final response.");
    assert.equal(upstreamRequests.length, 0, "The incomplete create never reaches the upstream recorder.");
  } finally {
    partial.destroy();
    if (socket) await demoObservation(socketClosed.promise, "owned demo request cleanup", 1_500);
  }

  assert.equal(demo.output.stderr.length, 0, "Forced drain does not emit unexpected diagnostics.");
  const stoppedLine = JSON.stringify({ event: "demo_host_stopped" });
  assert.equal(demo.output.stdout.split("\n").filter((line) => line === stoppedLine).length, 1,
    "The demo emits its normal stopped event once.");
  for (const marker of [syntheticDemoEnv.DEMO_MEMORY_API_KEY, session.cookie.split("=")[1], session.csrf, createKey, text]) {
    assert.ok(!demo.output.stdout.includes(marker), "Demo diagnostics must omit synthetic credentials and create data.");
  }

  const restarted = await startDemoChild();
  const old = await call(sessionUrl, { headers: { Cookie: session.cookie } });
  assert.equal(old.status, 200);
  const cleared = await old.json().catch(() => assert.fail("The restarted demo session read must return JSON."));
  assert.ok(isDeepStrictEqual(cleared, { session: null }), "The restarted child does not reuse its previous session.");
  const fresh = await newSession();
  assert.ok(fresh.cookie !== session.cookie && fresh.csrf !== session.csrf, "The restarted child accepts a fresh session.");
  const reply = await call("/api/demo/health");
  const readiness = await reply.json().catch(() => assert.fail("The restarted demo health read must return JSON."));
  assert.ok(reply.status === 200 && isDeepStrictEqual(readiness, { status: "ok", service: "ready" }));
  assert.ok(isDeepStrictEqual(upstreamRequests, [
    { method: "GET", path: "/health", authorization: undefined },
    { method: "GET", path: "/ready", authorization: undefined },
  ]), "Only the post-restart health probes may reach the owned upstream.");
  assert.equal(restarted.child.kill("SIGTERM"), true);
  assert.ok(isDeepStrictEqual(await demoObservation(restarted.closed, "the restarted demo child cleanup"),
    { code: 0, signal: null, overflow: false }), "The restarted child shuts down normally.");
  console.log(`Demo forced drain verified: socket closed in ${Math.round(elapsed)} ms, child exited in ${Math.round(processElapsed)} ms, observed exit ${stopped.code}, no create dispatch, and restart accepted a fresh session.`);
});

test("BFF rotates and expires opaque sessions, validates ingress, and safely maps the public SDK", async (t) => {
  const sent = [];
  let clock = 1_000;
  let behavior = "ok";
  const key = "synthetic-bff-private-key";
  const own = { id, user_id: actor, text: "synthetic permitted list item", metadata: {}, created_at: date, updated_at: date };
  const foreign = {
    id: "2b5d57f1-bfd5-4d21-a21c-26c0dd655a82", user_id: "demo-riley", text: "synthetic private list item",
    metadata: { hidden: "synthetic private metadata" }, source_ref: "Fixture.ForeignSource", created_at: date, updated_at: date,
  };
  const nextCursor = "synthetic-private-upstream-cursor";
  const sourced = { text: "Synthetic sourced create", source_ref: "Fixture.CreateSource",
    evidence_refs: ["Fixture.Create-Evidence-1", "Fixture.Create-Evidence-2"] };
  const sourcedId = "d760cc9f-efab-4a32-8d05-458c94df1c53";
  const sourcedKey = "fixture-1c-source";
  const privateListData = [own.text, foreign.id, foreign.user_id, foreign.text, foreign.metadata.hidden,
    foreign.source_ref, nextCursor, sourced.text, sourced.source_ref, ...sourced.evidence_refs];
  const raw = (status, payload) => new Response(payload === undefined ? null : JSON.stringify(payload), { status, headers: {
    "X-Request-Id": id, "Content-Type": "application/json",
  } });
  const client = createMemoryClient({ baseUrl: "http://127.0.0.1:8787", apiKey: key, fetch: async (url, init) => {
    sent.push({ url, init });
    if (behavior === "forbidden") return raw(401, { error: { code: "unauthenticated", message: key, request_id: id } });
    if (behavior === "conflict") return raw(409, { error: { code: "idempotency_conflict", message: key, request_id: id } });
    if (behavior === "other-scope") return raw(200, { items: [own, foreign], next_cursor: nextCursor });
    if (behavior === "same-scope") return raw(200, { items: [own], next_cursor: null });
    if (String(url).endsWith("/health") || String(url).endsWith("/ready")) return raw(200, { status: "ok" });
    if (init.method === "POST") {
      return raw(201, { id: init.headers.get("idempotency-key") === sourcedKey ? sourcedId : id, created_at: date });
    }
    return raw(200, { items: [], next_cursor: null });
  } });
  const logged = [];
  const request = await serveDemo(t, { client, now: () => clock, sessionTtlMs: 1_000, log: (event) => logged.push(event) }, key);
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
  const sourcedCreate = await add(sourced, { extra: { "Idempotency-Key": sourcedKey } });
  assert.equal(sourcedCreate.status, 201);
  assert.ok(isDeepStrictEqual(sourcedCreate.data, { id: sourcedId, created_at: date }), "The sourced create returns its exact upstream receipt.");
  assert.equal(sent.length, 2, "The sourced create must dispatch exactly once.");
  const outgoing = sent[1];
  assert.ok(String(outgoing.url) === "http://127.0.0.1:8787/v1/memories" && outgoing.init.method === "POST" &&
    isDeepStrictEqual(JSON.parse(outgoing.init.body), { user_id: actor, ...sourced }) &&
    outgoing.init.headers.get("idempotency-key") === sourcedKey && outgoing.init.headers.get("authorization") === `Bearer ${key}` &&
    !outgoing.init.headers.has("cookie") && !outgoing.init.headers.has("x-memory-csrf"),
  "The sourced create must forward the exact scoped request using only the service credential.");

  behavior = "conflict";
  const conflict = await add({ text: "synthetic changed" });
  rejects(conflict, 409, "idempotency_conflict");
  assert.equal(conflict.data.error.request_id, id);
  behavior = "forbidden";
  const forbidden = await request(memory, { token });
  rejects(forbidden, 503, "unavailable");
  assert.equal(forbidden.requestId, id);
  behavior = "other-scope";
  const scopeFailure = await request(memory, { token });
  assert.equal(scopeFailure.status, 503);
  assert.ok(schemas.RequestId.safeParse(scopeFailure.requestId).success && scopeFailure.requestId !== id,
    "The BFF correlates the refused list locally");
  assert.ok(isDeepStrictEqual(scopeFailure.data, { error: {
    code: "unavailable", message: "The Memory service is unavailable.", request_id: scopeFailure.requestId,
  } }), "The BFF refuses the entire list with a generic error");
  assert.ok(privateListData.every((value) => !scopeFailure.text.includes(value)), "The response excludes list content and the cursor");
  const scopeEvents = logged.filter((event) => event.request_id === scopeFailure.requestId);
  assert.equal(scopeEvents.length, 1, "The refusal has one correlated log event");
  const [scopeEvent] = scopeEvents;
  assert.ok(scopeEvent.route === memory && scopeEvent.method === "GET" && scopeEvent.status === 503 &&
    Number.isInteger(scopeEvent.duration_ms) && scopeEvent.duration_ms >= 0 &&
    Object.keys(scopeEvent).sort().join(",") === "duration_ms,method,request_id,route,status",
    "The refusal log contains only bounded request metadata");
  behavior = "same-scope";
  const recovered = await request(memory, { token });
  assert.equal(recovered.status, 200);
  assert.ok(isDeepStrictEqual(recovered.data, { items: [own], next_cursor: null }), "The same session reads an authorized list after recovery");
  assert.equal(new URL(sent.at(-1).url).searchParams.get("user_id"), actor);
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
  for (const value of [key, token, token.split("=")[1], csrf, actor, "synthetic BFF fact", "fixture-1c", ...privateListData]) {
    assert.ok(!traces.includes(value), "BFF request logs omit credentials and private values");
  }
});

function assertBoundaryLog(logged, reply, method, route) {
  assert.ok(schemas.RequestId.safeParse(reply.requestId).success, "The BFF response has a valid correlation ID");
  const events = logged.filter((event) => event.request_id === reply.requestId);
  assert.equal(events.length, 1, "The BFF response has one matching log event");
  const [event] = events;
  assert.ok(isDeepStrictEqual(event, {
    method, route, status: reply.status, request_id: reply.requestId, duration_ms: event.duration_ms,
  }) && Number.isInteger(event.duration_ms) && event.duration_ms >= 0, "The log contains only bounded request metadata");
}

async function issueDemoSession(request) {
  const reply = await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  assert.equal(reply.status, 200);
  const session = reply.data?.session;
  const token = reply.cookie?.split(";")[0];
  assert.ok(/^memory_demo_session=[a-f0-9]{64}$/.test(token ?? "") && session?.alias === "Mira" &&
    session.userId === actor && /^[a-f0-9]{64}$/.test(session.csrf), "The host must issue a usable Mira session.");
  return { token, session };
}

test("BFF rechecks an issued session after reading a normal request body", { timeout: 12_000 }, async (t) => {
  let time = 800;
  const ttl = 200;
  const steps = [];
  const observed = [];
  const sent = [];
  const logged = [];
  const key = "synthetic-expiry-service-key";
  const search = memory + "/search";
  const marker = "Synthetic ordinary search text";
  const client = createMemoryClient({ baseUrl: "http://127.0.0.1:8787", apiKey: key, fetch: async (url) => {
    sent.push(String(url));
    return Response.json({ items: [] }, { headers: { "X-Request-Id": id } });
  } });
  const request = await serveDemo(t, { client, now: () => {
    const current = steps.length ? steps.shift() : time;
    observed.push(current);
    return current;
  }, sessionTtlMs: ttl, log: (event) => logged.push(event) }, key);
  const privateValues = [key, marker];

  for (const [label, path, body] of [
    ["protected search", search, { query: marker }],
    ["session rotation", sessionUrl, { alias: "Riley" }],
  ]) {
    const { token, session } = await issueDemoSession(request);
    privateValues.push(token, token.split("=")[1], session.csrf);
    for (const badCookie of [`${token}; ${token}`, "memory_demo_session=", "memory_demo_session=invalid"]) {
      const refusedCookie = await request(sessionUrl, { token: badCookie });
      assert.equal(refusedCookie.status, 200);
      assert.equal(refusedCookie.cookie, null);
      assert.ok(isDeepStrictEqual(refusedCookie.data, { session: null }),
        "A duplicate, empty or malformed demo cookie must not expose the issued session.");
    }
    const active = await request(sessionUrl, { token });
    assert.equal(active.status, 200);
    assert.equal(active.cookie, null);
    assert.ok(isDeepStrictEqual(active.data, { session }), "Current session GET must return the same issued identity.");

    const expires = time + ttl;
    observed.length = 0;
    steps.push(expires - 1, expires);
    const refused = await request(path, { method: "POST", token, csrf: session.csrf, from: origin, body });
    assert.equal(refused.status, 401, `The BFF must reject ${label} when its issued session expires during body reading.`);
    assert.deepEqual(observed, [expires - 1, expires]);
    assert.equal(refused.cookie, null, "The expired request must not issue a replacement cookie.");
    assert.ok(isDeepStrictEqual(refused.data, { error: {
      code: "session_required", message: "Select a demo identity to continue.", request_id: refused.requestId,
    } }), "Expiry must return only the exact safe session refusal.");
    assert.ok(privateValues.every((value) => !refused.text.includes(value)), "Expiry must omit session and request values.");
    assertBoundaryLog(logged, refused, "POST", path);
    assert.equal(sent.length, 0, "Expiry after body reading must prevent upstream dispatch.");

    time = expires;
    assert.ok(isDeepStrictEqual((await request(sessionUrl, { token })).data, { session: null }),
      "The original expired cookie must no longer resolve to a session.");
  }
  const renewed = await issueDemoSession(request);
  privateValues.push(renewed.token, renewed.token.split("=")[1], renewed.session.csrf);
  assert.ok(isDeepStrictEqual((await request(sessionUrl, { token: renewed.token })).data, { session: renewed.session }),
    "Explicit sign-in must give a new usable session.");
  assert.equal(sent.length, 0);
  const trace = JSON.stringify(logged);
  assert.ok(privateValues.every((value) => !trace.includes(value)), "Expiry logs must omit session and request values.");
});

test("BFF bounds active sessions and replaces an expired slot at the default deadline", { timeout: 20_000 }, async (t) => {
  const started = 1_000;
  const lifetime = 30 * 60_000;
  let time = started;
  const key = "synthetic-capacity-service-key";
  let sent = 0;
  const client = createMemoryClient({ baseUrl: "http://127.0.0.1:8787", apiKey: key, fetch: async () => {
    sent += 1;
    return Response.json({ items: [] }, { headers: { "X-Request-Id": id } });
  } });
  const request = await serveDemo(t, { client, now: () => time }, key);
  const oldest = await issueDemoSession(request);
  const unique = new Set([oldest.token]);
  time += 1;
  let later;
  for (let i = 1; i < 256; i += 1) {
    later = await issueDemoSession(request);
    unique.add(later.token);
  }
  assert.equal(unique.size, 256, "The configured test limit must contain 256 distinct issued sessions.");
  async function requireFull() {
    const tooMany = await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
    assert.equal(tooMany.status, 503, "The 257th active session must be refused.");
    assert.equal(tooMany.cookie, null, "A limit refusal must not issue a session cookie.");
    assert.ok(schemas.RequestId.safeParse(tooMany.requestId).success);
    assert.ok(isDeepStrictEqual(tooMany.data, { error: {
      code: "sessions_full", message: "The demo has reached its active session limit.", request_id: tooMany.requestId,
    } }), "The BFF must return only the safe capacity error.");
  }
  await requireFull();
  time = started + lifetime - 1;
  assert.ok(isDeepStrictEqual((await request(sessionUrl, { token: oldest.token })).data, { session: oldest.session }),
    "The oldest session must remain active immediately before the default deadline.");
  time += 1;
  const replacement = await issueDemoSession(request);
  assert.ok(!unique.has(replacement.token), "Deadline recovery must issue a new session.");
  assert.ok(isDeepStrictEqual((await request(sessionUrl, { token: oldest.token })).data, { session: null }),
    "The reclaimed session must no longer be active.");
  assert.ok(isDeepStrictEqual((await request(sessionUrl, { token: later.token })).data, { session: later.session }),
    "Capacity recovery must retain later unexpired sessions.");
  await requireFull();
  assert.equal(sent, 0, "Session capacity and recovery must never dispatch an upstream operation.");
});

test("BFF maps terminal dependency failures with only safe correlated metadata", () => {
  const privateDetail = "Synthetic private adapter detail";
  const localId = "dd423a20-c85a-4fa8-be79-1d3b1aadfc48";
  const generic = "The request could not be completed.";
  const unavailable = "The Memory service is unavailable.";
  const badInput = "Check the request fields.";
  const bodyFault = (type) => Object.assign(new Error(privateDetail, { cause: new Error(privateDetail) }), { type });
  const http = (status, code, requestId = id) => new MemoryApiError("http", { status, code, requestId });
  for (const [failure, status, code, message, upstreamId] of [
    [bodyFault("entity.too.large"), 413, "payload_too_large", "The request exceeds the size limit."],
    [bodyFault("encoding.unsupported"), 415, "unsupported_media_type", "Send uncompressed UTF-8 JSON."],
    [bodyFault("request.aborted"), 400, "validation_error", badInput],
    [bodyFault("request.size.invalid"), 400, "validation_error", badInput],
    [bodyFault("unknown"), 500, "internal_error", generic],
    [new URIError(privateDetail), 400, "validation_error", badInput],
    [http(404, "not_found"), 404, "not_found", "This record is unavailable in the current scope.", id],
    [http(404, "not_found", privateDetail), 404, "not_found", "This record is unavailable in the current scope."],
    [http(403, "unauthenticated"), 403, "unauthenticated", generic, id],
    [http(401, "unauthenticated"), 503, "unavailable", unavailable, id],
    [http(502, "synthetic-unknown-code"), 503, "unavailable", unavailable, id],
    [http(undefined, "not_found"), 503, "unavailable", unavailable, id],
    [http(404, undefined), 503, "unavailable", unavailable, id],
    [new MemoryApiError("network"), 503, "unavailable", unavailable],
  ]) {
    const writes = [];
    let correlation = localId;
    const response = {
      headersSent: false,
      getHeader(name) {
        assert.equal(name, "X-Request-Id");
        return correlation;
      },
      setHeader(name, value) {
        writes.push(["header", name, value]);
        correlation = value;
        return this;
      },
      status(value) { writes.push(["status", value]); return this; },
      json(value) { writes.push(["json", value]); return this; },
    };
    handleDemoError(failure, {}, response, () => assert.fail("An unsent response must be handled once."));
    assert.ok(isDeepStrictEqual(writes, [
      ...(upstreamId ? [["header", "X-Request-Id", upstreamId]] : []),
      ["status", status], ["json", { error: { code, message, request_id: upstreamId ?? localId } }],
    ]), `The dependency error must emit only its safe ${status} correlation and message.`);
  }
});

test("BFF delegates a failed started response once without response access", () => {
  const original = new Error("Synthetic original host error", { cause: new Error("Synthetic host cause") });
  const response = new Proxy(Object.freeze({ headersSent: true }), {
    get(target, key) {
      assert.equal(key, "headersSent", "The terminal adapter must not read a started response.");
      return Reflect.get(target, key);
    },
    set() { assert.fail("The terminal adapter must not write a started response."); },
  });
  const next = [];
  handleDemoError(original, {}, response, (error) => next.push(error));
  assert.equal(next.length, 1);
  const [failure] = next;
  assert.ok(failure instanceof Error && failure !== original &&
    failure.message === "Could not complete the response." && !("cause" in failure) &&
    !String(failure.stack).includes(original.message) && !String(failure.stack).includes(original.cause.message),
  "A started response must delegate a fresh safe error.");
});

test("BFF distinguishes upstream readiness from liveness and recovers on the same session", { timeout: 20_000 }, async (t) => {
  const key = "synthetic-readiness-service-key";
  const privateReason = "synthetic upstream readiness detail";
  const outageId = "a4b30294-33d7-4696-a458-32da327a5bf6";
  const hostHealth = "/api/demo/health";
  const aliases = ["/api/memory/health", "/api/memory/ready"];
  const probes = [];
  let ready = true;
  const upstream = createServer((incoming, outgoing) => {
    const { url, method, headers } = incoming;
    probes.push({ url, method, authorization: headers.authorization, cookie: headers.cookie,
      origin: headers.origin, csrf: headers["x-memory-csrf"] });
    if (url === "/ready" && !ready) {
      outgoing.writeHead(503, { "Content-Type": "application/json", "X-Request-Id": outageId });
      outgoing.end(JSON.stringify({ error: { code: "unavailable", message: privateReason, request_id: outageId } }));
      return;
    }
    if (url === "/ready" || url === "/health") {
      outgoing.writeHead(200, { "Content-Type": "application/json", "X-Request-Id": id });
      outgoing.end('{"status":"ok"}');
      return;
    }
    outgoing.writeHead(500).end();
  });
  const upstreamPort = await listenForDemoTest(t, upstream);
  const client = createMemoryClient({ baseUrl: `http://127.0.0.1:${upstreamPort}`, apiKey: key });
  const logged = [];
  const request = await serveDemo(t, { client, log: (event) => logged.push(event) }, key);

  function expectProbes(...paths) {
    assert.ok(isDeepStrictEqual(probes.splice(0), paths.map((url) => ({
      url, method: "GET", authorization: undefined, cookie: undefined, origin: undefined, csrf: undefined,
    }))), "Only the expected credential-free SDK probes reach the owned upstream");
  }

  for (const path of aliases) {
    const refused = await request(path);
    assert.equal(refused.status, 401);
    assert.ok(isDeepStrictEqual(refused.data, { error: {
      code: "session_required", message: "Select a demo identity to continue.", request_id: refused.requestId,
    } }), "The SDK alias requires a demo session before dispatch");
    assertBoundaryLog(logged, refused, "GET", "/api/memory");
    expectProbes();
  }

  const session = await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  assert.equal(session.status, 200);
  assert.ok(typeof session.cookie === "string" && session.data?.session?.userId === actor, "The BFF establishes the expected session");
  const token = session.cookie.split(";")[0];
  const privateValues = [key, privateReason, token, token.split("=")[1], session.data.session.csrf];
  for (const healthy of [true, false, true]) {
    ready = healthy;
    const summary = await request(hostHealth);
    assert.equal(summary.status, healthy ? 200 : 503, "Demo health reports unavailable when only upstream readiness fails");
    assert.ok(summary.requestId !== outageId && isDeepStrictEqual(summary.data, {
      status: "ok", service: healthy ? "ready" : "unavailable",
    }), "Demo health reports only the safe local service status");
    assert.ok(privateValues.every((value) => !summary.text.includes(value)), "Demo health does not disclose private upstream details");
    assertBoundaryLog(logged, summary, "GET", hostHealth);
    expectProbes("/health", "/ready");

    for (const [path, upstreamPath] of [[aliases[0], "/health"], [aliases[1], "/ready"]]) {
      const alias = await request(path, { token });
      if (healthy || upstreamPath === "/health") {
        assert.equal(alias.status, 200);
        assert.ok(isDeepStrictEqual(alias.data, { status: "ok" }), "The healthy SDK alias returns the exact status");
      } else {
        assert.equal(alias.status, 503);
        assert.ok(alias.requestId === outageId && isDeepStrictEqual(alias.data, { error: {
          code: "unavailable", message: "The Memory service is unavailable.", request_id: outageId,
        } }), "The readiness alias retains safe upstream correlation and removes upstream details");
      }
      assert.ok(privateValues.every((value) => !alias.text.includes(value)), "SDK aliases do not disclose private upstream details");
      assertBoundaryLog(logged, alias, "GET", path);
      expectProbes(upstreamPath);
    }
  }
  const traces = JSON.stringify(logged);
  assert.ok(privateValues.every((value) => !traces.includes(value)),
    "Readiness logs omit upstream details and all credentials");
});

test("BFF rejects invalid ingress without upstream calls and forwards exact scoped search options after correction", { timeout: 20_000 }, async (t) => {
  const key = "synthetic-ingress-service-key";
  const marker = "synthetic request content";
  const baseUrl = "http://127.0.0.1:8787";
  const content = { query: marker, limit: 7, source_ref: "Fixture.Ingress", created_from: date,
    metadata_equals: { key: "tag", value: "" } };
  const search = memory + "/search";
  const sent = [];
  const logged = [];
  const client = createMemoryClient({ baseUrl, apiKey: key, fetch: async (url, init) => {
    sent.push({ url: String(url), method: init.method, body: String(init.body),
      authorization: init.headers.get("authorization"), cookie: init.headers.get("cookie"), csrf: init.headers.get("x-memory-csrf"),
      key: init.headers.get("idempotency-key") });
    return new Response('{"items":[]}', { headers: { "Content-Type": "application/json", "X-Request-Id": id } });
  } });
  let framed;
  const request = await serveDemo(t, { client, log: (event) => logged.push(event) }, key, (incoming) => {
    if (incoming.method === "POST" && incoming.url === search) {
      framed = Object.hasOwn(incoming.headersDistinct, "content-length") ||
        Object.hasOwn(incoming.headersDistinct, "transfer-encoding");
    }
  });
  const session = await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  assert.equal(session.status, 200);
  assert.ok(typeof session.cookie === "string" && session.data?.session?.userId === actor, "The BFF establishes the expected session");
  const token = session.cookie.split(";")[0];
  const { csrf } = session.data.session;
  const credentials = { token, csrf, from: origin, method: "POST" };
  const json = { "Content-Type": "application/json" };
  const valid = Buffer.from(JSON.stringify(content));
  const malformed = Buffer.from(`{"query":"${marker}"`);
  const invalidUtf8 = Buffer.concat([Buffer.from('{"query":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]);
  const media = "unsupported_media_type";
  const bad = "validation_error";
  const cases = [
    ["absent sign-out", sessionUrl, { method: "DELETE", from: origin }, 401, "session_required", "Select a demo identity to continue."],
    ["missing create key", memory, { ...credentials, body: { text: marker } }, 400, bad, "Check the request fields."],
    ["missing media type", search, { ...credentials, rawBody: valid }, 415, media, "Send uncompressed UTF-8 JSON."],
    ["wrong media type", search, { ...credentials, extra: { "Content-Type": "text/plain" }, rawBody: valid }, 415, media, "Send uncompressed UTF-8 JSON."],
    ["unsupported charset", search, { ...credentials, extra: { "Content-Type": "application/json; charset=latin1" }, rawBody: valid }, 415, media, "Send uncompressed UTF-8 JSON."],
    ["unsupported encoding", search, { ...credentials, extra: { ...json, "Content-Encoding": "gzip" }, rawBody: valid }, 415, media, "Send uncompressed UTF-8 JSON."],
    ["empty JSON", search, { ...credentials, extra: json, rawBody: Buffer.alloc(0) }, 400, bad, "Check the request fields."],
    ["absent JSON body", search, { ...credentials, extra: json, unframed: true }, 400, bad, "Check the request fields."],
    ["null JSON", search, { ...credentials, body: null }, 400, bad, "Check the request fields."],
    ["array JSON", search, { ...credentials, body: [] }, 400, bad, "Check the request fields."],
    ["malformed JSON", search, { ...credentials, extra: json, rawBody: malformed }, 400, bad, "Check the request fields."],
    ["invalid UTF-8", search, { ...credentials, extra: json, rawBody: invalidUtf8 }, 400, bad, "Check the request fields."],
  ];
  const privateValues = [key, marker, token, token.split("=")[1], csrf, content.source_ref];
  for (const [label, path, options, status, code, message] of cases) {
    const reply = await request(path, options);
    assert.equal(reply.status, status, `The BFF rejects ${label} at ingress`);
    assert.ok(privateValues.every((value) => !reply.text.includes(value)), "An ingress rejection omits credentials and payload values");
    assert.ok(isDeepStrictEqual(reply.data, { error: { code, message, request_id: reply.requestId } }),
      "The BFF returns the exact safe ingress error");
    assertBoundaryLog(logged, reply, options.method, path);
    assert.equal(sent.length, 0, "Rejected ingress must send no SDK request");
    if (options.unframed) assert.equal(framed, false, "The absent JSON request must arrive without body framing.");
  }

  for (const [path, route] of [
    [memory + "?user_id", memory], [sessionUrl + "?unexpected=yes", sessionUrl],
  ]) {
    const refused = await request(path, { token });
    assert.equal(refused.status, 400, "A missing query value or prohibited query must be refused.");
    assert.ok(isDeepStrictEqual(refused.data, { error: { code: bad, message: "Check the request fields.", request_id: refused.requestId } }));
    assertBoundaryLog(logged, refused, "GET", route);
  }
  const head = await request("/api/demo/health", { method: "HEAD" });
  assert.equal(head.status, 404, "HEAD must not dispatch the demo health GET route.");
  assert.equal(head.text, "");
  assertBoundaryLog(logged, head, "HEAD", "unmatched");
  assert.equal(sent.length, 0, "Refused queries and HEAD must not dispatch an upstream call.");

  const corrected = await request(search, { ...credentials, body: content,
    extra: { "Content-Type": 'application/json; charset="utf-8"', "Content-Encoding": "identity" } });
  assert.equal(corrected.status, 200);
  assert.ok(isDeepStrictEqual(corrected.data, { items: [] }), "The same session reads the exact scoped search result after correction");
  assertBoundaryLog(logged, corrected, "POST", search);
  assert.equal(sent.length, 1, "The corrected scoped search is dispatched exactly once");
  const [outgoing] = sent;
  const { body, ...transport } = outgoing;
  let forwarded;
  try { forwarded = JSON.parse(body); }
  catch { assert.fail("The forwarded search must contain valid JSON"); }
  assert.ok(isDeepStrictEqual(transport, {
    url: baseUrl + "/v1/memories/search", method: "POST", authorization: `Bearer ${key}`, cookie: null, csrf: null, key: null,
  }) && isDeepStrictEqual(forwarded, { user_id: actor, ...content }), "The BFF forwards the exact scoped search options");
  const traces = JSON.stringify(logged);
  assert.ok(privateValues.every((value) => !traces.includes(value)), "Ingress logs omit credentials and payload values");
});

test("BFF reports evidence lookup unavailable for a custom client without the method", async (t) => {
  const key = "synthetic-evidence-host-key";
  const { lookupEvidence: _lookupEvidence, ...client } = createMemoryClient({
    baseUrl: "http://127.0.0.1:8787", apiKey: key,
    fetch: async () => assert.fail("The host should resolve client capability locally."),
  });
  const request = await serveDemo(t, { client }, key);
  const created = await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  assert.equal(created.status, 200);
  const response = await request(memory + "/evidence/lookup", {
    method: "POST", from: origin, token: created.cookie.split(";")[0], csrf: created.data.session.csrf,
    body: { evidence_ref: "Fixture.Revoked" },
  });
  assert.equal(response.status, 503);
  assert.equal(response.data.error.code, "unavailable");
});

test("BFF scopes record and predecessor reads and forwards the exact revision on an explicit edit retry", async (t) => {
  const key = "synthetic-record-service-key";
  const upstream = "http://127.0.0.1:8787";
  const upstreamRequest = "601129e3-51e3-4c0f-9726-862a93927f3f";
  const conflictRequest = "c0f7c018-6ad3-45e7-af44-ad28139d6b57";
  const missingRequest = "e404f946-2770-47a4-a76d-f59d98a7b642";
  const revision = "0dd63e0c-a9c4-4b7e-99b7-7def0fb6dc3b";
  const reviewedRevision = "329c7e31-3c31-4e9f-8f2b-79ac5b042855";
  const savedRevision = "64089427-56e7-4872-8b1d-be98c96fb8e3";
  const record = { id, user_id: actor, text: "Synthetic record text", metadata: { origin: "synthetic scoped metadata" },
    source_ref: "Fixture.Record-Origin", created_at: date, updated_at: date };
  const inconsistent = { ...record, user_id: "demo-riley", text: "Synthetic alternate record text",
    metadata: { hidden: "synthetic alternate metadata" }, source_ref: "Fixture.Alternate" };
  const predecessor = { revision, text: "Synthetic retained predecessor",
    metadata: { previous: "synthetic predecessor metadata" }, updated_at: date };
  const draft = "Synthetic explicit edit draft";
  const invalidRevision = "synthetic invalid predecessor revision";
  const recordPath = memory + "/" + id;
  const recordTemplate = memory + "/{id}";
  const historyPath = recordPath + "/previous";
  const extendedPath = recordPath + "/history";
  const staged = [];
  const sent = [];
  const logged = [];
  const response = (status, data, requestId = upstreamRequest) => new Response(data === undefined ? null : JSON.stringify(data), { status, headers: {
    "X-Request-Id": requestId, "Content-Type": "application/json",
  } });
  const error = (status, code, requestId) => response(status, { error: { code, message: key, request_id: requestId } }, requestId);
  const client = createMemoryClient({ baseUrl: upstream, apiKey: key, fetch: async (url, init) => {
    const headers = new Headers(init.headers);
    sent.push({
      url: String(url), method: init.method, authorization: headers.get("authorization"), cookie: headers.get("cookie"),
      csrf: headers.get("x-memory-csrf"), body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    assert.ok(staged.length, "the loopback host only dispatches staged upstream requests");
    return staged.shift();
  } });
  const request = await serveDemo(t, { client, log: (event) => logged.push(event) }, key);
  const session = await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  assert.equal(session.status, 200);
  assert.equal(session.data.session.userId, actor);
  const token = session.cookie.split(";")[0];
  const { csrf } = session.data.session;

  async function exchange(path, upstreamReply, method = "GET", body) {
    const before = sent.length;
    staged.push(upstreamReply);
    const reply = await request(path, { token, from: origin, csrf, method, body });
    assert.equal(sent.length, before + 1, "one host request reaches the staged upstream");
    const [expectedPath] = path.split("?");
    const scoped = upstream + expectedPath.slice("/api/memory".length) + "?user_id=" + actor;
    assert.ok(isDeepStrictEqual(sent[before], {
      url: scoped, method, body, authorization: `Bearer ${key}`, cookie: null, csrf: null,
    }), method === "PATCH" ? "the BFF forwards the exact if_revision and retention on PATCH" : "the BFF forwards the exact scoped request");
    return reply;
  }

  function assertError(reply, status, code, message, expectedRequest) {
    assert.equal(reply.status, status);
    assert.ok(schemas.RequestId.safeParse(reply.requestId).success);
    assert.deepEqual(reply.data, { error: { code, message, request_id: reply.requestId } });
    if (expectedRequest) assert.equal(reply.requestId, expectedRequest);
    else assert.notEqual(reply.requestId, upstreamRequest);
  }

  function assertLog(reply, method, route) {
    const matches = logged.filter(({ request_id }) => request_id === reply.requestId);
    assert.equal(matches.length, 1);
    const [entry] = matches;
    assert.ok(isDeepStrictEqual(entry, {
      route, method, status: reply.status, request_id: reply.requestId, duration_ms: entry.duration_ms,
    }) && Number.isInteger(entry.duration_ms) && entry.duration_ms >= 0, "the log contains only bounded correlation fields");
  }

  for (const path of [recordPath, historyPath, extendedPath]) {
    const wrongScope = await request(path + "?user_id=demo-riley", { token });
    assert.equal(wrongScope.status, 403);
    assert.equal(wrongScope.data.error.code, "scope_mismatch");
  }
  assert.equal(sent.length, 0);

  const wrongOwner = await exchange(recordPath, response(200, inconsistent));
  assertError(wrongOwner, 503, "unavailable", "The Memory service is unavailable.");
  assertLog(wrongOwner, "GET", recordTemplate);
  const legacy = await exchange(recordPath, response(200, record));
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.data, record, "the same session reads the exact legacy record after a failed upstream response");

  const emptyHistory = { current_revision: revision, previous: null };
  const empty = await exchange(historyPath, response(200, emptyHistory));
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data, emptyHistory);
  const malformed = await exchange(historyPath, response(200, {
    current_revision: reviewedRevision, previous: { ...predecessor, revision: invalidRevision },
  }));
  assertError(malformed, 503, "unavailable", "The Memory service is unavailable.", upstreamRequest);
  assertLog(malformed, "GET", recordTemplate + "/previous");
  const history = { current_revision: reviewedRevision, previous: predecessor };
  const recovered = await exchange(historyPath + "?user_id=" + actor, response(200, history));
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.data, history);

  const conflict = await exchange(recordPath, error(409, "revision_conflict", conflictRequest), "PATCH", { text: draft, if_revision: revision });
  assertError(conflict, 409, "revision_conflict", "This memory changed before the edit could be applied.", conflictRequest);
  assertLog(conflict, "PATCH", recordTemplate);
  const latest = { ...record, revision: reviewedRevision };
  const review = await exchange(recordPath, response(200, latest));
  assert.equal(review.status, 200);
  assert.deepEqual(review.data, latest);
  const saved = { ...latest, revision: savedRevision, text: draft, metadata: { chosen: "synthetic edit metadata" } };
  const edited = await exchange(recordPath, response(200, saved), "PATCH",
    { text: draft, metadata: saved.metadata, if_revision: review.data.revision, retain_previous: true });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.data, saved);

  const extended = { current_revision: savedRevision, items: [
    { ...predecessor, revision: reviewedRevision, change_reason: "Reviewed the synthetic source.",
      evidence_refs: ["Fixture.Earlier-1"] },
    { ...predecessor, consolidated_from: { id: missingRequest, revision: conflictRequest } },
  ] };
  const versions = await exchange(extendedPath, response(200, extended));
  assert.equal(versions.status, 200);
  assert.deepEqual(versions.data, extended);
  assertLog(versions, "GET", recordTemplate + "/history");
  const evidenced = { ...saved, evidence_refs: ["Fixture.Corrected-1", "Fixture.Corrected-2"] };
  const extendedEdit = await exchange(recordPath, response(200, evidenced), "PATCH", {
    text: draft, if_revision: reviewedRevision, retain_history: true, change_reason: "Reviewed the synthetic source.",
    evidence_refs: evidenced.evidence_refs,
  });
  assert.equal(extendedEdit.status, 200);
  assert.deepEqual(extendedEdit.data, evidenced);

  const metadataOnly = { ...saved, revision: "d6d82d10-c9c7-4684-868d-57fb6a320de3", metadata: { chosen: "synthetic metadata-only update" } };
  const metadataEdited = await exchange(recordPath, response(200, metadataOnly), "PATCH",
    { metadata: metadataOnly.metadata, retain_previous: false });
  assert.equal(metadataEdited.status, 200);
  assert.ok(isDeepStrictEqual(metadataEdited.data, metadataOnly), "The host returns the exact metadata-only update response");

  const deleted = await exchange(recordPath, response(204), "DELETE");
  assert.equal(deleted.status, 204);
  assert.equal(deleted.text, "");
  const missing = await exchange(historyPath, error(404, "not_found", missingRequest));
  assertError(missing, 404, "not_found", "This record is unavailable in the current scope.", missingRequest);
  assertLog(missing, "GET", recordTemplate + "/previous");
  const originalHistory = client.history;
  try {
    client.history = undefined;
    const calls = sent.length;
    const unavailable = await request(extendedPath, { token });
    assertError(unavailable, 503, "unavailable", "The Memory service is unavailable.");
    assert.equal(sent.length, calls);
  } finally {
    client.history = originalHistory;
  }
  assert.equal(staged.length, 0);
  const refused = wrongOwner.text + malformed.text + conflict.text + missing.text;
  const traces = JSON.stringify(logged);
  const privateValues = [key, token, token.split("=")[1], csrf, id, actor, inconsistent.user_id, inconsistent.text,
    inconsistent.metadata.hidden, inconsistent.source_ref, record.text, record.metadata.origin, record.source_ref,
    predecessor.text, predecessor.metadata.previous, invalidRevision, revision, reviewedRevision, savedRevision, draft, saved.metadata.chosen,
    metadataOnly.revision, metadataOnly.metadata.chosen];
  assert.ok(privateValues.every((value) => !refused.includes(value) && !traces.includes(value)),
    "errors and logs omit credentials, record identity, revision tokens and content");
});

for (const mode of ["preview", "decision"]) test("demo proxy uses its session scope and CSRF for consolidation " + mode, async (t) => {
  const key = "synthetic-consolidation-bearer";
  const removeId = "b4cbb2a0-61d3-4b22-80d3-84e626d58fea";
  const path = memory + "/consolidation/" + mode;
  const route = "/v1/memories/consolidation/" + mode;
  const pair = { keep_id: id, remove_id: removeId };
  const decision = mode === "decision";
  const body = decision ? { ...pair, keep_revision: id, remove_revision: removeId, decision: "approve" } : pair;
  const receipt = { ...pair, keep_revision: removeId, decision: "approve" };
  const preview = {
    keep: { id, revision: id, evidence_refs: ["Fixture.First"] },
    remove: { id: removeId, revision: removeId, source_ref: "Fixture.Source" },
    replacement: { text: "Synthetic duplicates", metadata: {}, source_ref: "Fixture.Source", evidence_refs: ["Fixture.First"] },
  };
  let count = 0;
  let rejection;
  const client = createMemoryClient({ baseUrl: "https://upstream.test", apiKey: key, fetch: async (url, init) => {
    count += 1;
    assert.equal(String(url), "https://upstream.test" + route);
    assert.equal(init.method, "POST");
    assert.equal(init.headers.get("authorization"), "Bearer " + key);
    assert.equal(init.headers.has("x-memory-csrf"), false);
    assert.deepEqual(JSON.parse(init.body), { ...body, user_id: actor });
    return new Response(JSON.stringify(rejection ? { error: {
      code: "consolidation_conflict", message: "Synthetic conflict", request_id: id,
    } } : decision ? receipt : preview), { status: rejection ? 409 : 200, headers: {
      "content-type": "application/json", "x-request-id": id,
    } });
  } });
  const call = await serveDemo(t, { client }, key);
  const session = await call(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  const token = session.cookie.split(";")[0];
  const input = { token, csrf: session.data.session.csrf, from: origin, method: "POST", body };
  const mismatched = await call(path, { ...input, body: { ...body, user_id: "demo-riley" } });
  assert.equal(mismatched.status, 403);
  assert.equal(mismatched.data.error.code, "scope_mismatch");
  const missingCsrf = await call(path, { ...input, csrf: undefined });
  assert.equal(missingCsrf.data.error.code, "csrf_rejected");
  assert.equal(count, 0);
  const result = await call(path, input);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, decision ? receipt : preview);
  rejection = true;
  const conflict = await call(path, input);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error.code, "consolidation_conflict");
  assert.equal(count, 2);
  if (decision) client.decideConsolidation = undefined;
  else client.previewConsolidation = undefined;
  assert.equal((await call(path, input)).status, 503);
  assert.equal(count, 2);
});

test("demo proxy scopes and protects the semantic indexing and search routes", async (t) => {
  const key = "synthetic-semantic-bearer";
  const index = memory + "/" + id + "/semantic-index";
  const input = { if_revision: id };
  let servedMode = "semantic";
  const calls = [];
  const client = {
    async indexMemory(fields) {
      calls.push(fields);
      return { id, revision: id };
    },
    async search(fields) {
      calls.push(fields);
      return { items: [], explanation: {
        mode: servedMode, matchedOn: servedMode === "semantic" ? "live_embedding" : "live_text", sourceFilterApplied: false,
      } };
    },
  };
  const call = await serveDemo(t, { client }, key);
  const session = await call(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  const token = session.cookie.split(";")[0];
  const headers = { method: "POST", from: origin, token, csrf: session.data.session.csrf };
  const invalidScope = await call(index, { ...headers, body: { ...input, user_id: "demo-riley" } });
  assert.equal(invalidScope.data.error.code, "scope_mismatch");
  const forgery = await call(index, { ...headers, csrf: undefined, body: input });
  assert.equal(forgery.data.error.code, "csrf_rejected");
  assert.deepEqual(calls, []);
  assert.deepEqual((await call(index, { ...headers, body: input })).data, { id, revision: id });
  const search = memory + "/search";
  const query = "icy paths";
  const body = { query, mode: "semantic", explain: true };
  assert.deepEqual((await call(search, { ...headers, body })).data, {
    items: [], explanation: { mode: "semantic", matched_on: "live_embedding", source_filter_applied: false },
  });
  assert.deepEqual(calls, [{ id, userId: actor, ifRevision: id }, { userId: actor, ...body }]);
  servedMode = "lexical";
  assert.equal((await call(search, { ...headers, body })).status, 503);
  client.indexMemory = undefined;
  const disabled = await call(index, { ...headers, body: input });
  assert.equal(disabled.status, 503);
  assert.equal(disabled.data.error.code, "semantic_unavailable");
});

test("demo semantic coverage derives user authority from the session", async (t) => {
  const path = memory + "/semantic-index/coverage";
  const calls = [];
  const client = {
    async semanticIndexCoverage(input) {
      calls.push(input);
      return { scannedCount: 3, indexedCount: 1, truncated: false };
    },
  };
  const call = await serveDemo(t, { client }, "synthetic-coverage-bearer");
  const session = await call(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  const token = session.cookie.split(";")[0];
  assert.equal((await call(path)).status, 401);
  assert.equal((await call(path + "?user_id=demo-riley", { token })).data.error.code, "scope_mismatch");
  assert.equal((await call(path + "?limit=1", { token })).status, 400);
  assert.deepEqual(calls, []);
  const result = await call(path, { token });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { scanned_count: 3, indexed_count: 1, truncated: false });
  assert.deepEqual(calls, [{ userId: actor }]);
  const from = { method: "POST", token, from: origin, csrf: session.data.session.csrf };
  const selector = { source_ref: "Fixture.Source", created_from: "2026-01-02T03:04:05.678Z",
    metadata_equals: { key: "Fixture.Cohort", value: "" } };
  assert.equal((await call(path, { ...from, body: selector })).data.error.code, "semantic_unavailable");
  client.filteredSemanticIndexCoverage = async (input) => {
    calls.push(input);
    return { scannedCount: 3, matchingCount: 2, indexedCount: 1, truncated: false };
  };
  assert.equal((await call(path, { ...from, csrf: undefined, body: selector })).data.error.code, "csrf_rejected");
  assert.equal((await call(path, { ...from, body: { ...selector, workspace_id: "foreign" } })).status, 400);
  const filtered = await call(path, { ...from, body: selector });
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.data, { scanned_count: 3, matching_count: 2, indexed_count: 1, truncated: false });
  assert.deepEqual(calls.at(-1), {
    userId: actor, sourceRef: selector.source_ref, createdFrom: selector.created_from, metadataEquals: selector.metadata_equals,
  });

  client.semanticIndexCoverage = undefined;
  const disabled = await call(path, { token });
  assert.equal(disabled.status, 503);
  assert.equal(disabled.data.error.code, "semantic_unavailable");
});

test("demo duplicate discovery derives user authority from the session", async (t) => {
  const path = memory + "/consolidation/candidates";
  const calls = [];
  const client = {
    async discoverConsolidationCandidates(input) {
      calls.push(input);
      return { groups: [], scannedCount: 256, truncated: true };
    },
  };
  const call = await serveDemo(t, { client }, "synthetic-discovery-bearer");
  const session = await call(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  const token = session.cookie.split(";")[0];
  assert.equal((await call(path)).status, 401);
  assert.equal((await call(path + "?user_id=demo-riley", { token })).data.error.code, "scope_mismatch");
  assert.equal((await call(path + "?limit=1", { token })).status, 400);
  assert.deepEqual(calls, []);
  const result = await call(path, { token });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { groups: [], scanned_count: 256, truncated: true });
  assert.deepEqual(calls, [{ userId: actor }]);
  client.discoverConsolidationCandidates = undefined;
  assert.equal((await call(path, { token })).status, 503);
});

test("demo profile refresh binds the session and passes revision evidence", async (t) => {
  const path = memory + "/profile/refresh";
  const calls = [];
  const client = {
    async refreshProfile(input) {
      calls.push(input);
      return { attributes: [
        { key: "digest", value: false, evidence: { id, revision: id, sourceRef: "Fixture.Settings", evidenceRefs: ["Fixture.Note"] } },
        { key: "days", value: 2.5, evidence: { id, revision: id } },
      ] };
    },
  };
  const call = await serveDemo(t, { client }, "synthetic-profile-bearer");
  const session = await call(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  const token = session.cookie.split(";")[0];
  const keys = ["digest", "days"];
  const body = { keys };
  const headers = { method: "POST", from: origin, token, csrf: session.data.session.csrf };
  assert.equal((await call(path, { ...headers, body: { ...body, user_id: "demo-riley" } })).data.error.code, "scope_mismatch");
  assert.equal((await call(path, { ...headers, csrf: undefined, body })).data.error.code, "csrf_rejected");
  assert.deepEqual(calls, []);
  const result = await call(path, { ...headers, body });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { attributes: [
    { key: "digest", value: false, evidence: { id, revision: id, source_ref: "Fixture.Settings", evidence_refs: ["Fixture.Note"] } },
    { key: "days", value: 2.5, evidence: { id, revision: id } },
  ] });
  assert.deepEqual(calls, [{ userId: actor, keys }]);
  client.refreshProfile = undefined;
  assert.equal((await call(path, { ...headers, body })).status, 503);
});

test("demo evidence withdrawal binds preview and approval to the authenticated session", async (t) => {
  const withdrawal = memory + "/evidence/withdrawal";
  const previewPath = withdrawal + "/preview";
  const applyPath = withdrawal + "/apply";
  const keptId = "852c60a9-747c-4cb8-b8d7-08f6b11497d9";
  const keptRevision = "69076605-6579-4e88-bfc4-01d3e3b9af48";
  const evidenceRef = "Fixture.Withdrawn";
  const independent = "Fixture.Independent";
  const reviewToken = "e".repeat(64);
  const previewBody = { evidence_ref: evidenceRef };
  const items = [{ id, revision: id }, { id: keptId, revision: keptRevision }];
  const applyBody = { ...previewBody, items, review_token: reviewToken };
  const calls = [];
  const client = {
    async previewEvidenceWithdrawal(input) {
      calls.push(["preview", input]);
      return { reviewToken, items: [
        { ...items[0], action: "delete", remainingEvidenceRefs: [], retainedRemoved: 1, retainedUpdated: 0 },
        { ...items[1], action: "keep", remainingEvidenceRefs: [independent], retainedRemoved: 2, retainedUpdated: 1 },
      ] };
    },
    async applyEvidenceWithdrawal(input) {
      calls.push(["apply", input]);
      return { deletedIds: [id], keptIds: [keptId] };
    },
  };
  const call = await serveDemo(t, { client }, "synthetic-withdrawal-bearer");
  const session = await call(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  const token = session.cookie.split(";")[0];
  const auth = { method: "POST", from: origin, token, csrf: session.data.session.csrf };
  for (const [path, body] of [[previewPath, previewBody], [applyPath, applyBody]]) {
    const anonymous = await call(path, { ...auth, token: undefined, body });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.data.error.code, "session_required");
    const missingCsrf = await call(path, { ...auth, csrf: undefined, body });
    assert.equal(missingCsrf.status, 403);
    assert.equal(missingCsrf.data.error.code, "csrf_rejected");
    const foreignOrigin = await call(path, { ...auth, from: "https://unapproved.test", body });
    assert.equal(foreignOrigin.status, 403);
    assert.equal(foreignOrigin.data.error.code, "origin_rejected");
    const forgedScope = await call(path, { ...auth, body: { ...body, user_id: "demo-riley" } });
    assert.equal(forgedScope.status, 403);
    assert.equal(forgedScope.data.error.code, "scope_mismatch");
    const queryScope = await call(path + "?user_id=demo-riley", { ...auth, body });
    assert.equal(queryScope.status, 400);
    assert.equal(queryScope.data.error.code, "validation_error");
  }
  const missingToken = await call(applyPath, { ...auth, body: { ...previewBody, items } });
  assert.equal(missingToken.status, 400);
  assert.equal(missingToken.data.error.code, "validation_error");
  assert.deepEqual(calls, []);

  const preview = await call(previewPath, { ...auth, body: previewBody });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.data, { review_token: reviewToken, items: [
    { ...items[0], action: "delete", remaining_evidence_refs: [], retained_removed: 1, retained_updated: 0 },
    { ...items[1], action: "keep", remaining_evidence_refs: [independent], retained_removed: 2, retained_updated: 1 },
  ] });

  const applied = await call(applyPath, { ...auth, body: applyBody });
  assert.equal(applied.status, 200);
  assert.deepEqual(applied.data, { deleted_ids: [id], kept_ids: [keptId] });
  assert.deepEqual(calls, [
    ["preview", { userId: actor, evidenceRef }],
    ["apply", { userId: actor, evidenceRef, items, reviewToken }],
  ]);

  client.previewEvidenceWithdrawal = undefined;
  client.applyEvidenceWithdrawal = undefined;
  for (const [path, body] of [[previewPath, previewBody], [applyPath, applyBody]]) {
    const unavailable = await call(path, { ...auth, body });
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.data.error.code, "unavailable");
  }
});

test("demo retention apply uses the same scope and CSRF checks as preview", async (t) => {
  const path = memory + "/retention/apply";
  const calls = [];
  const client = {
    async applyRetention(input) {
      calls.push(input);
      return { deletedIds: [id] };
    },
  };
  const call = await serveDemo(t, { client }, "synthetic-retention-bearer");
  const session = await call(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  const token = session.cookie.split(";")[0];
  const createdThrough = "2026-01-02T03:04:05.678Z";
  const items = [{ id, revision: id }];
  const metadataEquals = { key: "Fixture.Class", value: "" };
  const body = { created_through: createdThrough, items };
  const headers = { method: "POST", from: origin, token, csrf: session.data.session.csrf };
  assert.equal((await call(path, { ...headers, body: { ...body, user_id: "demo-riley" } })).data.error.code, "scope_mismatch");
  assert.equal((await call(path, { ...headers, csrf: undefined, body })).data.error.code, "csrf_rejected");
  assert.deepEqual(calls, []);
  assert.deepEqual((await call(path, { ...headers, body })).data, { deleted_ids: [id] });
  const filtered = { ...body, source_ref: "Fixture.Source", metadata_equals: metadataEquals };
  assert.equal((await call(path, { ...headers, body: filtered })).status, 200);
  assert.deepEqual(calls, [
    { userId: actor, createdThrough, items },
    { userId: actor, createdThrough, items, sourceRef: "Fixture.Source", metadataEquals },
  ]);
  client.applyRetention = undefined;
  assert.equal((await call(path, { ...headers, body })).status, 503);
});

test("demo retention preview enforces the session and maps optional filters", async (t) => {
  const key = "synthetic-retention-bearer";
  const path = memory + "/retention/preview";
  const createdAt = "2026-01-02T03:04:05.678Z";
  const metadataEquals = { key: "Fixture.Class", value: "" };
  const calls = [];
  const client = {
    async previewRetention(input) {
      calls.push(input);
      return { items: [{ id, revision: id, createdAt }], hasMore: Boolean(input.limit),
        ...(input.cursor === undefined ? {} : { nextCursor: input.limit ? "fixture.next" : null }) };
    },
  };
  const call = await serveDemo(t, { client }, key);
  const session = await call(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  const token = session.cookie.split(";")[0];
  const body = { created_through: createdAt, limit: 1, source_ref: "Fixture.Source", metadata_equals: metadataEquals };
  const headers = { method: "POST", from: origin, token, csrf: session.data.session.csrf };
  assert.equal((await call(path, { ...headers, body: { ...body, user_id: "demo-riley" } })).data.error.code, "scope_mismatch");
  assert.equal((await call(path, { ...headers, csrf: undefined, body })).data.error.code, "csrf_rejected");
  assert.deepEqual(calls, []);
  const result = await call(path, { ...headers, body });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { items: [{ id, revision: id, created_at: createdAt }], has_more: true });
  const unfiltered = { created_through: createdAt };
  assert.equal((await call(path, { ...headers, body: unfiltered })).status, 200);
  const paged = await call(path, { ...headers, body: { ...body, cursor: null } });
  assert.equal(paged.status, 200);
  assert.deepEqual(paged.data, { ...result.data, next_cursor: "fixture.next" });
  const resumed = await call(path, { ...headers, body: {
    ...unfiltered, source_ref: body.source_ref, metadata_equals: metadataEquals, cursor: paged.data.next_cursor,
  } });
  assert.equal(resumed.status, 200);
  assert.deepEqual(resumed.data, { ...result.data, has_more: false, next_cursor: null });
  assert.deepEqual(calls, [
    { userId: actor, createdThrough: createdAt, limit: 1, sourceRef: "Fixture.Source", metadataEquals },
    { userId: actor, createdThrough: createdAt },
    { userId: actor, createdThrough: createdAt, limit: 1, cursor: null, sourceRef: "Fixture.Source", metadataEquals },
    { userId: actor, createdThrough: createdAt, cursor: "fixture.next", sourceRef: "Fixture.Source", metadataEquals },
  ]);
  client.previewRetention = undefined;
  assert.equal((await call(path, { ...headers, body })).status, 503);
});

test("assistant binds the active session, refuses scope overrides and drops late reads", async (t) => {
  const route = "/api/demo/assistant";
  const disabled = await serveDemo(t, {}, "private");
  assert.equal((await disabled(route, { method: "POST" })).status, 404);
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  const calls = [];
  const request = await serveDemo(t, { assistant: async (user, query) => {
    calls.push([user, query]);
    if (query === "outage") throw new Error("private");
    if (query === "slow") {
      started.resolve();
      await late.promise;
      return { items: [{ text: "private" }] };
    }
    return { items: [] };
  } }, "private");
  const open = { method: "POST", from: origin, body: { alias: "Mira" } };
  const first = await request(sessionUrl, open);
  const token = first.cookie.split(";")[0];
  assert.equal(first.data.session.assistant, true);
  assert.equal((await request(sessionUrl, { token })).data.session.assistant, true);
  const auth = { method: "POST", token, from: origin, csrf: first.data.session.csrf };
  const ask = (body, options) => request(route, { ...auth, body, ...options });
  const query = { query: "deployment" };
  assert.equal((await ask(query, { token: undefined })).status, 401);
  assert.equal((await ask(query, { from: "https://wrong.test" })).status, 403);
  assert.equal((await ask(query, { csrf: undefined })).status, 403);
  for (const body of [null, {}, { query: " " }, { query: "é".repeat(513) }, { ...query, user_id: actor },
    { ...query, limit: 5 }, { ...query, workspace_id: "other" }]) assert.equal((await ask(body)).status, 400);
  assert.equal((await request(route + "?user_id=other", { ...auth, body: query })).status, 400);
  assert.equal(calls.length, 0);
  assert.deepEqual((await ask(query)).data, { items: [] });
  assert.deepEqual(calls, [[actor, query.query]]);
  assert.equal((await ask({ query: "outage" })).status, 503);
  const pending = ask({ query: "slow" });
  await started.promise;
  const next = await request(sessionUrl, { ...auth, body: { alias: "Riley" } });
  late.resolve();
  assert.equal((await pending).status, 401);
  assert.equal((await ask(query, { token: next.cookie.split(";")[0], csrf: next.data.session.csrf })).status, 200);
  assert.deepEqual(calls.at(-1), ["demo-riley", query.query]);
});

test("assistant process uses private pipes, validates projections and bounds simultaneous reads", async (t) => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "demo-graph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const python = join(dir, "fixture");
  const reader = "synthetic-demo-reader";
  const settings = { ...syntheticDemoEnv, DEMO_ASSISTANT_PYTHON: python, DEMO_ASSISTANT_API_KEY: reader };
  for (const changes of [{ DEMO_ASSISTANT_PYTHON: undefined }, { DEMO_ASSISTANT_PYTHON: "python" },
    { DEMO_ASSISTANT_API_KEY: undefined }, { DEMO_ASSISTANT_API_KEY: " " }]) {
    assert.throws(() => demoConfig({ ...settings, ...changes }), /Set DEMO_ASSISTANT/);
  }
  const { assistant } = demoConfig(settings);
  await assert.rejects(assistant(actor, "missing"), { code: "ENOENT" });
  await writeFile(python, `#!${process.execPath}
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args.length !== 3 || args[0] !== "-I" || !args[1].endsWith("/examples/mcp/assistant_graph.py") ||
        args[2] !== "--stdio" || process.env.MEMORY_API_KEY !== "${reader}" ||
        process.env.MEMORY_BASE_URL !== "${settings.DEMO_MEMORY_BASE_URL}" || process.env.MEMORY_USER_ID !== "${actor}" ||
        process.env.PATH || process.env.DEMO_MEMORY_API_KEY) process.exit(1);
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    if (Object.keys(input).length !== 1) process.exit(2);
    process.stdout.write(input.query);
  `, { mode: 0o700 });
  const item = { id, text: "Synthetic", revision: null, source_ref: null };
  const page = { items: [item, { ...item, id: crypto.randomUUID(), revision: id, source_ref: "Note.1" }] };
  const read = (result) => assistant(actor, JSON.stringify(result));
  const first = read({ ...page, request_id: id });
  const empty = { items: [], request_id: crypto.randomUUID() };
  const second = read(empty);
  await assert.rejects(read(page), /busy/);
  assert.deepEqual(await first, { ...page, request_id: id });
  assert.deepEqual(await second, empty);
  for (const request_id of ["private", null, id.toUpperCase(), id.replace("-4a0c-", "-5a0c-")]) {
    await assert.rejects(read({ ...page, request_id }));
  }
  for (const invalid of [{ error: "private" }, { items: [], extra: "private" }, { items: Array(6).fill(item) },
    { items: [{ ...item, user_id: "other" }] }, { items: [{ ...item, revision: "bad" }] }]) {
    await assert.rejects(read(invalid));
  }
  assert.deepEqual(await read(page), page);
});

test("assistant inspection binds both reads to one user and revision and projects only evidence IDs", async (t) => {
  const route = "/api/demo/assistant/inspect";
  const assistant = async () => ({ items: [] });
  for (const options of [{}, { assistant }]) {
    const disabled = await serveDemo(t, options, "private");
    assert.equal((await disabled(route, { method: "POST" })).status, 404);
  }
  const revision = crypto.randomUUID();
  const body = { id, revision };
  const calls = [];
  const current = { ...body, userId: actor, text: "private", metadata: { private: true } };
  const history = { currentRevision: revision, items: [] };
  const reader = {
    get: async (input) => { calls.push(input); return current; },
    history: async (input) => { calls.push(input); return history; },
  };
  const request = await serveDemo(t, { assistant, assistantReader: reader }, "private");
  const first = await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
  const auth = { method: "POST", token: first.cookie.split(";")[0], from: origin, csrf: first.data.session.csrf };
  const inspect = (options) => request(route, { ...auth, body, ...options });
  assert.equal((await inspect({ token: undefined })).status, 401);
  assert.equal((await inspect({ from: "https://wrong.test" })).status, 403);
  assert.equal((await inspect({ csrf: undefined })).status, 403);
  assert.equal((await request(route + "?id=other", { ...auth, body })).status, 400);
  for (const invalid of [{ id }, { revision }, { ...body, revision: "bad" }, { ...body, id: "bad" },
    { ...body, user_id: actor }, { ...body, workspace_id: "other" }]) {
    assert.equal((await inspect({ body: invalid })).status, 400);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual((await inspect()).data, { current: { revision, evidence_refs: [] }, retained: [] });
  assert.deepEqual(calls, [{ id, userId: actor }, { id, userId: actor }]);
  current.evidenceRefs = ["Page.2", "Page.1"];
  history.items = [
    { revision: crypto.randomUUID(), evidenceRefs: ["Page.3"], changeReason: "private", text: "private" },
    { revision: id, metadata: { private: true } },
  ];
  assert.deepEqual((await inspect()).data, {
    current: { revision, evidence_refs: current.evidenceRefs },
    retained: [{ revision: history.items[0].revision, evidence_refs: ["Page.3"] }, { revision: id, evidence_refs: [] }],
  });
  history.currentRevision = id;
  assert.equal((await inspect()).status, 404);
  reader.history = async () => { throw new Error("private"); };
  assert.equal((await inspect()).status, 503);
  for (const mismatch of [{ id: revision }, { userId: "demo-riley" }, { revision: undefined }, { revision: id }]) {
    reader.get = async () => ({ ...current, ...mismatch });
    assert.equal((await inspect()).status, 404);
  }
  for (const error of [new MemoryApiError("network"), new MemoryApiError("http", { status: 403 }),
    new MemoryApiError("http", { status: 404 })]) {
    reader.get = async () => { throw error; };
    assert.equal((await inspect()).status, error.status === 404 ? 404 : 503);
  }
});

test("assistant inspection stops between reads and drops late evidence after sign-out", async (t) => {
  for (const phase of ["get", "history"]) {
    const started = Promise.withResolvers();
    const late = Promise.withResolvers();
    const match = { id, revision: id };
    const reader = {
      get: async () => ({ ...match, userId: actor }),
      history: async () => assert.fail("no history after sign-out"),
    };
    reader[phase] = async () => { started.resolve(); return late.promise; };
    const request = await serveDemo(t, { assistant: async () => ({}), assistantReader: reader }, "private");
    const first = await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
    const auth = { token: first.cookie.split(";")[0], from: origin, csrf: first.data.session.csrf };
    const pending = request("/api/demo/assistant/inspect", { ...auth, method: "POST", body: match });
    await started.promise;
    assert.equal((await request(sessionUrl, { ...auth, method: "DELETE" })).status, 204);
    late.resolve({ ...match, userId: actor, currentRevision: id, items: [], evidenceRefs: ["private"] });
    assert.equal((await pending).status, 401);
  }
});

const preferenceRoute = "/api/demo/assistant/preference";

async function openPreferenceSession(request, alias = "Mira") {
  const first = await request(sessionUrl, { method: "POST", from: origin, body: { alias } });
  const token = first.cookie.split(";")[0];
  assert.equal(first.data.session.preference, true);
  assert.deepEqual((await request(sessionUrl, { token })).data.session, first.data.session);
  return { method: "POST", token, from: origin, csrf: first.data.session.csrf, body: {} };
}

test("preference review requires a protected empty request and a matching current revision", async t => {
  const assistant = async () => assert.fail("no graph call");
  const assistantReader = {};
  for (const options of [{}, { assistant }, { assistant, assistantReader }]) {
    const disabled = await serveDemo(t, options, "private");
    assert.equal((await disabled(preferenceRoute, { method: "POST" })).status, 404);
    const login = await disabled(sessionUrl, { method: "POST", from: origin, body: { alias: "Mira" } });
    const token = login.cookie.split(";")[0];
    assert.equal(Object.hasOwn(login.data.session, "preference"), false);
    assert.equal(Object.hasOwn(login.data.session, "preferenceReview"), false);
    assert.deepEqual((await disabled(sessionUrl, { token })).data.session, login.data.session);
  }
  const revision = crypto.randomUUID();
  const target = { state: "live", id, revision };
  const current = { id, revision, userId: actor, text: "Synthetic preference", metadata: { private: true } };
  const calls = [];
  let resolution = target;
  const request = await serveDemo(t, {
    assistant, assistantReader, resolvePreference: async userId => {
      calls.push(userId);
      if (resolution instanceof Error) throw resolution;
      return resolution;
    },
  }, "private");
  const auth = await openPreferenceSession(request);
  const read = options => request(preferenceRoute, { ...auth, ...options });
  assert.equal((await read({ token: undefined })).status, 401);
  assert.equal((await read({ from: "https://wrong.test" })).status, 403);
  assert.equal((await read({ csrf: undefined })).status, 403);
  assert.equal((await request(preferenceRoute + "?key=bad", auth)).status, 400);
  for (const body of [null, [], { user_id: actor }, { key: id }, { action: "delete" }, { workspace_id: "other" }]) {
    assert.equal((await read({ body })).status, 400);
  }
  assert.equal(calls.length, 0);
  assistantReader.get = async input => { calls.push(input); return current; };
  assert.deepEqual((await read()).data, { ...target, text: current.text });
  assert.deepEqual(calls, [actor, { id, userId: actor }]);
  resolution = new MemoryApiError("http", { status: 404 });
  assert.equal((await read()).status, 404);
  resolution = { state: "live", id };
  assert.equal((await read()).status, 503);
  assert.deepEqual(calls.slice(2), [actor, actor]);
  resolution = target;
  assistantReader.get = async () => ({ ...current, text: { private: true } });
  assert.equal((await read()).status, 503);
  for (const mismatch of [{ id: revision }, { userId: "demo-riley" }, { revision: undefined }, { revision: id }]) {
    assistantReader.get = async () => ({ ...current, ...mismatch, text: "private" });
    assert.equal((await read()).status, 404);
  }
  for (const error of [new Error("private"), new MemoryApiError("network"), new MemoryApiError("http", { status: 403 }),
    new MemoryApiError("http", { status: 404 })]) {
    assistantReader.get = async () => { throw error; };
    assert.equal((await read()).status, error.status === 404 ? 404 : 503);
  }
});

test("preference review stops on sign-out or expiry during either read", async t => {
  for (const path of [preferenceRoute, previewDelete]) for (const phase of ["resolve", "get"]) {
    let now = 0;
    const started = Promise.withResolvers();
    const late = Promise.withResolvers();
    const wait = () => { started.resolve(); return late.promise; };
    const target = { state: "live", id, revision: id };
    let reads = 0;
    const request = await serveDemo(t, {
      ...reviewOptions, now: () => now, sessionTtlMs: 100,
      resolvePreference: async () => phase === "resolve" ? wait() : target,
      assistantReader: { get: async () => { reads++; return wait(); } },
    }, "private");
    const auth = await openPreferenceSession(request);
    const pending = request(path, { ...auth, body: path === preferenceRoute ? {} : { id, revision: id } });
    await demoObservation(started.promise, phase);
    if (phase === "resolve") assert.equal((await request(sessionUrl, { ...auth, method: "DELETE", body: undefined })).status, 204);
    else now = 100;
    late.resolve(phase === "resolve" ? target : { ...target, userId: actor, text: "private" });
    assert.equal((await pending).status, 401);
    assert.equal(reads, phase === "resolve" ? 0 : 1);
  }
});

test("preference configuration pins both subjects and keeps resolver credentials separate from reads", async t => {
  const { mkdir, mkdtemp, rename, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { preferenceKey, provisionPreferenceKeys } = await import("../demo/server/dist/preference-keys.js");
  const directory = await mkdtemp(join(tmpdir(), "demo-preference-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = "Demo.1";
  await mkdir(join(directory, "fresh-" + workspace), { mode: 0o700 });
  const pin = provisionPreferenceKeys(directory, workspace);
  const calls = [];
  const live = { state: "live", id, revision: id };
  const keys = [];
  let reply = { state: "absent" };
  const listener = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, req.headers.authorization, body && JSON.parse(body)]);
    if (req.url === "/v1/assistant/apply") keys.push(req.headers["idempotency-key"]);
    res.writeHead(200, { "content-type": "application/json", "x-request-id": crypto.randomUUID() });
    res.end(JSON.stringify(req.method === "GET" ? {
      id, revision: id, user_id: actor, created_at: date, updated_at: date, text: "Synthetic preference", metadata: {},
    } : reply));
  });
  const port = await listenForDemoTest(t, listener);
  const settings = {
    ...syntheticDemoEnv, DEMO_MEMORY_BASE_URL: "http://127.0.0.1:" + port,
    DEMO_ASSISTANT_PYTHON: "/unused", DEMO_ASSISTANT_API_KEY: "private-reader",
    DEMO_PREFERENCE_DIRECTORY: directory, DEMO_PREFERENCE_WORKSPACE: workspace, DEMO_PREFERENCE_PIN: pin,
    DEMO_PREFERENCE_MIRA_API_KEY: "private-mira", DEMO_PREFERENCE_RILEY_API_KEY: "private-riley",
  };
  for (const name of Object.keys(settings).filter(name => name.startsWith("DEMO_PREFERENCE_"))) {
    assert.throws(() => demoConfig({ ...settings, [name]: undefined }), /Check the demo preference/);
  }
  for (const change of [
    { DEMO_ASSISTANT_PYTHON: undefined, DEMO_ASSISTANT_API_KEY: undefined },
    { DEMO_PREFERENCE_PIN: "wrong" }, { DEMO_PREFERENCE_WORKSPACE: "Other" },
    { DEMO_PREFERENCE_MIRA_API_KEY: "invalid key" }, { DEMO_PREFERENCE_MIRA_API_KEY: settings.DEMO_MEMORY_API_KEY },
    { DEMO_PREFERENCE_RILEY_API_KEY: "private-reader" }, { DEMO_PREFERENCE_RILEY_API_KEY: "private-mira" },
  ]) assert.throws(() => demoConfig({ ...settings, ...change }), /Check the demo preference/);
  const logs = [];
  const request = await serveDemo(t, { ...demoConfig(settings), log: event => logs.push(event) }, "private");
  const mira = await openPreferenceSession(request);
  const riley = await openPreferenceSession(request, "Riley");
  for (const action of ["resolve", "apply"]) {
    const blocked = await request("/api/memory/v1/assistant/" + action, mira);
    assert.equal(blocked.status, 404);
    assert.equal(blocked.data.error.code, "not_found");
  }
  assert.equal(calls.length, 0);
  const resolve = (user, key) => ["POST", "/v1/assistant/resolve", "Bearer " + key, {
    user_id: user, namespace: "preferences", key: preferenceKey(directory, workspace, pin, user),
  }];
  const miraCall = resolve(actor, "private-mira");
  const rileyCall = resolve("demo-riley", "private-riley");
  assert.deepEqual((await request(preferenceRoute, mira)).data, reply);
  reply = { state: "retired" };
  assert.deepEqual((await request(preferenceRoute, riley)).data, reply);
  reply = { ...live, extra: "private" };
  assert.equal((await request(preferenceRoute, mira)).status, 503);
  reply = live;
  assert.deepEqual((await request(preferenceRoute, mira)).data, { ...live, text: "Synthetic preference" });
  const principals = { DEMO_PREFERENCE_MIRA_PRINCIPAL_ID: "private-1", DEMO_PREFERENCE_RILEY_PRINCIPAL_ID: "private-2" };
  for (const name of Object.keys(principals)) {
    for (const invalid of [undefined, "", "bad id", "x".repeat(129)]) {
      assert.throws(() => demoConfig({ ...settings, ...principals, [name]: invalid }), /Check the demo preference/);
    }
    assert.throws(() => demoConfig({ ...syntheticDemoEnv, [name]: principals[name] }), /Check the demo preference/);
  }
  for (const route of [preparePreference, cancelPreference, previewDelete, prepareDelete]) assert.equal((await request(route, mira)).status, 404);
  const configured = demoConfig({ ...settings, ...principals });
  const review = await serveDemo(t, { ...configured, log: event => logs.push(event) }, "private");
  const prepare = async alias => review(preparePreference, {
    ...await openPreferenceSession(review, alias), body: { text: "Synthetic proposal" },
  });
  assert.equal((await prepare("Mira")).status, 200);
  for (const path of [previewDelete, prepareDelete]) {
    assert.equal((await review(path, { ...await openPreferenceSession(review), body: { id, revision: id } })).status, 200);
  }
  reply = { state: "absent" };
  assert.equal((await prepare("Riley")).status, 200);
  assert.ok(isDeepStrictEqual(configured.preferenceScope(actor), {
    workspace, principal: "private-1", key: miraCall[3].key,
  }));
  assert.ok(isDeepStrictEqual(configured.preferenceScope("demo-riley"), {
    workspace, principal: "private-2", key: rileyCall[3].key,
  }));
  for (const route of [confirmPreference, reconcilePreference]) assert.equal((await review(route, mira)).status, 404);
  const enabled = { ...settings, ...principals, DEMO_PREFERENCE_CONFIRM: "true" };
  for (const invalid of [
    { ...settings, DEMO_PREFERENCE_CONFIRM: "true" }, { ...enabled, DEMO_PREFERENCE_CONFIRM: "yes" },
    { ...syntheticDemoEnv, DEMO_PREFERENCE_CONFIRM: "true" },
    { ...syntheticDemoEnv, DEMO_PREFERENCE_DELETE_CONFIRM: "true" },
    { ...settings, DEMO_PREFERENCE_DELETE_CONFIRM: "true" },
    { ...enabled, DEMO_PREFERENCE_DELETE_CONFIRM: "false" },
  ]) assert.throws(() => demoConfig(invalid), /Check the demo preference/);
  const writer = await serveDemo(t, { ...demoConfig(enabled), log: event => logs.push(event) }, "private");
  const applied = [];
  for (const [alias, lookup, reviewer] of [["Mira", miraCall, "reviewer-1"], ["Riley", rileyCall, "reviewer-2"]]) {
    const auth = await openPreferenceSession(writer, alias);
    reply = { state: "absent" };
    const text = "Synthetic proposal";
    const { data } = await writer(preparePreference, { ...auth, body: { text } });
    reply = createdPreference;
    const result = await writer(confirmPreference, { ...auth, body: { handle: data.handle } });
    assert.deepEqual(result.data, reply);
    assert.ok(schemas.IdempotencyKey.safeParse(keys.at(-1)).success && keys.at(-1) !== data.handle);
    applied.push(lookup, ["POST", "/v1/assistant/apply", lookup[2], {
      ...lookup[3], action: "put", actor: reviewer, text, expected: "absent", expires_at: data.expires_at,
    }]);
  }
  const deletion = { ...settings, ...principals, DEMO_PREFERENCE_DELETE_CONFIRM: "true" };
  const remover = await serveDemo(t, { ...demoConfig(deletion), log: event => logs.push(event) }, "private");
  for (const path of [confirmDelete, reconcileDelete]) {
    assert.equal((await writer(path, { method: "POST" })).status, 404);
    assert.equal((await review(path, { method: "POST" })).status, 404);
  }
  for (const path of [confirmPreference, reconcilePreference]) {
    assert.equal((await remover(path, { method: "POST" })).status, 404);
  }
  const login = await openPreferenceSession(remover);
  assert.equal((await remover(sessionUrl, { token: login.token })).data.session.preferenceConfirm, undefined);
  reply = live;
  const expected = { id, revision: id };
  const { handle, expires_at } = (await remover(prepareDelete, { ...login, body: expected })).data;
  reply = { ...expected, outcome: "deleted", sequence: "2" };
  for (const path of [confirmDelete, reconcileDelete]) {
    assert.deepEqual((await remover(path, { ...login, body: { handle } })).data, reply);
  }
  assert.equal(new Set(keys).size, 3);
  assert.ok(keys.at(-1) !== handle);
  await rename(join(directory, "bound"), join(directory, "backup"));
  assert.equal((await request(preferenceRoute, mira)).status, 503);
  assert.equal((await prepare("Mira")).status, 503);
  const get = ["GET", "/v1/memories/" + id + "?user_id=" + actor, "Bearer private-reader", ""];
  assert.ok(isDeepStrictEqual(calls, [
    miraCall, rileyCall, miraCall, miraCall, get, miraCall, get, miraCall, get, miraCall, get, rileyCall, ...applied,
    miraCall, get, ["POST", "/v1/assistant/apply", miraCall[2], {
      ...miraCall[3], action: "delete", actor: "reviewer-1", expected, expires_at,
    }],
  ]), "Only the subject writers and scoped reader receive requests");
  for (const value of ["private", "Synthetic preference", "Synthetic proposal", ...keys, pin, miraCall[3].key, rileyCall[3].key]) {
    assert.ok(!JSON.stringify(logs).includes(value));
  }
});

const previewDelete = preferenceRoute + "/preview-delete";
const prepareDelete = preferenceRoute + "/prepare-delete";
const confirmDelete = preferenceRoute + "/confirm-delete";
const reconcileDelete = preferenceRoute + "/reconcile-delete";
const preparePreference = preferenceRoute + "/prepare";
const cancelPreference = preferenceRoute + "/cancel";
const reviewOptions = {
  assistant: async () => assert.fail("Review never runs the graph"),
  assistantReader: {},
  resolvePreference: async () => ({ state: "absent" }),
  preferenceScope: () => ({ workspace: "Demo.1", principal: "private-principal", key: id }),
};

test("deletion preview verifies the live response style without approving or replacing a review", async t => {
  const body = { id, revision: crypto.randomUUID() };
  const target = { state: "live", ...body };
  const text = "Synthetic response style";
  const calls = [];
  let sources = {};
  const request = await serveDemo(t, {
    ...reviewOptions,
    resolvePreference: async userId => { calls.push(userId); return target; },
    assistantReader: {
      get: async input => { calls.push(input); return { ...body, userId: input.userId, text, ...sources }; },
      history: async () => calls.push("history"),
    },
    assistant: async () => calls.push("graph"),
    applyPreference: async () => calls.push("apply"),
    client: { delete: async () => calls.push("delete") },
  }, "private");
  for (const [alias, userId] of [["Mira", actor], ["Riley", "demo-riley"]]) {
    const auth = await openPreferenceSession(request, alias);
    sources = {};
    const { handle } = (await request(preparePreference, { ...auth, body: { text: "New draft" } })).data;
    sources = { sourceRef: "private", evidenceRefs: ["private"] };
    calls.length = 0;
    const preview = await request(previewDelete, { ...auth, body });
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.data, {
      ...body, text,
      warning: "Deleting this response style would remove its text, evidence and retained history and permanently retire its key. This preview does not check holds, reserve the revision or authorize deletion.",
    });
    assert.equal((await request(confirmPreference, { ...auth, body: preview.data })).status, 400);
    assert.equal((await request(cancelPreference, { ...auth, body: { handle } })).status, 204);
    assert.deepEqual(calls, [userId, { id, userId }]);
  }
});

for (const path of [previewDelete, prepareDelete]) {
  test(path === previewDelete ? "deletion preview rejects stale targets, changed authority and failed reads"
    : "deletion review rejects stale targets, changed authority and failed reads", async t => {
    const body = { id, revision: crypto.randomUUID() };
    const live = { ...body, state: "live" };
    let target = live;
    let record;
    let drift;
    let resolves = 0;
    let reads = 0;
    const scope = reviewOptions.preferenceScope();
    const request = await serveDemo(t, {
      ...reviewOptions,
      preferenceScope: () => scope,
      resolvePreference: async () => { resolves++; return target; },
      assistantReader: { get: async () => {
        reads++;
        if (drift) scope[drift] = crypto.randomUUID();
        if (record instanceof Error) throw record;
        return record;
      } },
    }, "private");
    const auth = await openPreferenceSession(request);
    const check = (input = body) => request(path, { ...auth, body: input });
    for (const invalid of [null, [], {}, { id }, { revision: id }, { id, revision: "bad" },
      ...["key", "user_id", "workspace", "principal", "action", "handle", "text", "actor", "expires_at"].map(field => ({ ...body, [field]: id }))]) {
      assert.equal((await check(invalid)).status, 400);
    }
    assert.equal(resolves, 0);
    for (target of [{ state: "absent" }, { state: "retired" }, { ...live, revision: id }, { ...live, id: body.revision }]) {
      assert.equal((await check()).status, 404);
    }
    target = { ...live, extra: "private" };
    assert.equal((await check()).status, 503);
    assert.equal(reads, 0);
    target = live;
    const current = { ...body, userId: actor, text: "private" };
    for (const mismatch of [{ userId: "demo-riley" }, { id: body.revision }, { revision: id }]) {
      record = { ...current, ...mismatch };
      assert.equal((await check()).status, 404);
    }
    for (record of [{ ...current, text: null }, new MemoryApiError("http", { status: 403 }), new Error("private")]) {
      assert.equal((await check()).status, 503);
    }
    record = current;
    for (drift of ["key", "workspace", "principal"]) assert.equal((await check()).status, 503);
  });
}

test("review controls require every host dependency at sign-in and refresh", async t => {
  const enabled = { ...reviewOptions, applyPreference: async () => assert.fail("Session lookup must not write") };
  for (const missing of [undefined, ...Object.keys(enabled)]) {
    const options = { ...enabled };
    if (missing) delete options[missing];
    const request = await serveDemo(t, options, "private");
    const login = await request(sessionUrl, { method: "POST", from: origin, body: { alias: "Riley" } });
    if (missing) assert.equal(Object.hasOwn(login.data.session, "preferenceConfirm"), false);
    else assert.equal(login.data.session.preferenceConfirm, true);
    for (const feature of ["preferenceReview", "preferenceDeletePreview", "preferenceDeleteReview"]) {
      if (missing && missing !== "applyPreference") assert.equal(Object.hasOwn(login.data.session, feature), false);
      else assert.equal(login.data.session[feature], true);
    }
    const token = login.cookie.split(";")[0];
    assert.deepEqual((await request(sessionUrl, { token })).data.session, login.data.session);
  }
});

test("preparing and cancelling one response style is private, session-bound and temporary", async t => {
  let now = Date.parse(date);
  const logs = [];
  const options = { ...reviewOptions, now: () => now, log: event => logs.push(event) };
  const request = await serveDemo(t, options, "private");
  const a = await openPreferenceSession(request);
  const b = await openPreferenceSession(request);
  const other = await openPreferenceSession(request, "Riley");
  const text = "  Synthetic 🚀\nwith whitespace  ";
  const prepare = session => request(preparePreference, { ...session, body: { text } });
  const cancel = (session, handle) => request(cancelPreference, { ...session, body: { handle } });
  for (const path of [preparePreference, cancelPreference, previewDelete, prepareDelete]) {
    assert.equal((await request(path, { ...a, token: undefined })).status, 401);
    assert.equal((await request(path, { ...a, csrf: undefined })).status, 403);
    assert.equal((await request(path, { ...a, from: "https://other.test" })).status, 403);
    assert.equal((await request(path + "?scope=x", a)).status, 400);
    assert.equal((await request(path, { ...a, extra: { Authorization: "Bearer private" } })).status, 400);
  }
  for (const body of [null, [], {}, { text: null }, { text: " " }, { text: "\0" }, { text: "🔥".repeat(8193) },
    ...["user_id", "key", "workspace", "principal", "actor", "action", "expires_at", "expected", "handle"]
      .map(field => ({ text, [field]: "private" }))]) {
    assert.equal((await request(preparePreference, { ...a, body })).status, 400);
  }
  // The proposal fits the host body limit but the complete v1 payload would exceed it.
  assert.equal((await request(preparePreference, { ...a, body: { text: "x" + "\t".repeat(32690) } })).status, 413);
  const first = await prepare(a);
  const { handle } = first.data;
  assert.equal(first.status, 200);
  assert.ok(schemas.AssistantResolveInput.shape.key.safeParse(handle).success && handle !== id);
  assert.ok(isDeepStrictEqual(first.data, {
    current: { state: "absent" }, text, handle, expires_at: new Date(now + 300_000).toISOString(),
  }));
  assertBoundaryLog(logs, first, "POST", preparePreference);
  assert.equal((await cancel(b, handle)).status, 404);
  assert.equal((await cancel(other, handle)).status, 404);
  assert.equal((await cancel(a, "invalid")).status, 400);
  assert.equal((await cancel(a, crypto.randomUUID())).status, 404);
  assert.equal((await request(cancelPreference, { ...a, body: { handle, text } })).status, 400);
  assert.equal((await request(preferenceRoute, a)).data.state, "absent");
  const replacement = (await prepare(a)).data;
  assert.notEqual(replacement.handle, handle);
  assert.equal((await cancel(a, handle)).status, 404);
  assert.deepEqual((await Promise.all([cancel(a, replacement.handle), cancel(a, replacement.handle)]))
    .map(result => result.status).sort(), [204, 404]);
  const expired = await prepare(other);
  now += 300_000;
  assert.equal((await cancel(other, expired.data.handle)).status, 404);
  now += 1_480_000;
  const limited = await prepare(a);
  assert.equal(Date.parse(limited.data.expires_at), now + 20_000);
  const restarted = await serveDemo(t, options, "private");
  assert.equal((await restarted(cancelPreference, { ...a, body: { handle: limited.data.handle } })).status, 401);
  const switched = await request(sessionUrl, { ...a, body: { alias: "Riley" } });
  assert.equal((await cancel(a, limited.data.handle)).status, 401);
  assert.equal((await cancel({ ...a, token: switched.cookie.split(";")[0], csrf: switched.data.session.csrf },
    limited.data.handle)).status, 404);
  const log = JSON.stringify(logs);
  for (const marker of ["private", handle, replacement.handle, id, "Synthetic", actor, a.csrf]) assert.ok(!log.includes(marker));
});

function assertSourceReviewRequired(response) {
  assert.equal(response.status, 409);
  assert.ok(schemas.RequestId.safeParse(response.requestId).success);
  assert.ok(isDeepStrictEqual(response.data, { error: {
    code: "source_review_required",
    message: "Before editing, check the creation source in Memory details and use Inspect evidence for evidence IDs. If you need help, consult the operator.",
    request_id: response.requestId,
  } }), "The host returns only source review guidance and correlation details");
}

test("preference preparation stops on stale, retired, unchanged, sourced or unsafe targets", async t => {
  const revision = crypto.randomUUID();
  const target = { state: "live", id, revision };
  const current = { id, revision, userId: actor, text: "Original", metadata: { private: true } };
  let record = current;
  let resolution = target;
  const request = await serveDemo(t, {
    ...reviewOptions, resolvePreference: async () => resolution, assistantReader: { get: async () => record },
  }, "private");
  const auth = await openPreferenceSession(request);
  const prepare = (text = "Revised") => request(preparePreference, { ...auth, body: { text } });
  const saved = await prepare();
  assert.deepEqual(saved.data.current, { ...target, text: current.text });
  const unchanged = await prepare(current.text);
  assert.equal(unchanged.status, 409);
  assert.equal(unchanged.data.error.code, "unchanged");
  assert.equal((await request(cancelPreference, { ...auth, body: { handle: saved.data.handle } })).status, 404);
  for (const evidence of [{ sourceRef: "private" }, { evidenceRefs: ["private"] }]) {
    record = { ...current, ...evidence };
    assertSourceReviewRequired(await prepare());
  }
  record = { ...current, revision: id };
  assert.equal((await prepare()).status, 404);
  resolution = { state: "retired" };
  assert.equal((await prepare()).status, 404);
  resolution = { state: "absent", extra: "private" };
  assert.equal((await prepare()).status, 503);
});

test("preference preparation checks authority at completion and clears abandoned reviews", async t => {
  let now = 0;
  let lookups = 0;
  let change;
  const scope = reviewOptions.preferenceScope();
  const request = await serveDemo(t, {
    ...reviewOptions, now: () => now, preferenceScope() {
      if (++lookups % 2 === 0) change?.();
      return scope;
    },
  }, "private");
  const auth = await openPreferenceSession(request);
  const prepare = () => request(preparePreference, { ...auth, body: { text: "Draft" } });
  for (const field of ["principal", "workspace", "key"]) {
    change = () => { scope[field] = crypto.randomUUID(); };
    assert.equal((await prepare()).status, 503);
  }
  change = undefined;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const temporary = await prepare();
  assert.equal(temporary.status, 200);
  t.mock.timers.tick(300_000);
  assert.equal((await request(cancelPreference, { ...auth, body: { handle: temporary.data.handle } })).status, 404);
  change = () => { now = 1_800_000; };
  assert.equal((await prepare()).status, 401);
});

test("a late preference preparation cannot supersede a newer request or a session switch", async t => {
  let port;
  const streaming = Promise.withResolvers();
  let pending;
  let started;
  const request = await serveDemo(t, {
    ...reviewOptions, resolvePreference: async () => {
      started?.resolve();
      return pending?.promise ?? { state: "absent" };
    },
  }, "private", incoming => {
    port = incoming.socket.localPort;
    if (incoming.headers["x-streaming"]) streaming.resolve();
  });
  const auth = await openPreferenceSession(request);
  const prepare = () => request(preparePreference, { ...auth, body: { text: "Draft" } });
  const slow = socketRequest("http://127.0.0.1:" + port + preparePreference, {
    method: "POST", signal: AbortSignal.timeout(5_000), headers: {
      Cookie: auth.token, Origin: origin, "X-Memory-CSRF": auth.csrf, "Content-Type": "application/json", "X-Streaming": "1",
    },
  });
  t.after(() => slow.destroy());
  const received = once(slow, "response");
  slow.write('{"text":');
  await demoObservation(streaming.promise, "stream started");
  const latest = await prepare();
  slow.end('"Older"}');
  const [response] = await received;
  response.resume();
  assert.equal(response.statusCode, 404);
  assert.equal((await request(cancelPreference, { ...auth, body: { handle: latest.data.handle } })).status, 204);

  for (const switchUser of [false, true]) {
    started = Promise.withResolvers();
    const late = pending = Promise.withResolvers();
    const older = prepare();
    await demoObservation(started.promise, "resolver started");
    pending = undefined;
    if (switchUser) await request(sessionUrl, { ...auth, body: { alias: "Riley" } });
    else assert.equal((await prepare()).status, 200);
    late.resolve({ state: "absent" });
    assert.equal((await older).status, switchUser ? 401 : 404);
  }
});

const confirmPreference = preferenceRoute + "/confirm";
const reconcilePreference = preferenceRoute + "/reconcile";
const createdPreference = { outcome: "created", id, revision: id, sequence: "1" };

async function confirmationFixture(t, applyPreference, changes = {}) {
  const request = await serveDemo(t, { ...reviewOptions, applyPreference, ...changes }, "private");
  const auth = await openPreferenceSession(request);
  const prepare = () => request(preparePreference, { ...auth, body: { text: "Synthetic proposal" } });
  const send = (route, handle, session = auth) => request(route, { ...session, body: { handle } });
  return { request, auth, prepare, send };
}

async function deletionFixture(t, applyPreferenceDelete, changes = {}) {
  const guard = { id, revision: crypto.randomUUID() };
  const receipt = { ...guard, outcome: "deleted", sequence: "3" };
  const fixture = await confirmationFixture(t, async () => ({
    outcome: "corrected", id, revision: crypto.randomUUID(), sequence: "2",
  }), {
    resolvePreference: async () => ({ ...guard, state: "live" }),
    assistantReader: { get: async ({ userId }) => ({ ...guard, userId, text: "Synthetic style" }) },
    applyPreferenceDelete: input => applyPreferenceDelete(input, receipt),
    ...changes,
  });
  const deletion = () => fixture.request(prepareDelete, { ...fixture.auth, body: guard });
  return { ...fixture, guard, receipt, deletion };
}

test("deletion confirmation binds session, review action and cached receipt", async t => {
  let calls = 0;
  const logs = [];
  const { request, auth, prepare, send, deletion, receipt } = await deletionFixture(t, async (_, result) => {
    calls++;
    return result;
  }, { log: entry => logs.push(entry) });
  const put = (await prepare()).data.handle;
  assert.equal((await send(confirmDelete, put)).status, 404);
  assert.equal((await send(confirmPreference, put)).status, 200);
  assert.equal((await send(reconcileDelete, put)).status, 404);
  const { handle } = (await deletion()).data;
  const sibling = await openPreferenceSession(request);
  const other = await openPreferenceSession(request, "Riley");
  for (const path of [confirmDelete, reconcileDelete]) {
    assert.equal((await request(path, { method: "POST" })).status, 401);
    assert.equal((await send(path, handle, { ...auth, from: "https://other.test" })).status, 403);
    assert.equal((await send(path, handle, { ...auth, csrf: undefined })).status, 403);
    assert.equal((await send(path + "?extra=1", handle)).status, 400);
    assert.equal((await request(path, { ...auth, body: { handle, action: "delete" } })).status, 400);
    assert.equal((await send(path, handle, sibling)).status, 404);
    assert.equal((await send(path, handle, other)).status, 404);
  }
  assert.equal((await send(confirmPreference, handle)).status, 404);
  assert.equal((await send(reconcileDelete, handle)).status, 404);
  assert.equal(calls, 0);
  assert.deepEqual((await send(confirmDelete, handle)).data, receipt);
  assert.equal((await send(confirmDelete, handle)).status, 404);
  assert.equal((await send(reconcilePreference, handle)).status, 404);
  assert.equal((await send(reconcileDelete, handle, sibling)).status, 404);
  assert.deepEqual((await send(reconcileDelete, handle)).data, receipt);
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(logs).includes(handle));
});

test("deletion recovery retries only the original guarded request after a lost reply", async t => {
  let now = Date.parse(date);
  const scope = reviewOptions.preferenceScope();
  const attempts = [];
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const { auth, request, send, prepare, deletion, receipt, guard } = await deletionFixture(t, async (input, result) => {
    attempts.push(structuredClone(input));
    input.expected.revision = id;
    if (attempts.length === 1) {
      started.resolve();
      return reply.promise;
    }
    if (attempts.length === 2) throw new MemoryApiError("http", { status: 403, code: "forbidden" });
    if (attempts.length === 3) return { ...result, revision: id };
    if (attempts.length === 4) return { ...result, outcome: "corrected", revision: id };
    return result;
  }, { now: () => now, preferenceScope: () => scope });
  const expired = (await deletion()).data.handle;
  now += 300_000;
  assert.equal((await send(confirmDelete, expired)).status, 404);
  const cancelled = (await deletion()).data.handle;
  assert.equal((await send(cancelPreference, cancelled)).status, 204);
  assert.equal((await send(confirmDelete, cancelled)).status, 404);
  const changed = (await deletion()).data.handle;
  scope.principal = "replacement";
  assert.equal((await send(confirmDelete, changed)).status, 503);
  const { handle, expires_at } = (await deletion()).data;
  const pending = send(confirmDelete, handle);
  await demoObservation(started.promise, "delete started");
  assert.equal((await send(confirmDelete, handle)).status, 404);
  assert.equal((await send(reconcileDelete, handle)).status, 409);
  assert.equal((await send(reconcilePreference, handle)).status, 404);
  assert.equal((await prepare()).status, 409);
  reply.reject(new MemoryApiError("timeout"));
  assert.equal((await pending).data.error.code, "outcome_unknown");
  assert.equal((await send(reconcilePreference, handle)).status, 404);
  assert.equal((await deletion()).status, 409);
  scope.key = crypto.randomUUID();
  assert.equal((await send(reconcileDelete, handle)).data.error.code, "outcome_unknown");
  assert.equal(attempts.length, 1);
  scope.key = id;
  now += 300_001;
  for (let i = 0; i < 3; i++) assert.equal((await send(reconcileDelete, handle)).data.error.code, "outcome_unknown");
  assert.deepEqual((await send(reconcileDelete, handle)).data, receipt);
  assert.equal(attempts.length, 5);
  const { idempotencyKey } = attempts[0];
  assert.ok(idempotencyKey !== handle && schemas.IdempotencyKey.safeParse(idempotencyKey).success);
  assert.ok(attempts.every(input => isDeepStrictEqual(input, {
    action: "delete", userId: actor, actor: "reviewer-1", namespace: "preferences", key: id,
    expected: guard, expiresAt: expires_at, idempotencyKey,
  })));
  await request(sessionUrl, { ...auth, method: "DELETE" });
  assert.equal((await send(reconcileDelete, handle)).status, 401);
});

test("a hold or early expiry on replay cannot settle an uncertain deletion", async t => {
  for (const code of ["history_hold", "review_expired"]) {
    const attempts = [];
    let now = Date.parse(date);
    const { deletion, prepare, send, receipt } = await deletionFixture(t, async (input, result) => {
      attempts.push(structuredClone(input));
      if (attempts.length === 1) throw new MemoryApiError("timeout");
      if (attempts.length === 2) {
        // An early rejection can arrive after the deadline.
        now += 300_001;
        throw new MemoryApiError("http", { status: 409, code });
      }
      return result;
    }, { now: () => now });
    const { handle } = (await deletion()).data;
    assert.equal((await send(confirmDelete, handle)).data.error.code, "outcome_unknown");
    assert.equal((await send(reconcileDelete, handle)).data.error.code, "outcome_unknown");
    assert.equal((await prepare()).data.error.code, "preference_pending");
    assert.equal((await deletion()).data.error.code, "preference_pending");
    assert.deepEqual((await send(reconcileDelete, handle)).data, receipt);
    assert.equal(attempts.length, 3);
    assert.ok(attempts.every(input => isDeepStrictEqual(input, attempts[0])));
  }
});

test("deletion conflicts reject confirmation and definitive replays end recovery", async t => {
  for (const code of ["history_hold", "revision_conflict", "review_expired"]) {
    const requestId = crypto.randomUUID();
    let timeout = false;
    let now = Date.parse(date);
    const { deletion, send } = await deletionFixture(t, async () => {
      if (timeout) throw new MemoryApiError("timeout");
      throw new MemoryApiError("http", { status: 409, code, requestId });
    }, { now: () => now });
    for (const retry of [false, true]) {
      if (retry && code === "history_hold") continue;
      const { handle } = (await deletion()).data;
      if (retry) {
        timeout = true;
        assert.equal((await send(confirmDelete, handle)).status, 503);
        timeout = false;
        if (code === "review_expired") now += 300_001;
      }
      const conflict = await send(retry ? reconcileDelete : confirmDelete, handle);
      assert.equal(conflict.status, 409);
      assert.equal(conflict.data.error.code, code);
      assert.equal(conflict.requestId, requestId);
      if (code === "history_hold") assert.match(conflict.data.error.message, /history hold prevents deletion/);
      assert.equal((await send(reconcileDelete, handle)).status, 404);
    }
  }
});

test("deletion reviews are private, cancellable and never dispatch through put confirmation", async t => {
  const body = { id, revision: crypto.randomUUID() };
  const live = { state: "live", ...body };
  const text = "Synthetic style";
  const logs = [];
  let now = Date.parse(date);
  let calls = 0;
  const options = {
    ...reviewOptions, now: () => now, log: event => logs.push(event),
    resolvePreference: async () => live,
    assistantReader: { get: async ({ userId }) => ({ ...body, userId, text, sourceRef: "private", evidenceRefs: ["private"] }) },
    applyPreference: async () => calls++,
    client: { delete: async () => calls++ },
  };
  const request = await serveDemo(t, options, "private");
  const auth = await openPreferenceSession(request);
  const prepare = () => request(prepareDelete, { ...auth, body });
  const cancel = (handle, session = auth) => request(cancelPreference, { ...session, body: { handle } });
  const first = await prepare();
  assert.equal(first.status, 200);
  const { handle } = first.data;
  assert.ok(schemas.AssistantResolveInput.shape.key.safeParse(handle).success && handle !== id);
  assert.ok(isDeepStrictEqual(first.data, {
    current: { ...live, text }, action: "delete", handle, expires_at: new Date(now + 300_000).toISOString(),
    warning: "Deleting this response style would remove its text, evidence and retained history and permanently retire its key. This review does not check holds, reserve the revision or authorize deletion.",
  }));
  assertBoundaryLog(logs, first, "POST", prepareDelete);
  for (const alias of ["Mira", "Riley"]) assert.equal((await cancel(handle, await openPreferenceSession(request, alias))).status, 404);
  for (const path of [confirmPreference, reconcilePreference]) {
    assert.equal((await request(path, { ...auth, body: { handle } })).status, 404);
  }
  assert.equal((await request(previewDelete, { ...auth, body })).status, 200);
  assert.equal((await cancel(handle)).status, 204);
  assert.equal((await cancel(handle)).status, 404);
  const second = (await prepare()).data;
  assert.ok(second.handle !== handle);
  now += 300_000;
  assert.equal((await cancel(second.handle)).status, 404);
  now += 1_480_000;
  const last = (await prepare()).data;
  assert.equal(Date.parse(last.expires_at), now + 20_000);
  const restarted = await serveDemo(t, options, "private");
  assert.equal((await restarted(cancelPreference, { ...auth, body: { handle: last.handle } })).status, 401);
  await request(sessionUrl, { ...auth, method: "DELETE" });
  assert.equal((await cancel(last.handle)).status, 401);
  assert.equal(calls, 0);
});

test("put and deletion reviews share one ordered slot across lookup and reconciliation", async t => {
  const body = { id, revision: crypto.randomUUID() };
  const live = { state: "live", ...body };
  const receipt = { outcome: "corrected", id, revision: crypto.randomUUID(), sequence: "2" };
  let pause;
  let calls = 0;
  const { request, auth, prepare, send } = await confirmationFixture(t, async () => {
    if (++calls === 1) throw new MemoryApiError("network");
    return receipt;
  }, {
    resolvePreference: async () => live,
    assistantReader: { get: async () => {
      const wait = pause;
      if (wait) {
        wait.started.resolve();
        await wait.finish.promise;
      }
      return { ...body, userId: actor, text: "Earlier" };
    } },
  });
  const deletion = () => request(prepareDelete, { ...auth, body });
  for (const [older, newer] of [[deletion, prepare], [prepare, deletion]]) {
    const wait = pause = { started: Promise.withResolvers(), finish: Promise.withResolvers() };
    const pending = older();
    await demoObservation(wait.started.promise, "reader started");
    pause = undefined;
    const latest = await newer();
    wait.finish.resolve();
    assert.equal((await pending).status, 404);
    assert.equal((await send(cancelPreference, latest.data.handle)).status, 204);
  }
  const put = (await prepare()).data;
  const remove = (await deletion()).data;
  assert.equal((await send(confirmPreference, put.handle)).status, 404);
  const next = (await prepare()).data;
  assert.equal((await send(cancelPreference, remove.handle)).status, 404);
  assert.equal((await send(confirmPreference, next.handle)).status, 503);
  assert.equal((await deletion()).data.error.code, "preference_pending");
  assert.deepEqual((await send(reconcilePreference, next.handle)).data, receipt);
  const last = (await deletion()).data;
  assert.deepEqual((await send(reconcilePreference, next.handle)).data, receipt);
  assert.equal((await send(cancelPreference, last.handle)).status, 204);
  assert.equal(calls, 2);
});

test("confirmation requires all host dependencies, the original session and an exact review handle", async t => {
  const options = { ...reviewOptions, applyPreference: async () => assert.fail("Disabled approval") };
  for (const missing of Object.keys(options)) {
    const request = await serveDemo(t, { ...options, [missing]: undefined }, "private");
    assert.equal((await request(confirmPreference, { method: "POST" })).status, 404);
  }
  let calls = 0;
  const logs = [];
  const { request, auth, prepare, send } = await confirmationFixture(t, async () => {
    calls++;
    return createdPreference;
  }, { log: value => logs.push(value) });
  const other = await openPreferenceSession(request, "Riley");
  const sibling = await openPreferenceSession(request);
  const { handle } = (await prepare()).data;
  for (const path of [confirmPreference, reconcilePreference]) {
    assert.equal((await request(path, { method: "POST" })).status, 401);
    assert.equal((await send(path, handle, { ...auth, from: "https://other.test" })).status, 403);
    assert.equal((await send(path, handle, { ...auth, csrf: undefined })).status, 403);
    assert.equal((await send(path + "?extra=1", handle)).status, 400);
    assert.equal((await send(path, handle, other)).status, 404);
    assert.equal((await send(path, handle, sibling)).status, 404);
    assert.equal((await send(path, crypto.randomUUID())).status, 404);
    for (const body of [{}, { handle: "bad" }, { handle, text: "Changed" }, { handle, user_id: actor }]) {
      assert.equal((await request(path, { ...auth, body })).status, 400);
    }
  }
  assert.equal((await send(reconcilePreference, handle)).status, 404);
  assert.equal(calls, 0);
  assert.deepEqual((await send(confirmPreference, handle)).data, createdPreference);
  assert.equal((await send(confirmPreference, handle)).status, 404);
  assert.deepEqual((await send(reconcilePreference, handle)).data, createdPreference);
  assert.equal(calls, 1);
  assert.equal((await prepare()).status, 200);
  await request(sessionUrl, { ...auth, body: { alias: "Riley" } });
  assert.equal((await send(reconcilePreference, handle)).status, 401);
  assert.ok(!JSON.stringify(logs).includes(handle));
});

test("confirmation rechecks expiry and scope and consumes a refused review", async t => {
  let now = 0;
  let change = {};
  let calls = 0;
  const { prepare, send } = await confirmationFixture(t, async () => {
    calls++;
    throw new MemoryApiError("http", { status: 409, code: "revision_conflict" });
  }, {
    now: () => now, preferenceScope: () => ({ ...reviewOptions.preferenceScope(), ...change }),
  });
  for (const field of ["workspace", "principal", "key"]) {
    const { handle } = (await prepare()).data;
    change = { [field]: crypto.randomUUID() };
    assert.equal((await send(confirmPreference, handle)).status, 503);
    change = {};
    assert.equal((await send(confirmPreference, handle)).status, 404);
  }
  const expired = (await prepare()).data.handle;
  now = 300_000;
  assert.equal((await send(confirmPreference, expired)).status, 404);
  const cancelled = (await prepare()).data.handle;
  assert.equal((await send(cancelPreference, cancelled)).status, 204);
  assert.equal((await send(confirmPreference, cancelled)).status, 404);
  assert.equal(calls, 0);
  const { handle } = (await prepare()).data;
  const conflict = await send(confirmPreference, handle);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error.code, "revision_conflict");
  assert.equal((await send(reconcilePreference, handle)).status, 404);
  assert.equal((await send(confirmPreference, handle)).status, 404);
  assert.equal(calls, 1);
});

test("a service source conflict gives the same guidance on confirmation and reconciliation", async t => {
  const revision = crypto.randomUUID();
  for (const retry of [false, true]) {
    const requestId = crypto.randomUUID();
    let timeout = retry;
    const { prepare, send } = await confirmationFixture(t, async () => {
      if (timeout) {
        timeout = false;
        throw new MemoryApiError("timeout");
      }
      throw new MemoryApiError("http", { status: 409, code: "source_review_required", requestId });
    }, {
      resolvePreference: async () => ({ state: "live", id, revision }),
      assistantReader: { get: async () => ({ id, revision, userId: actor, text: "Earlier" }) },
    });
    const { handle } = (await prepare()).data;
    if (retry) assert.equal((await send(confirmPreference, handle)).status, 503);
    const conflict = await send(retry ? reconcilePreference : confirmPreference, handle);
    assertSourceReviewRequired(conflict);
    assert.equal(conflict.requestId, requestId);
    assert.equal((await send(reconcilePreference, handle)).status, 404);
  }
});

test("reconciliation preserves one guarded correction through uncertainty, denial and expiry", async t => {
  const attempts = [];
  let now = 0;
  let unavailable = false;
  const revision = crypto.randomUUID();
  const corrected = { outcome: "corrected", id, revision: crypto.randomUUID(), sequence: "2" };
  const failures = [
    new MemoryApiError("timeout"), new MemoryApiError("http", { status: 403, code: "forbidden" }),
    new MemoryApiError("http", { status: 503 }), new MemoryApiError("http", { status: 409, code: "idempotency_conflict" }),
    new Error("private"), { ...corrected, extra: "private" }, createdPreference,
  ];
  const { prepare, send } = await confirmationFixture(t, async input => {
    attempts.push(structuredClone(input));
    input.expected.revision = id;
    const reply = failures.shift();
    if (reply instanceof Error) throw reply;
    return reply ?? corrected;
  }, {
    now: () => now,
    preferenceScope() {
      if (unavailable) throw new Error("private");
      return reviewOptions.preferenceScope();
    },
    resolvePreference: async () => ({ state: "live", id, revision }),
    assistantReader: { get: async () => ({ id, revision, userId: actor, text: "Earlier" }) },
  });
  const { handle, expires_at } = (await prepare()).data;
  const unknown = result => {
    assert.equal(result.status, 503);
    assert.equal(result.data.error.code, "outcome_unknown");
  };
  unknown(await send(confirmPreference, handle));
  assert.equal((await send(confirmPreference, handle)).status, 404);
  assert.equal((await send(cancelPreference, handle)).status, 404);
  assert.equal((await prepare()).status, 409);
  unavailable = true;
  unknown(await send(reconcilePreference, handle));
  assert.equal(attempts.length, 1);
  unavailable = false;
  now = 300_001;
  while (failures.length) unknown(await send(reconcilePreference, handle));
  assert.deepEqual((await send(reconcilePreference, handle)).data, corrected);
  assert.deepEqual((await send(reconcilePreference, handle)).data, corrected);
  assert.equal(attempts.length, 8);
  const { idempotencyKey } = attempts[0];
  assert.ok(idempotencyKey !== handle && schemas.IdempotencyKey.safeParse(idempotencyKey).success);
  assert.ok(attempts.every(value => isDeepStrictEqual(value, {
    userId: actor, actor: "reviewer-1", expiresAt: expires_at, namespace: "preferences", key: id,
    expected: { id, revision }, action: "put", text: "Synthetic proposal", idempotencyKey,
  })));
});

test("an authorized review expiry conflict resolves an unknown attempt without a new write", async t => {
  let first = true;
  const { prepare, send } = await confirmationFixture(t, async () => {
    if (first) {
      first = false;
      throw new MemoryApiError("http", { status: 503 });
    }
    throw new MemoryApiError("http", { status: 409, code: "review_expired" });
  });
  const { handle } = (await prepare()).data;
  assert.equal((await send(confirmPreference, handle)).status, 503);
  assert.equal((await send(reconcilePreference, handle)).data.error.code, "review_expired");
  assert.equal((await send(reconcilePreference, handle)).status, 404);
  assert.equal((await prepare()).status, 200);
});

test("one preference dispatch at a time survives neither session loss nor late completion", async t => {
  for (const retry of [false, true]) {
    const started = Promise.withResolvers();
    const reply = Promise.withResolvers();
    let calls = 0;
    const { request, auth, prepare, send } = await confirmationFixture(t, async () => {
      calls++;
      if (retry && calls === 1) throw new MemoryApiError("network");
      started.resolve();
      return reply.promise;
    });
    const { handle } = (await prepare()).data;
    if (retry) assert.equal((await send(confirmPreference, handle)).status, 503);
    const pending = send(retry ? reconcilePreference : confirmPreference, handle);
    await demoObservation(started.promise, "dispatch started");
    assert.equal((await send(confirmPreference, handle)).status, 404);
    assert.equal((await send(reconcilePreference, handle)).status, 409);
    assert.equal((await prepare()).status, 409);
    assert.equal((await request(prepareDelete, { ...auth, body: { id, revision: id } })).status, 409);
    await request(sessionUrl, { ...auth, body: { alias: "Riley" } });
    if (retry) reply.reject(new Error("private"));
    else reply.resolve(createdPreference);
    assert.equal((await pending).status, 401);
    assert.equal(calls, retry ? 2 : 1);
  }
});

test("an unresolved dispatch expires with the session even without further traffic", async t => {
  const { prepare, send } = await confirmationFixture(t, async () => {
    throw new MemoryApiError("timeout");
  }, { now: () => 0 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { handle } = (await prepare()).data;
  assert.equal((await send(confirmPreference, handle)).status, 503);
  t.mock.timers.tick(1_800_000);
  assert.equal((await send(reconcilePreference, handle)).status, 401);
});

test("a session expiring during the final scope check cannot confirm", async t => {
  let now = 0;
  let expire = false;
  const { prepare, send } = await confirmationFixture(t, async () => assert.fail("Expired session"), {
    now: () => now,
    preferenceScope() {
      if (expire) now = 1_800_000;
      return reviewOptions.preferenceScope();
    },
  });
  const { handle } = (await prepare()).data;
  expire = true;
  assert.equal((await send(confirmPreference, handle)).status, 401);
});

test("incomplete service errors leave confirmation unresolved", async t => {
  let retry = false;
  const { prepare, send } = await confirmationFixture(t, async () => {
    throw new MemoryApiError("http", retry ? { status: 409 } : {});
  });
  const { handle } = (await prepare()).data;
  assert.equal((await send(confirmPreference, handle)).data.error.code, "outcome_unknown");
  retry = true;
  assert.equal((await send(reconcilePreference, handle)).data.error.code, "outcome_unknown");
  assert.equal((await prepare()).status, 409);
});
