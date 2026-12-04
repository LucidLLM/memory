import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

const hosted = "/api/memory/v1/memories";
const sessionPath = "/api/demo/session";
const original = "A café notebook with <strong>sample text</strong>.";
const updated = "I prefer written outlines for morning meetings.";
const exampleText = "Keeps a synthetic notebook for planning.";
const outageCursor = "synthetic-private-proxy-cursor";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const report = (message) => console.log(`Phase 1C verified: ${message}.`);

async function localPort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((done) => socket.close(done));
  return port;
}

function processWithLogs(file, parameters, options, logs) {
  const child = spawn(process.execPath, [file, ...parameters], { ...options, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (data) => logs.push(data.toString()));
  child.stderr.on("data", (data) => logs.push(data.toString()));
  return child;
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill("SIGTERM");
  const deadline = setTimeout(() => child.kill("SIGKILL"), 5_000);
  try {
    await closed;
  } finally {
    clearTimeout(deadline);
  }
}

async function ready(address, child, label) {
  const expires = Date.now() + 15_000;
  while (Date.now() < expires && child.exitCode === null && child.signalCode === null) {
    try {
      const response = await fetch(address, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return;
    } catch {}
    await sleep(120);
  }
  throw new Error(`${label} did not become ready at its local endpoint.`);
}

function latch() {
  let finish;
  const result = new Promise((resolve) => { finish = resolve; });
  return { finish, result };
}

async function bounded(promise, label) {
  const timeout = new AbortController();
  try {
    return await Promise.race([promise, sleep(9_000, undefined, { signal: timeout.signal }).then(() => {
      throw new Error(`Timed out waiting for ${label}.`);
    })]);
  } finally {
    timeout.abort();
  }
}

async function signIn(page, alias) {
  const button = page.getByRole("button", { name: `Sign in as ${alias}`, exact: true });
  await button.waitFor();
  await button.focus();
  await page.keyboard.press("Enter");
  await page.getByText(`Signed in as ${alias}`, { exact: false }).waitFor();
}

async function search(page, text) {
  await page.getByLabel("Search text", { exact: true }).fill(text);
  await page.getByRole("button", { name: "Search", exact: true }).click();
}

function matching(page, text) {
  return page.getByRole("region", { name: "Recall memories" }).getByRole("button", { name: text, exact: true });
}

async function inspect(page, text) {
  await matching(page, text).click();
  const detail = page.getByRole("region", { name: "Memory details" });
  const textBlock = detail.getByRole("paragraph").filter({ hasText: text });
  await textBlock.waitFor();
  assert.equal(await textBlock.innerText(), text);
  const identifier = await detail.locator("code").first().innerText();
  assert.match(identifier, uuid);
  return identifier;
}

async function browserRequest(page, options) {
  return page.evaluate(async ({ path, method, body, appendCsrf }) => {
    const headers = new Headers();
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (appendCsrf) {
      const sessionResponse = await fetch("/api/demo/session", { mode: "same-origin" });
      const { session } = await sessionResponse.json();
      headers.set("X-Memory-CSRF", session.csrf);
    }
    const reply = await fetch(path, { method, headers, mode: "same-origin", credentials: "same-origin",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: reply.status, id: reply.headers.get("X-Request-Id"), data: await reply.json() };
  }, options);
}

function assertFailure(reply, status, code) {
  assert.equal(reply.status, status);
  assert.equal(reply.data?.error?.code, code);
  assert.match(reply.id, uuid);
  assert.equal(reply.data.error.request_id, reply.id);
}

async function scanBundle(directory, markers) {
  const names = await readdir(directory, { recursive: true, withFileTypes: true });
  assert.ok(names.some((entry) => entry.name.endsWith(".js")));
  for (const file of names.filter((entry) => entry.isFile() && /\.(?:html|js|css)$/.test(entry.name))) {
    const content = await readFile(resolve(file.parentPath, file.name), "utf8");
    for (const value of markers) assert.ok(!content.includes(value), "browser asset contained private config");
  }
}

export async function exerciseBrowser({ origin: service, key, secrets, stopMemory, startMemory }) {
  const processes = [];
  const logs = [];
  const requests = [];
  const violations = [];
  const privateValues = [key, ...secrets];
  const bundleMarkers = [...privateValues, "MEMORY_DATABASE_URL", "DEMO_MEMORY_API_KEY", "Bearer "];
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  const version = browser.version();
  assert.match(version, /^\d+\.\d+\.\d+\.\d+$/);
  report(`standalone Chromium ${version} launched in a disposable profile`);
  async function startHost(port, browserOrigin) {
    const child = processWithLogs(resolve("demo/server/dist/cli.js"), [], {
      env: { PATH: process.env.PATH, LANG: "C.UTF-8", DEMO_MEMORY_BASE_URL: service, DEMO_MEMORY_API_KEY: key,
        DEMO_PORT: String(port), DEMO_FRONTEND_ORIGIN: browserOrigin },
    }, logs);
    processes.push(child);
    await ready(`http://127.0.0.1:${port}/api/demo/health`, child, "Express demo host");
    return child;
  }
  async function startWeb(workspace, bffPort, webPort) {
    const child = processWithLogs(resolve("node_modules/vite/bin/vite.js"),
      ["preview", "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"], {
        cwd: resolve(workspace),
        env: { PATH: process.env.PATH, LANG: "C.UTF-8", DEMO_BFF_URL: `http://127.0.0.1:${bffPort}` },
      }, logs);
    processes.push(child);
    const browserOrigin = `http://127.0.0.1:${webPort}`;
    await ready(browserOrigin, child, "Vite production asset preview");
    return browserOrigin;
  }
  async function openPage(browserOrigin, beforeNavigate) {
    const context = await browser.newContext();
    context.setDefaultTimeout(9_000);
    context.on("request", (request) => {
      requests.push((async () => {
        const url = new URL(request.url());
        const headers = await request.allHeaders();
        if (url.origin !== browserOrigin || "authorization" in headers ||
            privateValues.some((value) => [request.url(), JSON.stringify(headers), request.postData() ?? ""].some((part) => part.includes(value)))) {
          violations.push("Browser request escaped the public boundary.");
        }
      })().catch(() => violations.push("Browser request inspection failed.")));
    });
    const page = await context.newPage();
    if (beforeNavigate) await beforeNavigate(page);
    await page.goto(browserOrigin, { waitUntil: "domcontentloaded" });
    return { context, page };
  }
  async function probeProxyOutage(origin, privateId) {
    const query = new URLSearchParams({ user_id: "demo-mira", cursor: outageCursor });
    const failed = await fetch(`${origin}${hosted}/${privateId}?${query}`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(failed.status, 500);
    assert.equal(await failed.text(), "");
  }
  async function cleanPage(page, context) {
    const displayed = await page.content();
    const storage = await page.evaluate(() => JSON.stringify({
      local: Object.entries(localStorage), session: Object.entries(sessionStorage), visibleCookie: document.cookie,
    }));
    for (const value of privateValues) {
      assert.ok(!displayed.includes(value));
      assert.ok(!storage.includes(value));
    }
    assert.ok(!storage.includes("memory_demo_session"));
    const sessionCookie = (await context.cookies()).find((item) => item.name === "memory_demo_session");
    assert.ok(sessionCookie?.httpOnly);
    assert.equal(sessionCookie.sameSite, "Strict");
    assert.equal(sessionCookie.path, "/api");
    assert.ok(!displayed.includes(sessionCookie.value));
    assert.ok(!storage.includes(sessionCookie.value));
  }
  const releases = [];
  try {
    const bffPort = await localPort();
    const webPort = await localPort();
    const origin = `http://127.0.0.1:${webPort}`;
    let host = await startHost(bffPort, origin);
    await startWeb("demo/frontend", bffPort, webPort);
    await scanBundle("demo/frontend/web-dist", bundleMarkers);
    const first = await openPage(origin);
    const page = first.page;
    await page.getByRole("heading", { name: "Memory dashboard" }).waitFor();
    assertFailure(await browserRequest(page, { path: hosted, method: "GET" }), 401, "session_required");
    await signIn(page, "Mira");

    const refreshCaptured = latch();
    const releaseRefresh = latch();
    const refreshDelivered = latch();
    releases.push(releaseRefresh.finish);
    let failSwitch = true;
    let holdRefresh = true;
    const sessionMask = "**/api/demo/session";
    const inspectSession = async (route) => {
      const method = route.request().method();
      if (method === "POST" && failSwitch) {
        failSwitch = false;
        return route.abort("failed");
      }
      if (method !== "GET" || !holdRefresh) return route.continue();
      holdRefresh = false;
      try {
        const response = await route.fetch();
        refreshCaptured.finish((await response.json()).session?.alias);
        await releaseRefresh.result;
        await route.fulfill({ response }).catch(() => {});
      } catch {
        refreshCaptured.finish(undefined);
      } finally {
        refreshDelivered.finish();
      }
    };
    await page.route(sessionMask, inspectSession);
    await page.getByRole("button", { name: "Switch to Riley" }).click();
    await page.getByText("The session could not change. Refresh it before trying again.").waitFor();
    await page.getByRole("button", { name: "Refresh session" }).click();
    assert.equal(await bounded(refreshCaptured.result, "old session refresh"), "Mira");
    await page.getByRole("button", { name: "Switch to Riley" }).click();
    await page.getByText("Signed in as Riley", { exact: false }).waitFor();
    releaseRefresh.finish();
    await bounded(refreshDelivered.result, "late session refresh delivery");
    await page.unroute(sessionMask, inspectSession);
    assert.equal(await page.getByText("Signed in as Riley", { exact: false }).count(), 1);
    assert.equal((await browserRequest(page, { path: sessionPath, method: "GET" })).data.session.alias, "Riley");
    await page.getByRole("button", { name: "Switch to Mira" }).click();
    await page.getByText("Signed in as Mira", { exact: false }).waitFor();

    await page.getByLabel("Memory text", { exact: true }).fill(original);
    await page.getByText("Optional metadata", { exact: true }).click();
    await page.getByLabel("Metadata JSON").fill('{"MixedCase":{"Valid":true}}');
    const savedBeforeRelease = latch();
    const releaseSave = latch();
    const saveDelivered = latch();
    releases.push(releaseSave.finish);
    const addMask = "**/api/memory/v1/memories";
    const holdSave = async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      try {
        const response = await route.fetch();
        savedBeforeRelease.finish(response.status());
        await releaseSave.result;
        await route.fulfill({ response });
      } catch {
        savedBeforeRelease.finish(undefined);
      } finally {
        saveDelivered.finish();
      }
    };
    await page.route(addMask, holdSave);
    await page.getByRole("button", { name: "Save memory", exact: true }).focus();
    await page.keyboard.press("Enter");
    assert.equal(await bounded(savedBeforeRelease.result, "genuine committed save before browser response"), 201);
    assert.equal(await page.getByLabel("Memory text", { exact: true }).evaluate((input) => input.readOnly), true);
    assert.equal(await page.getByLabel("Metadata JSON").evaluate((input) => input.readOnly), true);
    assert.equal(await page.getByRole("button", { name: "Switch to Riley" }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Sign out" }).isDisabled(), true);
    releaseSave.finish();
    await bounded(saveDelivered.result, "delayed saved receipt");
    await page.unroute(addMask, holdSave);
    await page.getByText("Memory saved.", { exact: true }).waitFor();
    await search(page, "notebook");
    const id = await inspect(page, original);
    const detail = page.getByRole("region", { name: "Memory details" });
    assert.equal(await detail.locator("strong").count(), 0);
    assert.ok((await detail.getByLabel("Stored metadata").innerText()).includes("MixedCase"));
    await page.getByLabel("Include in context", { exact: true }).check();
    const preview = page.getByRole("region", { name: "Agent context preview" });
    await preview.getByText(id, { exact: true }).waitFor();
    assert.equal(await preview.locator("li").count(), 1);
    assert.ok((await preview.innerText()).includes(original));

    const captured = latch();
    const release = latch();
    const delivered = latch();
    releases.push(release.finish);
    let held = false;
    const mask = "**/api/memory/v1/memories/search";
    const holdRoute = async (route) => {
      if (held) return route.continue();
      held = true;
      try {
        const actual = await route.fetch();
        const data = await actual.json();
        captured.finish(actual.ok() && data.items.some((item) => item.id === id));
        await release.result;
        await route.fulfill({ response: actual }).catch(() => {});
      } catch {
        captured.finish(false);
      } finally {
        delivered.finish();
      }
    };
    await page.route(mask, holdRoute);
    await search(page, "notebook");
    assert.equal(await bounded(captured.result, "genuine Mira search response"), true);
    await page.getByRole("button", { name: "Switch to Riley" }).click();
    await page.getByText("Signed in as Riley", { exact: false }).waitFor();
    release.finish();
    await bounded(delivered.result, "delivery of the previous session response");
    await page.unroute(mask, holdRoute);
    await search(page, "notebook");
    await page.getByText("No matching memories.", { exact: true }).waitFor();
    assert.equal(await page.getByText(original, { exact: true }).count(), 0);
    assert.equal(await page.getByText(id, { exact: true }).count(), 0);
    for (const method of ["GET", "PATCH", "DELETE"]) {
      const denied = await browserRequest(page, { path: `${hosted}/${id}?user_id=demo-riley`, method,
        appendCsrf: method !== "GET", ...(method === "PATCH" ? { body: { text: "synthetic denied edit" } } : {}) });
      assertFailure(denied, 404, "not_found");
    }
    assertFailure(await browserRequest(page, { path: hosted + "?user_id=demo-mira", method: "GET" }), 403, "scope_mismatch");
    assertFailure(await browserRequest(page, { path: hosted + "/search", method: "POST", body: { query: "notebook" } }), 403, "csrf_rejected");
    assertFailure(await browserRequest(page, {
      path: hosted + "/search", method: "POST", appendCsrf: true, body: { query: {} },
    }), 400, "validation_error");
    const wrongOrigin = await fetch(`http://127.0.0.1:${bffPort}${sessionPath}`, {
      method: "POST", headers: { Origin: "http://unapproved.test", "Content-Type": "application/json" }, body: '{"alias":"Mira"}',
    });
    assert.equal(wrongOrigin.status, 403);
    assert.equal((await wrongOrigin.json()).error.code, "origin_rejected");
    await cleanPage(page, first.context);
    report("keyboard create/inspect, text rendering, context preview, session isolation and genuine stale-response handling");

    const fresh = await openPage(origin);
    const renewed = fresh.page;
    await signIn(renewed, "Mira");
    await search(renewed, "notebook");
    assert.equal(await inspect(renewed, original), id);

    await stopMemory();
    await renewed.getByRole("button", { name: "Refresh memories" }).click();
    await renewed.getByText("Memory is unavailable. Retry this read when the service is ready.").first().waitFor();
    await renewed.getByLabel("Edit memory text").fill("Synthetic edit while unavailable");
    await renewed.getByRole("button", { name: "Save changes" }).click();
    await renewed.getByText("The write could not be confirmed. Recall the record before retrying.").waitFor();
    await renewed.getByRole("region", { name: "Memory details" }).getByRole("paragraph").filter({ hasText: original }).waitFor();
    await startMemory();
    await renewed.getByRole("button", { name: "Retry reading memories" }).click();
    await renewed.getByRole("region", { name: "Stored memories" }).getByRole("button", { name: original, exact: true }).waitFor();
    await renewed.getByLabel("Edit memory text").fill(updated);
    await renewed.getByRole("button", { name: "Save changes" }).click();
    await renewed.getByText("Memory updated.", { exact: true }).waitFor();
    await search(renewed, "notebook");
    await renewed.getByText("No matching memories.", { exact: true }).waitFor();
    await search(renewed, "outlines");
    assert.equal(await inspect(renewed, updated), id);

    const previousHost = host.pid;
    await stop(host);
    await probeProxyOutage(origin, id);
    host = await startHost(bffPort, origin);
    assert.notEqual(host.pid, previousHost);
    await renewed.getByRole("button", { name: "Refresh memories" }).click();
    await renewed.getByText("Your demo session ended. Select an identity to continue.").waitFor();
    await signIn(renewed, "Mira");
    await search(renewed, "outlines");
    assert.equal(await inspect(renewed, updated), id);
    await renewed.getByRole("button", { name: "Delete memory", exact: true }).focus();
    await renewed.keyboard.press("Enter");
    await renewed.getByRole("button", { name: "Confirm deletion", exact: true }).focus();
    await renewed.keyboard.press("Enter");
    await renewed.getByText("Memory deleted.", { exact: true }).waitFor();
    await renewed.getByText("No matching memories.", { exact: true }).waitFor();
    assertFailure(await browserRequest(renewed, { path: `${hosted}/${id}?user_id=demo-mira`, method: "GET" }), 404, "not_found");
    await cleanPage(renewed, fresh.context);
    report("fresh-session recall, read/write outage recovery, service and host restart persistence, edit and confirmed delete");

    const examplePort = await localPort();
    const exampleHost = await localPort();
    const exampleOrigin = `http://127.0.0.1:${examplePort}`;
    const runningExampleHost = await startHost(exampleHost, exampleOrigin);
    await startWeb("examples/react", exampleHost, examplePort);
    await scanBundle("examples/react/web-dist", bundleMarkers);
    const initialSession = latch();
    const releaseInitial = latch();
    const initialDelivered = latch();
    releases.push(releaseInitial.finish);
    let holdInitial = true;
    const delayedInitial = async (route) => {
      if (route.request().method() !== "GET" || !holdInitial) return route.continue();
      holdInitial = false;
      try {
        const response = await route.fetch();
        initialSession.finish(response.status());
        await releaseInitial.result;
        await route.fulfill({ response });
      } catch {
        initialSession.finish(undefined);
      } finally {
        initialDelivered.finish();
      }
    };
    const example = await openPage(exampleOrigin, (page) => page.route(sessionMask, delayedInitial));
    await example.page.getByRole("heading", { name: "Memory React example" }).waitFor();
    assert.equal(await bounded(initialSession.result, "example initial session lookup"), 200);
    assert.equal(await example.page.getByRole("button", { name: "Select Mira" }).isDisabled(), true);
    assert.equal(await example.page.getByRole("button", { name: "Select Riley" }).isDisabled(), true);
    releaseInitial.finish();
    await bounded(initialDelivered.result, "example session delivery");
    await example.page.unroute(sessionMask, delayedInitial);
    await example.page.getByRole("button", { name: "Select Mira" }).click();
    await example.page.getByRole("button", { name: "Save sample notebook" }).click();
    const saved = example.page.getByRole("status").filter({ hasText: "Saved record" }).locator("code");
    await saved.waitFor();
    const exampleId = await saved.innerText();
    assert.match(exampleId, uuid);
    await search(example.page, "notebook");
    const item = example.page.getByRole("listitem").filter({ hasText: exampleText });
    await item.waitFor();
    assert.ok((await item.innerText()).includes(exampleId));
    await example.page.getByRole("button", { name: "Select Riley" }).click();
    await example.page.getByText("Signed in as Riley").waitFor();
    await search(example.page, "notebook");
    await example.page.getByText("No matching memories.", { exact: true }).waitFor();
    await cleanPage(example.page, example.context);
    await stop(runningExampleHost);
    await probeProxyOutage(exampleOrigin, exampleId);
    report("independent React example saved and recalled through the real host with session isolation");

    await Promise.all(requests);
    assert.deepEqual(violations, []);
    const retained = logs.join("");
    assert.equal(retained.split("The local demo host is unavailable.").length - 1, 2);
    for (const value of [...privateValues, original, updated, exampleText, outageCursor, "demo-mira", id, exampleId]) {
      assert.ok(!retained.includes(value), "server or frontend diagnostics exposed private fixture data");
    }
    report("browser bundle, network, visible storage and host logs held their credential and data boundaries");
  } finally {
    for (const release of releases) release();
    try {
      await browser.close();
    } finally {
      for (const child of processes.reverse()) await stop(child);
    }
  }
}
