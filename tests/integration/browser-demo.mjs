import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { schemas } from "@lucidnodes/memory-contracts";
import { chromium } from "playwright-core";

const hosted = "/api/memory/v1/memories";
const sessionPath = "/api/demo/session";
const sourceRef = "Notebook.Ref-01~A";
const browserMetadataKey = "Browser.Tag-11";
const browserMetadataMismatch = "Synthetic-browser-filter-11";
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

async function processWithLogs(file, parameters, options, logs) {
  const child = spawn(process.execPath, [file, ...parameters], { ...options, stdio: ["ignore", "pipe", "pipe"] });
  await once(child, "spawn");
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

async function assertKeyboardFocus(control, name) {
  assert.equal(await control.evaluate((element) => {
    const style = getComputedStyle(element);
    return document.activeElement === element && element.matches(":focus-visible") &&
      style.outlineStyle !== "none" && parseFloat(style.outlineWidth) >= 2;
  }), true, name + " has visible keyboard focus");
}

async function search(page, text, source) {
  await page.getByLabel("Search text", { exact: true }).fill(text);
  if (source !== undefined) await page.getByLabel("Search source reference (optional)", { exact: true }).fill(source);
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

async function exerciseCommittedCreateRetry(page, origin, assertBrowserCreate) {
  const textField = page.getByLabel("Memory text", { exact: true });
  const sourceField = page.getByLabel("Source reference (optional)", { exact: true });
  const metadataField = page.getByLabel("Metadata JSON");
  const save = page.getByRole("button", { name: "Save memory", exact: true });
  const metadata = JSON.stringify({ MixedCase: { Valid: true }, [browserMetadataKey]: "" });
  const session = (await browserRequest(page, { path: sessionPath, method: "GET" })).data.session;
  await textField.fill(original);
  await sourceField.fill(sourceRef);
  await page.getByText("Optional metadata", { exact: true }).click();
  await metadataField.fill(metadata);

  const addMask = "**/api/memory/v1/memories";
  const committed = latch();
  const release = latch();
  const delivered = latch();
  let attempts = 0;
  function isCreate(request) {
    return request.method() === "POST" && request.url() === origin + hosted;
  }
  function countCreate(request) {
    if (isCreate(request)) attempts += 1;
  }
  function assertCreateReceipt(receipt) {
    assert.ok(schemas.Receipt.safeParse(receipt).success &&
      Object.keys(receipt).sort().join(",") === "created_at,id", "the create receipt contains only a valid ID and timestamp");
  }
  async function assertUnconfirmedDraft() {
    await page.getByRole("alert").filter({ hasText: "The write could not be confirmed. Recall the record before retrying." }).waitFor();
    assert.equal(await page.getByText("Memory saved.", { exact: true }).count(), 0);
    assert.ok(await textField.inputValue() === original && await metadataField.inputValue() === metadata &&
      await sourceField.inputValue() === sourceRef, "the uncertain write preserves the full draft");
    const current = (await browserRequest(page, { path: sessionPath, method: "GET" })).data.session;
    assert.ok(current?.alias === "Mira" && current.generation === session.generation, "the same browser identity stays active");
  }
  async function retryCreate(createKey, receipt) {
    const [reply] = await Promise.all([page.waitForResponse((candidate) => isCreate(candidate.request())), save.click()]);
    assert.equal(reply.status(), 201);
    const retry = await reply.json();
    assert.ok(await reply.request().headerValue("idempotency-key") === createKey, "the identical retry reuses its create key");
    assertCreateReceipt(retry);
    assert.ok(retry.id === receipt.id && retry.created_at === receipt.created_at, "the identical retry returns the original receipt");
  }
  async function holdSave(route) {
    if (!isCreate(route.request())) return route.continue();
    try {
      const createKey = await route.request().headerValue("idempotency-key");
      const response = await route.fetch({ maxRedirects: 0 });
      committed.finish({ createKey, status: response.status(), receipt: await response.json() });
    } catch {
      committed.finish(undefined);
    }
    await release.result;
    delivered.finish(await route.abort("failed").then(() => true, () => false));
  }
  page.on("request", countCreate);
  await page.route(addMask, holdSave);
  try {
    await save.focus();
    await page.keyboard.press("Enter");
    const first = await bounded(committed.result, "genuine committed create before browser response");
    assert.equal(first?.status, 201, "genuine committed create returns 201");
    const { createKey, receipt } = first;
    assert.ok(uuid.test(createKey), "the initial create carries an idempotency key");
    assertCreateReceipt(receipt);
    for (const field of [textField, metadataField, sourceField]) {
      assert.equal(await field.evaluate((input) => input.readOnly), true);
    }
    assert.equal(await page.getByRole("button", { name: "Switch to Riley" }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Sign out" }).isDisabled(), true);

    const lost = page.waitForEvent("requestfailed", { predicate: isCreate });
    release.finish();
    const [failedRequest, aborted] = await Promise.all([lost, bounded(delivered.result, "loss of the committed create response")]);
    assert.ok(aborted && failedRequest.failure()?.errorText === "net::ERR_FAILED", "Chromium saw the deliberate loss of the committed response");
    await page.unroute(addMask, holdSave);
    await assertUnconfirmedDraft();

    await search(page, "notebook");
    await matching(page, original).first().waitFor();
    assert.equal(await matching(page, original).count(), 1, "the committed row is visible before retry");
    assert.ok(await inspect(page, original) === receipt.id, "recall shows the committed create");
    await assertBrowserCreate({ sourceRef, createKey, receipt });
    assert.equal(attempts, 1, "no create is sent before the explicit retry");

    const matchesDetail = (url) => url.origin === origin && url.pathname === hosted + "/" + receipt.id &&
      url.searchParams.get("user_id") === session.userId;
    const confirmation = latch();
    const releaseConfirmation = latch();
    const confirmationId = "a262912f-6db3-4594-a53b-7dd740f6baf6";
    let confirmationDelivery;
    async function failConfirmation(route) {
      if (route.request().method() !== "GET") return route.continue();
      confirmationDelivery = releaseConfirmation.result.then(() => route.fulfill({
        status: 503, headers: { "X-Request-Id": confirmationId },
        json: { error: { code: "unavailable", message: "Synthetic confirmation unavailable", request_id: confirmationId } },
      })).then(() => true, () => false);
      confirmation.finish();
      await confirmationDelivery;
    }
    await page.route(matchesDetail, failConfirmation);
    try {
      await retryCreate(createKey, receipt);
      await bounded(confirmation.result, "scoped confirmation read after receiving the replay receipt");
      assert.equal(await save.isDisabled(), true, "Save stays blocked while confirmation is pending");
      assert.equal(await page.getByRole("button", { name: "Switch to Riley" }).isDisabled(), true);
      for (const field of [textField, metadataField, sourceField]) {
        assert.equal(await field.evaluate((input) => input.readOnly), true);
      }
      releaseConfirmation.finish();
      assert.ok(await bounded(confirmationDelivery, "delivery of the failed confirmation read"));
      await page.getByRole("alert").getByText("Request " + confirmationId, { exact: true }).waitFor();
      await assertUnconfirmedDraft();
      await assertBrowserCreate({ sourceRef, createKey, receipt });
      assert.equal(attempts, 2, "failed confirmation never triggers an automatic create retry");
    } finally {
      releaseConfirmation.finish();
      await page.unroute(matchesDetail, failConfirmation);
      if (confirmationDelivery) await bounded(confirmationDelivery, "confirmation cleanup").catch(() => {});
    }
    const [confirmed] = await Promise.all([
      page.waitForResponse((response) => response.request().method() === "GET" && matchesDetail(new URL(response.url()))),
      retryCreate(createKey, receipt),
    ]);
    assert.equal(confirmed.status(), 200, "the explicit retry confirms the original record through the live BFF");
    await page.getByText("Memory saved.", { exact: true }).waitFor();
    await assertBrowserCreate({ sourceRef, createKey, receipt });
    const values = await Promise.all([textField.inputValue(), metadataField.inputValue(), sourceField.inputValue()]);
    assert.ok(values.every((value) => value === ""), "a confirmed save clears all draft fields");
    assert.equal(attempts, 3, "each explicit retry sends exactly one create");
    await search(page, "notebook");
    await matching(page, original).first().waitFor();
    assert.equal(await matching(page, original).count(), 1, "the identical retry leaves one visible row");
    const id = await inspect(page, original);
    assert.ok(id === receipt.id, "the single visible row keeps the original ID");
    return { id, createKey };
  } finally {
    release.finish();
    page.off("request", countCreate);
    await page.unroute(addMask, holdSave);
  }
}

async function browserRequest(page, options) {
  return page.evaluate(async ({ path, method, body, appendCsrf, replay }) => {
    const headers = new Headers();
    if (replay) headers.set("Idempotency-Key", replay);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (appendCsrf) {
      const sessionResponse = await fetch("/api/demo/session", { mode: "same-origin" });
      const { session } = await sessionResponse.json();
      headers.set("X-Memory-CSRF", session.csrf);
    }
    const reply = await fetch(path, { method, headers, mode: "same-origin", credentials: "same-origin",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: reply.status, id: reply.headers.get("X-Request-Id"), data: reply.status === 204 ? null : await reply.json() };
  }, options);
}

function assertFailure(reply, status, code) {
  assert.equal(reply.status, status);
  assert.equal(reply.data?.error?.code, code);
  assert.match(reply.id, uuid);
  assert.equal(reply.data.error.request_id, reply.id);
}

async function exerciseSameScopeListRefresh(page, origin, id) {
  await signIn(page, "Mira");
  const stored = page.getByRole("region", { name: "Stored memories" });
  const refresh = stored.getByRole("button", { name: "Refresh memories", exact: true });
  const visible = stored.getByRole("button", { name: original, exact: true });
  const loading = stored.getByText("Loading stored memories…", { exact: true });
  const draft = page.getByLabel("Memory text", { exact: true });
  const unsaved = "Synthetic draft during Chromium refresh";
  const recordPath = `${hosted}/${id}?user_id=demo-mira`;
  const listUrl = origin + hosted + "?user_id=demo-mira";
  await visible.waitFor();
  await draft.fill(unsaved);
  const before = await bounded(browserRequest(page, { path: recordPath, method: "GET" }), "the persisted row before refreshing");
  assert.ok(before.status === 200 && before.data.id === id && before.data.text === original,
    "The separate record read confirms the original persisted row.");

  const savedResponse = latch();
  const release = latch();
  const settled = latch();
  const calls = [];
  let holding = false;
  const observe = (req) => {
    const path = new URL(req.url()).pathname;
    if (path === sessionPath || path.startsWith(hosted)) calls.push([req.method(), req.url()]);
  };
  async function holdOlderList(route) {
    holding = true;
    try {
      const response = await route.fetch({ maxRedirects: 0, timeout: 5_000 });
      try {
        const body = await response.json();
        savedResponse.finish(response.status() === 200 && body.items?.some((item) => item.id === id && item.text === original)
          ? route.request() : undefined);
        await release.result;
        await route.fulfill({ response }).catch(() => {});
      } finally {
        await response.dispose();
      }
    } catch {
      savedResponse.finish(undefined);
      await route.abort().catch(() => {});
    } finally {
      settled.finish();
    }
  }

  await page.route(listUrl, holdOlderList, { times: 1 });
  page.on("request", observe);
  try {
    await refresh.click();
    const older = await bounded(savedResponse.result, "the held older scoped Chromium list");
    assert.ok(older, "The first refresh reached the live PostgreSQL-backed list");
    await loading.waitFor();
    const cancelled = page.waitForEvent("requestfailed", {
      predicate: (request) => request === older, timeout: 5_000,
    }).catch(() => undefined);
    const [newer] = await Promise.all([
      page.waitForResponse((response) => response.url() === listUrl && response.request() !== older),
      refresh.click(),
    ]);
    assert.equal(newer.status(), 200);
    await loading.waitFor({ state: "hidden" });
    release.finish();
    await bounded(settled.result, "release of the held older Chromium list");
    assert.equal((await cancelled)?.failure()?.errorText, "net::ERR_ABORTED", "Chromium cancels its superseded request");
    assert.equal(await visible.count(), 1);
    assert.equal(await draft.inputValue(), unsaved);
    assert.equal(await page.getByText("Signed in as Mira", { exact: false }).count(), 1);
    assert.ok(isDeepStrictEqual(calls, [["GET", listUrl], ["GET", listUrl]]), "The refreshes produce only two scoped reads");
  } finally {
    release.finish();
    page.off("request", observe);
    await page.unroute(listUrl, holdOlderList);
    if (holding) await bounded(settled.result, "owned held-list cleanup");
  }

  const after = await bounded(browserRequest(page, { path: recordPath, method: "GET" }), "the persisted row after refreshing");
  assert.ok(after.status === 200 && isDeepStrictEqual(after.data, before.data),
    "Same-scope refresh leaves the exact persisted record unchanged.");
  console.log("Same-scope refresh verified: Chromium cancelled the older list, kept the draft and displayed the unchanged persisted record.");
}

async function exerciseExpiredSessionRefresh(page, observer, origin, id, expectExpiredRequest) {
  const sessionUrl = origin + sessionPath;
  const listUrl = origin + hosted + "?user_id=demo-mira";
  const recordPath = `${hosted}/${id}?user_id=demo-mira`;
  const stored = page.getByRole("region", { name: "Stored memories" });
  const draft = page.getByLabel("Memory text", { exact: true });
  const approval = page.getByLabel("Include in context", { exact: true });
  const signInAsMira = page.getByRole("button", { name: "Sign in as Mira", exact: true });
  const before = await browserRequest(observer, { path: recordPath, method: "GET" });
  assert.equal(before.status, 200);
  assert.equal(before.data.id, id);
  await signIn(page, "Mira");

  const failSwitch = (route) => route.abort("failed");
  await page.route(sessionUrl, failSwitch, { times: 1 });
  try {
    await page.getByRole("button", { name: "Switch to Riley", exact: true }).click();
    await page.getByText("The session could not change. Refresh it before trying again.").waitFor();
  } finally {
    await page.unroute(sessionUrl, failSwitch);
  }
  await search(page, "outlines");
  assert.equal(await inspect(page, updated), id);
  // Refresh memories also reruns a submitted search. Leave just the list request active for expiry.
  await search(page, "");
  await matching(page, updated).waitFor({ state: "hidden" });
  await approval.check();
  const unsaved = "Synthetic pending session refresh draft";
  await draft.fill(unsaved);

  const captured = latch();
  const release = latch();
  const settled = latch();
  const holdRefresh = async (route) => {
    try {
      const response = await route.fetch({ maxRedirects: 0, timeout: 5_000 });
      try {
        const { session } = await response.json();
        captured.finish(response.status() === 200 && session?.alias === "Mira" && session.userId === "demo-mira");
        await release.result;
        // Chromium may cancel the request before the held response can be delivered.
        await route.fulfill({ response }).catch(() => {});
      } finally {
        await response.dispose();
      }
    } catch {
      captured.finish(false);
      await route.abort().catch(() => {});
    } finally {
      settled.finish();
    }
  };
  const requests = [];
  const observe = (request) => {
    if (new URL(request.url()).pathname.startsWith(hosted)) requests.push([request.method(), request.url()]);
  };
  await page.route(sessionUrl, holdRefresh, { times: 1 });
  try {
    await page.getByRole("button", { name: "Refresh session", exact: true }).click();
    assert.equal(await bounded(captured.result, "the live session refresh acknowledgement"), true);
    assert.equal(await draft.inputValue(), unsaved);
    assert.equal(await approval.isChecked(), true);
    assert.equal((await browserRequest(page, { path: sessionPath, method: "DELETE", appendCsrf: true })).status, 204);

    page.on("request", observe);
    const refusal = await expectExpiredRequest(page, listUrl,
      () => page.getByRole("button", { name: "Refresh memories" }).click());
    assert.equal(refusal.method, "GET");
    await signInAsMira.waitFor();
    assert.equal(await draft.count(), 0);
    assert.equal(await approval.count(), 0);
    release.finish();
    await bounded(settled.result, "the held refresh response after expiry");
    assert.equal(await signInAsMira.count(), 1);
    assert.equal(await stored.count(), 0);
    assert.deepEqual(requests, [["GET", listUrl]], "late session refresh must not dispatch another scoped request");
  } finally {
    release.finish();
    page.off("request", observe);
    await page.unroute(sessionUrl, holdRefresh);
  }

  await signIn(page, "Mira");
  await search(page, "outlines");
  assert.equal(await inspect(page, updated), id);
  assert.equal(await draft.inputValue(), "");
  assert.equal(await approval.isChecked(), false);
  const after = await browserRequest(observer, { path: recordPath, method: "GET" });
  assert.equal(after.status, 200);
  assert.ok(isDeepStrictEqual(after.data, before.data), "session expiry and a late refresh leave the stored record unchanged");
  console.log("Session refresh expiry verified: Chromium kept the workspace closed after a correlated 401 and a held older session reply. Explicit sign-in recovered the unchanged stored record.");
}

async function exerciseContextSessionExpiry(page, editor, origin, approved) {
  const paths = approved.map(({ id }) => `${hosted}/${id}?user_id=demo-mira`);
  const stored = page.getByRole("region", { name: "Stored memories" });
  const detail = page.getByRole("region", { name: "Memory details" });
  const context = page.getByRole("region", { name: "Agent context preview" });
  const assemble = context.getByRole("button", { name: "Assemble context" });
  const preview = context.getByRole("list", { name: "Assembled context" });
  const draft = page.getByLabel("Memory text", { exact: true });
  async function readPersisted() {
    const snapshots = await Promise.all(paths.map((path) => browserRequest(editor, { path, method: "GET" })));
    for (const [index, snapshot] of snapshots.entries()) {
      assert.equal(snapshot.status, 200);
      assert.equal(snapshot.data.id, approved[index].id);
      assert.ok(snapshot.data.text === approved[index].text, "the saved context text must match");
      assert.match(snapshot.data.revision, uuid);
    }
    return snapshots.map(({ data }) => data);
  }

  const before = await readPersisted();
  await signIn(page, "Mira");
  for (const { text } of approved) {
    await stored.getByRole("button", { name: text, exact: true }).click();
    const current = detail.locator("p.record-text").filter({ hasText: text });
    await current.waitFor();
    assert.ok(await current.textContent() === text, "the approved text must match the saved record");
    await detail.getByRole("checkbox", { name: "Include in context" }).check();
  }
  const ids = context.getByRole("list", { name: "Selected memory IDs" }).locator("code");
  assert.deepEqual(await ids.allTextContents(), approved.map(({ id }) => id));
  await assemble.click();
  await preview.waitFor();
  await draft.fill("Synthetic uncommitted expiry context draft");
  const signOut = await browserRequest(page, { path: sessionPath, method: "DELETE", appendCsrf: true });
  assert.equal(signOut.status, 204);
  assert.equal(await assemble.isEnabled(), true);

  const [first, second] = paths.map((path) => origin + path);
  const ordinaryId = "711d231f-42b0-4e0d-bb20-361c810e3204";
  const pending = latch();
  const release = latch();
  const refuse = async (route) => {
    pending.finish();
    await release.result;
    await route.fulfill({ status: 503, headers: { "x-request-id": ordinaryId },
      json: { error: { code: "unavailable", message: "Synthetic ordinary read diagnostic", request_id: ordinaryId } } })
      .catch(() => {});
  };
  const observed = [];
  const observe = (request) => {
    const path = new URL(request.url()).pathname;
    if (path === sessionPath || path.startsWith(hosted)) observed.push(request.method() + " " + request.url());
  };
  const isGet = (url) => (response) => response.url() === url && response.request().method() === "GET";
  await page.route(first, refuse, { times: 1 });
  page.on("request", observe);
  try {
    const [expiry] = await Promise.all([
      page.waitForResponse(isGet(second)),
      bounded(pending.result, "the held first-approved context read"),
      assemble.click(),
    ]);
    const expiryId = expiry.headers()["x-request-id"];
    assertFailure({ status: expiry.status(), id: expiryId, data: await expiry.json() }, 401, "session_required");
    assert.notEqual(expiryId, ordinaryId);
    await context.getByText("Checking selected memories…", { exact: true }).waitFor();
    assert.equal(await preview.count(), 0);
    assert.equal(await assemble.isDisabled(), true);
    const ordinary = page.waitForResponse(isGet(first));
    release.finish();
    const unavailable = await ordinary;
    assert.equal(unavailable.status(), 503);
    assert.equal(unavailable.headers()["x-request-id"], ordinaryId);
    await page.getByText("Your demo session ended. Select an identity to continue.", { exact: true }).waitFor();
    assert.equal(await stored.count(), 0);
    assert.equal(await context.count(), 0);
    assert.equal(await draft.count(), 0);
    assert.deepEqual(observed.sort(), ["GET " + first, "GET " + second].sort(),
      "context expiry must send only the two approved reads");
  } finally {
    release.finish();
    page.off("request", observe);
    await page.unroute(first, refuse);
  }
  assert.ok(isDeepStrictEqual(await readPersisted(), before), "refused context assembly must preserve the saved records");
  await signIn(page, "Mira");
  await context.getByText("0 of 3 selected", { exact: true }).waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await draft.inputValue(), "");
  for (const { text } of approved) await stored.getByRole("button", { name: text, exact: true }).waitFor();
  console.log("Context session precedence verified: Chromium deferred the ordinary 503, cleared the expired workspace and preserved both persisted records.");
}

async function exerciseContextAssembly(page, editor, { stopMemory, startMemory, releases, openPage }) {
  await signIn(page, "Mira");
  await signIn(editor, "Mira");
  const contextSource = "Context.Secret-Source";
  const contextMetadata = "synthetic-context-omitted-metadata";
  const texts = [
    "First selected fact with <em>literal markup</em>.",
    "Second context fixture for deletion.",
    "Third stored context fixture.",
    "Fourth stored context fixture.",
  ];
  const records = [];
  for (const [index, text] of texts.entries()) {
    const response = await browserRequest(page, {
      path: hosted, method: "POST", appendCsrf: true, replay: `browser-context-${index}`,
      body: { text, source_ref: contextSource, metadata: { fixture: contextMetadata } },
    });
    assert.equal(response.status, 201);
    assert.match(response.data.id, uuid);
    records.push(response.data.id);
  }
  const pathFor = (index) => `${hosted}/${records[index]}?user_id=demo-mira`;
  const detail = page.getByRole("region", { name: "Memory details" });
  const stored = page.getByRole("region", { name: "Stored memories" });
  const include = detail.getByRole("checkbox", { name: "Include in context" });
  const draft = detail.getByLabel("Edit memory text");
  const context = page.getByRole("region", { name: "Agent context preview" });
  const assemble = context.getByRole("button", { name: "Assemble context" });
  const preview = context.getByRole("list", { name: "Assembled context" });
  const selected = context.getByRole("list", { name: "Selected memory IDs" });
  const awaitsRead = [];
  const writes = [];
  page.on("request", (entry) => {
    const url = new URL(entry.url());
    if (entry.method() === "GET" && records.some((id) => url.pathname === `${hosted}/${id}`)) {
      awaitsRead.push({ id: url.pathname.split("/").at(-1), user: url.searchParams.get("user_id") });
    }
    if (["POST", "PATCH", "DELETE"].includes(entry.method()) && url.pathname.startsWith(hosted)) writes.push(entry.method());
  });
  const exactDetailRead = (index) => (response) =>
    response.url() === new URL(pathFor(index), page.url()).href && response.request().method() === "GET";
  async function inspectRecord(index, text = texts[index]) {
    await stored.getByRole("button", { name: texts[index], exact: true }).click();
    await detail.locator("p.record-text").filter({ hasText: text }).waitFor();
    assert.equal(await detail.locator(".record-text").textContent(), text);
  }
  async function approve(index, text) {
    await inspectRecord(index, text);
    const reads = awaitsRead.length;
    await include.check();
    assert.equal(awaitsRead.length, reads);
  }
  async function assertPreview(order, expectedTexts = texts) {
    await preview.waitFor();
    assert.deepEqual(await preview.locator("code").allTextContents(), order.map((index) => records[index]));
    assert.deepEqual(await preview.locator("p").allTextContents(), order.map((index) => expectedTexts[index]));
    assert.equal(await preview.locator("em, a").count(), 0);
    const display = await preview.textContent();
    assert.ok(!display.includes(contextSource) && !display.includes(contextMetadata), "the preview omits stored source and metadata");
  }
  const remove = (index) => context.getByRole("button", { name: `Remove ${records[index]} from context` }).click();
  const missing = context.getByText("A selection changed or is unavailable. Remove it or review and select it again.", { exact: true });

  async function holdRead(index) {
    const arrived = latch();
    const release = latch();
    const delivered = latch();
    releases.push(release.finish);
    const mask = `**${hosted}/${records[index]}?*`;
    const routeHandler = async (route) => {
      try {
        const actual = await route.fetch();
        const data = await actual.json();
        arrived.finish(actual.ok() && data.id === records[index]);
        await release.result;
        await route.fulfill({ response: actual }).catch(() => {});
      } catch {
        arrived.finish(false);
      } finally {
        delivered.finish();
      }
    };
    await page.route(mask, routeHandler);
    await assemble.click();
    assert.equal(await bounded(arrived.result, "genuine scoped context read"), true);
    assert.equal(await preview.count(), 0);
    await context.getByText("Checking selected memories…", { exact: true }).waitFor();
    return async () => {
      release.finish();
      await bounded(delivered.result, "delivery of the context read");
      await page.unroute(mask, routeHandler);
    };
  }

  await page.getByRole("button", { name: "Refresh memories" }).click();
  await approve(2);
  await approve(0);
  await approve(1);
  await inspectRecord(0);
  assert.equal(await include.isChecked(), true);
  await draft.fill("Synthetic unsaved context draft.");
  await inspectRecord(3);
  assert.equal(await include.isDisabled(), true);
  await context.getByText("3 of 3 selected", { exact: true }).waitFor();
  assert.equal(await preview.count(), 0);
  const initialReads = awaitsRead.length;
  const releaseInitial = await holdRead(2);
  assert.equal(await assemble.isDisabled(), true);
  assert.equal(await selected.getByRole("button").first().isDisabled(), true);
  await releaseInitial();
  await assertPreview([2, 0, 1]);
  const persistedContext = await browserRequest(editor, { path: pathFor(2), method: "GET" });
  assert.equal(persistedContext.status, 200);
  assert.ok(persistedContext.data.source_ref === contextSource && persistedContext.data.metadata.fixture === contextMetadata,
    "another session can read the original source and metadata from the stored record");
  assert.deepEqual(awaitsRead.slice(initialReads).map((read) => read.id).sort(), records.slice(0, 3).sort());
  assert.ok(awaitsRead.slice(initialReads).every((read) => read.user === "demo-mira"));
  await remove(2);
  assert.equal(await preview.count(), 0);
  await include.check();
  await context.getByText("3 of 3 selected", { exact: true }).waitFor();
  await assemble.click();
  await assertPreview([0, 1, 3]);
  console.log("E05 verified: Chromium assembled the bounded selection in approval order through scoped live reads.");

  await inspectRecord(0);
  const conflictDraft = "Draft to preserve during context conflict.";
  await draft.fill(conflictDraft);
  const beforeFreshCard = awaitsRead.length;
  await stored.getByRole("button", { name: texts[0], exact: true }).click();
  assert.equal(awaitsRead.length, beforeFreshCard);
  assert.equal(await draft.inputValue(), conflictDraft);
  const old = await browserRequest(editor, { path: pathFor(0), method: "GET" });
  assert.equal(old.status, 200);
  const newText = "Updated context fact approved after review.";
  const changed = await browserRequest(editor, {
    path: pathFor(0), method: "PATCH", appendCsrf: true,
    body: { text: newText, if_revision: old.data.revision, retain_previous: true },
  });
  assert.equal(changed.status, 200);
  await assemble.click();
  await missing.waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await draft.inputValue(), conflictDraft);
  const beforeStaleCard = awaitsRead.length;
  const [reviewed] = await Promise.all([
    page.waitForResponse(exactDetailRead(0)),
    stored.getByRole("button", { name: texts[0], exact: true }).click(),
  ]);
  assert.equal(reviewed.status(), 200);
  assert.ok(isDeepStrictEqual(await reviewed.json(), changed.data), "stale card review must return the saved revision");
  assert.deepEqual(awaitsRead.slice(beforeStaleCard), [{ id: records[0], user: "demo-mira" }]);
  await detail.locator("p.record-text").filter({ hasText: newText }).waitFor();
  await stored.getByRole("button", { name: newText, exact: true }).waitFor();
  assert.equal(await draft.inputValue(), conflictDraft);
  assert.equal(writes.length, 0, "reviewing a stale card must not write");
  assert.equal(await include.isChecked(), false);
  await include.check();
  await assemble.click();
  await assertPreview([1, 3, 0], [newText, ...texts.slice(1)]);

  const deleted = await browserRequest(editor, { path: pathFor(1), method: "DELETE", appendCsrf: true });
  assert.equal(deleted.status, 204);
  await assemble.click();
  await missing.waitFor();
  assert.equal(await preview.count(), 0);
  const beforeMissingCard = awaitsRead.length;
  const [missingDetail] = await Promise.all([
    page.waitForResponse(exactDetailRead(1)),
    stored.getByRole("button", { name: texts[1], exact: true }).click(),
  ]);
  assertFailure({ status: missingDetail.status(), id: missingDetail.headers()["x-request-id"], data: await missingDetail.json() },
    404, "not_found");
  await page.getByText("This record is unavailable for the current session.", { exact: true }).waitFor();
  assert.deepEqual(awaitsRead.slice(beforeMissingCard), [{ id: records[1], user: "demo-mira" }]);
  assert.deepEqual(await selected.locator("code").allTextContents(), [records[3], records[0]]);
  assert.ok(await detail.locator(".record-text").textContent() === newText, "the saved record in the unrelated editor must stay visible");
  assert.equal(await draft.inputValue(), conflictDraft);
  assert.equal(await detail.getByRole("button", { name: "Save changes", exact: true }).isEnabled(), true);
  assert.equal(writes.length, 0, "a missing approved detail must not write");
  const stillSaved = await browserRequest(editor, { path: pathFor(0), method: "GET" });
  assert.equal(stillSaved.status, 200);
  assert.ok(isDeepStrictEqual(stillSaved.data, changed.data), "detail review must leave the persisted record intact");
  assertFailure(await browserRequest(editor, { path: pathFor(1), method: "GET" }), 404, "not_found");
  console.log("Stale detail recovery verified: Chromium reviewed the stale card without writing and preserved the unrelated draft when a deleted approval was opened.");

  await inspectRecord(3);
  const deletedForHistory = await browserRequest(editor, { path: pathFor(3), method: "DELETE", appendCsrf: true });
  assert.equal(deletedForHistory.status, 204);
  await detail.getByRole("button", { name: "Show previous version" }).click();
  await page.getByText("This record is unavailable for the current session.", { exact: true }).waitFor();
  assert.equal(await include.isDisabled(), true);
  await approve(2);
  await context.getByText("2 of 3 selected", { exact: true }).waitFor();
  await assemble.click();
  await assertPreview([0, 2], [newText, ...texts.slice(1)]);

  const allowOutageRead = latch();
  releases.push(allowOutageRead.finish);
  const failedPath = `**${hosted}/${records[0]}?*`;
  await page.route(failedPath, async (route) => {
    await allowOutageRead.result;
    const failed = await route.fetch();
    await route.fulfill({ response: failed });
  }, { times: 1 });
  const failedRead = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `${hosted}/${records[0]}` && response.status() === 503);
  const releaseHealthy = await holdRead(2);
  await stopMemory();
  allowOutageRead.finish();
  const failed = await failedRead;
  assertFailure({ status: failed.status(), id: failed.headers()["x-request-id"], data: await failed.json() }, 503, "unavailable");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await assemble.isDisabled(), true);
  assert.equal(await preview.count(), 0);
  await releaseHealthy();
  await page.getByText("Memory is unavailable. Retry this read when the service is ready.", { exact: true }).first().waitFor();
  assert.equal(await preview.count(), 0);
  await startMemory();
  await assemble.click();
  await assertPreview([0, 2], [newText, ...texts.slice(1)]);

  const origin = new URL(page.url()).origin;
  const expiry = await openPage(origin);
  try {
    await exerciseContextSessionExpiry(expiry.page, editor, origin, [
      { id: records[0], text: newText }, { id: records[2], text: texts[2] },
    ]);
  } finally {
    await expiry.context.close();
  }

  assert.equal(await detail.locator("p.record-text").textContent(), texts[2]);
  assert.equal(await draft.inputValue(), texts[2]);
  assert.equal(await include.isChecked(), true);
  await assertPreview([0, 2], [newText, ...texts.slice(1)]);
  const approvedBeforeReread = await browserRequest(editor, { path: pathFor(2), method: "GET" });
  assert.equal(approvedBeforeReread.status, 200);
  assert.equal(approvedBeforeReread.data.id, records[2]);
  assert.match(approvedBeforeReread.data.revision, uuid);
  const rereadText = "Context fact changed before reopening its card.";
  const committedBeforeReread = await browserRequest(editor, {
    path: pathFor(2), method: "PATCH", appendCsrf: true,
    body: { text: rereadText, if_revision: approvedBeforeReread.data.revision },
  });
  assert.equal(committedBeforeReread.status, 200);
  assert.equal(committedBeforeReread.data.id, records[2]);
  assert.match(committedBeforeReread.data.revision, uuid);
  assert.notEqual(committedBeforeReread.data.revision, approvedBeforeReread.data.revision);
  const beforeReread = awaitsRead.length;
  const [freshDetail] = await Promise.all([
    page.waitForResponse(exactDetailRead(2)),
    stored.getByRole("button", { name: texts[2], exact: true }).click(),
  ]);
  assert.equal(freshDetail.status(), 200);
  assert.ok(isDeepStrictEqual(await freshDetail.json(), committedBeforeReread.data), "the clean card opens the exact committed revision");
  await detail.locator("p.record-text").filter({ hasText: rereadText }).waitFor();
  assert.deepEqual(awaitsRead.slice(beforeReread), [{ id: records[2], user: "demo-mira" }]);
  assert.deepEqual(await selected.locator("code").allTextContents(), [records[0]], "reopening withdraws only the obsolete approval");
  assert.equal(await preview.count(), 0);
  assert.equal(await include.isChecked(), false);
  const ownText = "Locally revised context fact.";
  await draft.fill(ownText);
  await assemble.click();
  await assertPreview([0], [newText]);
  await include.check();
  await assemble.click();
  await assertPreview([0, 2], [newText, texts[1], rereadText]);
  assert.equal(await draft.inputValue(), ownText);
  assert.equal(await detail.getByRole("button", { name: "Save changes" }).isEnabled(), true);
  assert.equal(await detail.getByRole("button", { name: "Review latest" }).count(), 0);
  assert.equal(writes.length, 0, "reopening, drafting and reapproving must send no write");
  const persistedAfterReread = await browserRequest(editor, { path: pathFor(2), method: "GET" });
  assert.equal(persistedAfterReread.status, 200);
  assert.ok(isDeepStrictEqual(persistedAfterReread.data, committedBeforeReread.data), "reapproval retains the exact persisted revision");
  console.log("Fresh detail approval verified: Chromium withdrew the old approval, preserved a new draft and previewed only the committed record.");

  const [savedRereadDraft] = await Promise.all([
    page.waitForResponse((response) => response.url() === new URL(pathFor(2), page.url()).href &&
      response.request().method() === "PATCH"),
    detail.getByRole("button", { name: "Save changes" }).click(),
  ]);
  assert.equal(savedRereadDraft.status(), 200);
  assert.ok(isDeepStrictEqual(savedRereadDraft.request().postDataJSON(), {
    text: ownText, if_revision: committedBeforeReread.data.revision,
  }), "only explicit Save sends the draft guarded by the reopened revision");
  await page.getByText("Memory updated.", { exact: true }).waitFor();
  const persistedAfterSave = await browserRequest(editor, { path: pathFor(2), method: "GET" });
  assert.equal(persistedAfterSave.status, 200);
  assert.ok(isDeepStrictEqual(persistedAfterSave.data, await savedRereadDraft.json()),
    "the independent reader sees the record returned by explicit Save");
  assert.deepEqual(writes, ["PATCH"], "explicit Save sends one memory write");
  assert.equal(await preview.count(), 0);
  assert.equal(await include.isChecked(), false);
  await include.check();
  await assemble.click();
  await assertPreview([0, 2], [newText, texts[1], ownText, texts[3]]);
  await stored.getByRole("button", { name: newText, exact: true }).click();
  await detail.locator("p.record-text").filter({ hasText: newText }).waitFor();
  await detail.getByRole("button", { name: "Delete memory", exact: true }).click();
  await detail.getByRole("button", { name: "Confirm deletion", exact: true }).click();
  await page.getByText("Memory deleted.", { exact: true }).waitFor();
  assert.equal(await preview.count(), 0);
  await context.getByText("1 of 3 selected", { exact: true }).waitFor();
  await assemble.click();
  await assertPreview([2], [texts[0], texts[1], ownText, texts[3]]);

  const releaseStale = await holdRead(2);
  await page.getByRole("button", { name: "Switch to Riley" }).click();
  await page.getByText("Signed in as Riley", { exact: false }).waitFor();
  await releaseStale();
  await context.getByText("0 of 3 selected", { exact: true }).waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await context.getByText(ownText, { exact: true }).count(), 0);
  assertFailure(await browserRequest(page, { path: `${hosted}/${records[2]}?user_id=demo-riley`, method: "GET" }), 404, "not_found");
  const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  for (const value of [...records, ...texts, newText, rereadText, ownText, conflictDraft, contextSource, contextMetadata]) assert.ok(!storage.includes(value));
  console.log("E05 verified: changed approvals, deletion, outage and a late prior-session read cleared the entire preview.");
}

async function scanBundle(directory, markers) {
  const names = await readdir(directory, { recursive: true, withFileTypes: true });
  assert.ok(names.some((entry) => entry.name.endsWith(".js")));
  for (const file of names.filter((entry) => entry.isFile() && /\.(?:html|js|css)$/.test(entry.name))) {
    const content = await readFile(resolve(file.parentPath, file.name), "utf8");
    for (const value of markers) assert.ok(!content.includes(value), "browser asset contained private config");
  }
}

export async function createPreviousDraftJourney(page, editor) {
  await signIn(page, "Mira");
  await signIn(editor, "Mira");
  const source = "History.Draft-12";
  const oldMetadata = { fixture: "synthetic-e12-old-metadata" };
  const liveMetadata = { fixture: "synthetic-e12-live-metadata" };
  const otherMetadata = { fixture: "synthetic-e12-competing-metadata" };
  const privateValues = [source, oldMetadata.fixture, liveMetadata.fixture, otherMetadata.fixture];
  const detail = page.getByRole("region", { name: "Memory details" });
  const savedText = detail.locator(".record-text");
  const draft = detail.getByLabel("Edit memory text");
  const save = detail.getByRole("button", { name: "Save changes", exact: true });
  const retain = detail.getByRole("checkbox", { name: "Keep the current text and metadata as the previous version" });
  const show = detail.getByRole("button", { name: "Show previous version" });
  const history = detail.getByRole("region", { name: "Previous version" });
  const use = history.getByRole("button", { name: "Use previous text in draft" });
  const selected = detail.getByRole("checkbox", { name: "Include in context" });
  const context = page.getByRole("region", { name: "Agent context preview" });
  const assembled = context.getByRole("list", { name: "Assembled context" });
  const writes = [];
  const previousReads = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/previous") && request.method() === "GET") previousReads.push(path);
    if (path.startsWith(hosted) && ["POST", "PATCH", "DELETE"].includes(request.method()) && !path.endsWith("/search")) {
      writes.push({ method: request.method(), path, body: request.postDataJSON() });
    }
  });

  async function read(actor, fixture, suffix = "") {
    const reply = await browserRequest(actor, { path: fixture.path + suffix, method: "GET" });
    assert.equal(reply.status, 200);
    return reply.data;
  }

  async function revise(fixture, revision, text, metadata, retainPrevious = true) {
    const reply = await browserRequest(editor, {
      path: fixture.path, method: "PATCH", appendCsrf: true,
      body: { text, metadata, if_revision: revision, ...(retainPrevious ? { retain_previous: true } : {}) },
    });
    assert.equal(reply.status, 200);
    privateValues.push(text, reply.data.revision);
    return reply.data;
  }

  async function fixture(label, sameText = false) {
    const term = "Draftseed" + label;
    const current = term + " current text.";
    const previous = sameText ? current : term + " café <em>literal</em>\nPrevious line.";
    const created = await browserRequest(editor, {
      path: hosted, method: "POST", appendCsrf: true, replay: "browser-e12-" + label,
      body: { text: previous, metadata: oldMetadata, source_ref: source },
    });
    assert.equal(created.status, 201);
    const entry = { id: created.data.id, path: hosted + "/" + created.data.id, term, previous, current };
    const initial = await read(editor, entry);
    const { revision, text, metadata, updated_at } = initial;
    entry.predecessor = { revision, text, metadata, updated_at };
    entry.record = await revise(entry, initial.revision, current, liveMetadata);
    privateValues.push(entry.id, previous, initial.revision);
    return entry;
  }

  async function inspectFixture(entry, text = entry.current) {
    await search(page, entry.term);
    await matching(page, text).click();
    await savedText.filter({ hasText: text }).waitFor();
    assert.equal(await savedText.textContent(), text);
  }

  async function reveal(entry) {
    await page.bringToFront();
    await show.focus();
    await page.keyboard.press("Enter");
    await history.locator(".previous-text").waitFor();
    await assertKeyboardFocus(show, "Show previous version");
    assert.equal(await history.locator(".previous-text").textContent(), entry.previous);
    assert.equal(await history.locator("em").count(), 0);
    await use.waitFor();
  }

  async function prepareDraft() {
    const before = { writes: writes.length, reads: previousReads.length };
    await show.focus();
    await page.keyboard.press("Tab");
    await assertKeyboardFocus(use, "Use previous text in draft");
    await page.keyboard.press("Shift+Tab");
    await assertKeyboardFocus(show, "Show previous version");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Space");
    await page.getByText("Previous text is in your draft. Save changes to update the memory.", { exact: true }).waitFor();
    return before;
  }

  async function assertDraftOnly(entry, before) {
    assert.ok(await draft.inputValue() === entry.previous, "the edit field contains the exact retained text");
    await assertKeyboardFocus(draft, "Edit memory text");
    assert.equal(await retain.isChecked(), false);
    assert.equal(writes.length, before.writes, "preparing a draft sent no write");
    assert.ok(isDeepStrictEqual(previousReads.slice(before.reads), [entry.path + "/previous"]),
      "preparing a draft rereads the selected predecessor exactly once");
    await savedText.waitFor();
    assert.ok(await savedText.textContent() === entry.current, "the saved text remains visible beside the draft");
    assert.ok(isDeepStrictEqual(await read(editor, entry), entry.record), "the persisted record and revision remain unchanged");
    const previous = await read(editor, entry, "/previous");
    assert.ok(isDeepStrictEqual(previous, { current_revision: entry.record.revision, previous: entry.predecessor }),
      "the persisted previous version remains unchanged");
  }

  async function saveDraft() {
    const writeIndex = writes.length;
    await draft.focus();
    await page.keyboard.press("Tab");
    await assertKeyboardFocus(retain, "Keep the current text and metadata");
    await page.keyboard.press("Tab");
    await assertKeyboardFocus(save, "Save changes");
    await page.keyboard.press("Enter");
    await page.getByText("Memory updated.", { exact: true }).waitFor();
    return writeIndex;
  }

  async function assertDraftSaved(entry, before, writeIndex) {
    assert.equal(writes.length, writeIndex + 1, "explicit Save sends one write");
    assert.ok(isDeepStrictEqual(writes[writeIndex], {
      method: "PATCH", path: entry.path, body: { text: entry.previous, if_revision: before.revision },
    }), "explicit Save sends only the text and the current revision guard");
    await savedText.waitFor();
    assert.ok(await savedText.textContent() === entry.previous, "the saved text is visible after Save");
    const recovered = await read(editor, entry);
    assert.ok(recovered.id === before.id && recovered.created_at === before.created_at &&
      recovered.text === entry.previous && recovered.source_ref === before.source_ref &&
      isDeepStrictEqual(recovered.metadata, before.metadata) && recovered.revision !== before.revision,
      "the independent persisted read observes the guarded text change and preserves record identity and metadata");
    privateValues.push(recovered.revision);
    const previous = await read(editor, entry, "/previous");
    assert.ok(previous.current_revision === recovered.revision && previous.previous === null,
      "Save clears the retained predecessor without a fresh opt-in");
    await show.click();
    await history.getByText("No previous version retained.", { exact: true }).waitFor();
    assert.equal(await use.count(), 0);
  }

  return { fixture, inspectFixture, reveal, prepareDraft, assertDraftOnly, saveDraft, assertDraftSaved,
    read, revise, privateValues, oldMetadata, otherMetadata, detail, savedText, draft, save, retain, show, history,
    use, selected, context, assembled, writes };
}

async function exercisePreviousDraft(page, editor, releases) {
  const { fixture, inspectFixture, reveal, prepareDraft, assertDraftOnly, saveDraft, assertDraftSaved,
    read, revise, privateValues, oldMetadata, otherMetadata, detail, savedText, draft, save, retain, show, history,
    use, selected, context, assembled, writes } = await createPreviousDraftJourney(page, editor);

  const entry = await fixture("recovery");
  await inspectFixture(entry);
  await selected.check();
  await context.getByRole("button", { name: "Assemble context" }).click();
  await assembled.getByText(entry.current, { exact: true }).waitFor();
  await reveal(entry);
  assert.deepEqual(JSON.parse(await history.getByLabel("Previous metadata").textContent()), oldMetadata);
  const dirty = "Synthetic E12 draft typed by the editor.";
  privateValues.push(dirty);
  await draft.fill(dirty);
  assert.equal(await use.isDisabled(), true);
  assert.equal(await draft.inputValue(), dirty);
  await draft.fill(entry.current);
  await retain.check();
  await assertDraftOnly(entry, await prepareDraft());
  assert.equal(writes.length, 0);
  assert.equal(await selected.isChecked(), true);
  assert.equal(await assembled.getByText(entry.current, { exact: true }).count(), 1);
  assert.equal(await assembled.getByText(entry.previous, { exact: true }).count(), 0);

  const competing = await revise(entry, entry.record.revision, entry.term + " competing text.", otherMetadata);
  const competingHistory = await read(editor, entry, "/previous");
  const matchesRecord = (response, method) => {
    const url = new URL(response.url());
    return response.request().method() === method && url.origin === new URL(page.url()).origin &&
      url.pathname === entry.path && url.searchParams.get("user_id") === "demo-mira";
  };
  const [staleReply] = await Promise.all([
    page.waitForResponse((response) => matchesRecord(response, "PATCH")),
    save.click(),
  ]);
  assertFailure({ status: staleReply.status(), id: await staleReply.headerValue("X-Request-Id"), data: await staleReply.json() },
    409, "revision_conflict");
  await page.getByText("This memory changed. Review the latest text before saving your draft.", { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), entry.previous);
  assert.equal(await save.isDisabled(), true);
  assert.deepEqual(writes, [{ method: "PATCH", path: entry.path, body: { text: entry.previous, if_revision: entry.record.revision } }]);
  assert.deepEqual(await read(editor, entry), competing);
  assert.deepEqual(await read(editor, entry, "/previous"), competingHistory, "the rejected edit leaves the persisted predecessor intact");
  const [reviewReply] = await Promise.all([
    page.waitForResponse((response) => matchesRecord(response, "GET")),
    detail.getByRole("button", { name: "Review latest" }).click(),
  ]);
  assert.equal(reviewReply.status(), 200);
  assert.deepEqual(await reviewReply.json(), competing);
  await page.getByText("Latest memory loaded. Your edit draft is intact.", { exact: true }).waitFor();
  assert.equal(await savedText.textContent(), competing.text);
  assert.equal(await draft.inputValue(), entry.previous);
  assert.equal(await retain.isChecked(), false);
  assert.equal(writes.length, 1, "Review latest performs no write");
  assert.deepEqual(await read(editor, entry), competing, "Review latest leaves the competing record persisted");
  assert.deepEqual(await read(editor, entry, "/previous"), competingHistory, "Review latest leaves the persisted predecessor intact");
  const writeIndex = await saveDraft();
  await assertDraftSaved(entry, competing, writeIndex);
  assert.equal(writes.length, 2);
  assert.equal(await assembled.count(), 0);
  console.log("E12 verified: Chromium seeded a reviewed previous text draft without writing, then saved only text with a current revision.");
  console.log("Guarded edit verified: Chromium received a correlated conflict, reviewed the scoped record without writing, and confirmed the explicit save independently.");

  const identical = await fixture("identical", true);
  await inspectFixture(identical);
  await show.click();
  await history.locator(".previous-text").waitFor();
  assert.equal(await history.locator(".previous-text").textContent(), identical.current);
  assert.equal(await use.count(), 0);
  assert.deepEqual(await read(page, identical), identical.record);

  const stale = await fixture("stale");
  await inspectFixture(stale);
  await reveal(stale);
  const substituteText = "Synthetic E12 changed predecessor response.";
  privateValues.push(substituteText);
  const substituteMask = "**" + stale.path + "/previous?*";
  for (const change of ["missing", "text", "revision"]) {
    const substitute = async (route) => {
      const actual = await route.fetch();
      const body = await actual.json();
      assert.equal(actual.ok(), true);
      assert.equal(body.current_revision, stale.record.revision);
      assert.equal(body.previous.text, stale.previous);
      const previous = change === "missing" ? null : {
        ...body.previous,
        ...(change === "text" ? { text: substituteText } : { revision: body.current_revision }),
      };
      const requestId = actual.headers()["x-request-id"];
      assert.match(requestId, uuid);
      await route.fulfill({ status: actual.status(), headers: { "x-request-id": requestId }, json: { ...body, previous } });
    };
    await page.route(substituteMask, substitute);
    await use.click();
    await page.getByText("The previous version is no longer available. Show it again before using its text.", { exact: true }).waitFor();
    await page.unroute(substituteMask, substitute);
    assert.equal(await draft.inputValue(), stale.current);
    assert.equal(await history.count(), 0);
    assert.deepEqual(await read(page, stale), stale.record);
    assert.equal(writes.length, 2);
    await reveal(stale);
  }

  await revise(stale, stale.record.revision, stale.term + " changed remotely.", otherMetadata);
  await use.click();
  await page.getByText("This memory changed. Review the latest text before using its previous version.", { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), stale.current);
  assert.equal(await save.isDisabled(), true);
  assert.equal(await history.count(), 0);

  const gone = await fixture("deleted");
  await inspectFixture(gone);
  await reveal(gone);
  assert.equal((await browserRequest(editor, { path: gone.path, method: "DELETE", appendCsrf: true })).status, 204);
  await use.click();
  await page.getByText("This record is unavailable for the current session.", { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), gone.current);
  assert.equal(await history.count(), 0);
  assert.equal(await save.isDisabled(), true);

  const late = await fixture("late");
  await inspectFixture(late);
  await reveal(late);
  const pending = latch();
  const release = latch();
  const delivered = latch();
  releases.push(release.finish);
  const mask = "**" + late.path + "/previous?*";
  const holdPrevious = async (route) => {
    try {
      const actual = await route.fetch();
      const body = await actual.json();
      pending.finish(actual.ok() && body.current_revision === late.record.revision && body.previous?.text === late.previous);
      await release.result;
      await route.fulfill({ response: actual }).catch(() => {});
    } catch {
      pending.finish(false);
    } finally {
      delivered.finish();
    }
  };
  await page.route(mask, holdPrevious);
  await use.click();
  assert.equal(await bounded(pending.result, "genuine late E12 predecessor revalidation"), true);
  await page.getByRole("button", { name: "Switch to Riley" }).click();
  await page.getByText("Signed in as Riley", { exact: false }).waitFor();
  release.finish();
  await bounded(delivered.result, "delivery of the previous identity's predecessor");
  await page.unroute(mask, holdPrevious);
  assert.equal(await draft.count(), 0);
  assert.equal(await history.count(), 0);
  assert.equal(await page.getByText(late.previous, { exact: true }).count(), 0);
  assertFailure(await browserRequest(page, { path: late.path + "/previous", method: "GET" }), 404, "not_found");
  assert.equal(writes.length, 2);
  console.log("E12 verified: Chromium refused changed or missing history and suppressed a late predecessor read after an identity switch.");
  return privateValues;
}

async function probeProxyOutage(origin, privateId) {
  const query = new URLSearchParams({ user_id: "demo-mira", cursor: outageCursor });
  const failed = await fetch(`${origin}${hosted}/${privateId}?${query}`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(failed.status, 500);
  assert.equal(await failed.text(), "");
}

export function createBrowserFixture({ origin: service, key, secrets }) {
  const processes = [];
  const logs = [];
  const requests = [];
  const violations = [];
  const privateValues = [key, ...secrets];
  const bundleMarkers = [...privateValues, "MEMORY_DATABASE_URL", "DEMO_MEMORY_API_KEY", "Bearer "];
  let browser;
  let closing;

  async function initialize() {
    const executablePath = process.env.CHROME_BIN;
    assert.ok(!executablePath || isAbsolute(executablePath), "CHROME_BIN must name an absolute executable path");
    browser = await chromium.launch({ headless: process.env.LUCID_TEST_HEADFUL !== "1",
      ...(executablePath ? { executablePath } : {}) });
    const version = browser.version();
    assert.match(version, /^\d+\.\d+\.\d+\.\d+$/);
    return version;
  }

  async function startHost(port, browserOrigin) {
    const child = await processWithLogs(resolve("demo/server/dist/cli.js"), [], {
      env: { PATH: process.env.PATH, LANG: "C.UTF-8", DEMO_MEMORY_BASE_URL: service, DEMO_MEMORY_API_KEY: key,
        DEMO_PORT: String(port), DEMO_FRONTEND_ORIGIN: browserOrigin },
    }, logs);
    processes.push(child);
    await ready(`http://127.0.0.1:${port}/api/demo/health`, child, "Express demo host");
    return child;
  }
  async function startWeb(workspace, bffPort, webPort) {
    const child = await processWithLogs(resolve("node_modules/vite/bin/vite.js"),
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
    const context = await browser.newContext({ timezoneId: "America/Los_Angeles" });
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
    try {
      const page = await context.newPage();
      if (beforeNavigate) await beforeNavigate(page);
      await page.goto(browserOrigin, { waitUntil: "domcontentloaded" });
      return { context, page };
    } catch (failure) {
      await context.close();
      throw failure;
    }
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

  async function startDashboard() {
    const bffPort = await localPort();
    const webPort = await localPort();
    const origin = `http://127.0.0.1:${webPort}`;
    const host = await startHost(bffPort, origin);
    await startWeb("demo/frontend", bffPort, webPort);
    await assertBundle("demo/frontend/web-dist");
    return { origin, bffPort, host };
  }

  async function assertBundle(directory) {
    await scanBundle(directory, bundleMarkers);
  }

  async function assertRequests() {
    await Promise.all(requests);
    assert.deepEqual(violations, []);
  }

  async function cleanup() {
    try {
      await browser?.close();
    } finally {
      const stopped = await Promise.allSettled(processes.reverse().map(stop));
      assert.ok(stopped.every((result) => result.status === "fulfilled"), "owned browser service processes stopped");
    }
  }

  return { initialize, startDashboard, startHost, startWeb, openPage, cleanPage, assertBundle, assertRequests, logs, privateValues,
    close: () => closing ??= cleanup() };
}

async function expectAppHeading(page, name) {
  try {
    await page.getByRole("heading", { name, exact: true }).waitFor();
  } catch (cause) {
    throw new Error(`${name} did not render its application heading`, { cause });
  }
}

async function exerciseColdSessionRecovery(page, origin) {
  const sessionUrl = origin + sessionPath;
  const listUrl = origin + hosted + "?user_id=demo-mira";
  const stored = page.getByRole("region", { name: "Stored memories" });
  const loading = stored.getByText("Loading stored memories…", { exact: true });
  await stored.waitFor();
  await loading.waitFor({ state: "hidden" });
  const observed = [];
  const observe = (request) => {
    const path = new URL(request.url()).pathname;
    if (path === sessionPath || path === hosted) observed.push([request.method(), request.url()]);
  };
  const refuse = (route) => route.fulfill({
    status: 503, json: { error: { code: "unavailable", message: "Synthetic private host diagnostic" } },
  });
  const isGet = (url) => (response) => response.url() === url && response.request().method() === "GET";
  await page.route(sessionUrl, refuse, { times: 1 });
  page.on("request", observe);
  try {
    const [failed] = await Promise.all([
      page.waitForResponse(isGet(sessionUrl)),
      page.reload({ waitUntil: "domcontentloaded" }),
    ]);
    assert.equal(failed.status(), 503);
    const alert = page.getByRole("alert");
    await alert.getByText("The application host is unavailable.", { exact: true }).waitFor();
    assert.equal(await alert.textContent(), "The application host is unavailable.");
    assert.equal(await stored.count(), 0);
    assert.deepEqual(observed, [["GET", sessionUrl]], "a failed bootstrap must stay idle until Refresh");
    const [session, list] = await Promise.all([
      page.waitForResponse(isGet(sessionUrl)), page.waitForResponse(isGet(listUrl)),
      page.getByRole("button", { name: "Refresh session", exact: true }).click(),
    ]);
    assert.equal(session.status(), 200);
    assert.equal((await session.json()).session?.userId, "demo-mira");
    assert.equal(list.status(), 200);
    await page.getByText("Signed in as Mira", { exact: false }).waitFor();
    await stored.waitFor();
    await loading.waitFor({ state: "hidden" });
    assert.equal(await stored.getByRole("alert").count(), 0);
    assert.equal(await alert.count(), 0);
    assert.deepEqual(observed, [["GET", sessionUrl], ["GET", sessionUrl], ["GET", listUrl]]);
  } finally {
    page.off("request", observe);
    await page.unroute(sessionUrl, refuse);
  }
  console.log("Cold session recovery verified: Chromium showed safe guidance after a controlled 503 and loaded the real scoped list after explicit Refresh.");
}

async function exerciseHeldDetailSwitch(page, origin, id) {
  const miraPath = `${hosted}/${id}?user_id=demo-mira`;
  const miraUrl = origin + miraPath;
  const captured = latch();
  const release = latch();
  const settled = latch();
  const draft = page.getByLabel("Memory text", { exact: true });
  const hold = async (route) => {
    let response;
    try {
      response = await route.fetch({ maxRedirects: 0, timeout: 5_000 });
      const record = await response.json();
      captured.finish(route.request().method() === "GET" && response.status() === 200 &&
        uuid.test(response.headers()["x-request-id"]) && record.id === id && record.text === original);
      await release.result;
      await route.fulfill({ response }).catch(() => {});
    } catch {
      captured.finish(false);
    } finally {
      await response?.dispose().catch(() => {});
      settled.finish();
    }
  };
  await draft.fill("Synthetic expired detail owner draft");
  await page.route(miraUrl, hold, { times: 1 });
  try {
    await matching(page, original).click();
    assert.equal(await bounded(captured.result, "genuine scoped detail read"), true);
    const switchIdentity = page.getByRole("button", { name: "Switch to Riley", exact: true });
    assert.equal(await switchIdentity.isEnabled(), true);
    await switchIdentity.click();
    await page.getByText("Signed in as Riley", { exact: false }).waitFor();
    await page.getByRole("region", { name: "Stored memories" }).waitFor();
    release.finish();
    await bounded(settled.result, "late prior-identity detail response");
    assertFailure(await browserRequest(page, { path: `${hosted}/${id}?user_id=demo-riley`, method: "GET" }), 404, "not_found");
    assert.equal(await page.getByRole("region", { name: "Memory details" }).count(), 0);
    assert.equal(await page.getByText(original, { exact: true }).count(), 0);
    assert.equal(await draft.inputValue(), "");
  } finally {
    release.finish();
    await page.unroute(miraUrl, hold);
  }
  console.log("Held detail switch verified: Chromium kept the old record and draft out of the new workspace after releasing the real scoped reply.");
}

export async function exerciseBrowser({ origin: service, key, secrets, assertBrowserCreate, stopMemory, startMemory }) {
  const fixture = createBrowserFixture({ origin: service, key, secrets });
  const { startHost, startWeb, openPage, cleanPage, logs, privateValues } = fixture;
  const releases = [];
  try {
    const version = await fixture.initialize();
    report(`standalone Chromium ${version} launched in a disposable profile`);
    const { origin, bffPort, host: initialHost } = await fixture.startDashboard();
    let host = initialHost;
    const first = await openPage(origin);
    const page = first.page;
    await expectAppHeading(page, "LucidLLM Memory dashboard");
    assert.equal(await page.title(), "LucidLLM Memory by Lucid Nodes");
    await page.getByText("LucidLLM Memory", { exact: true }).waitFor();
    await page.getByText("by Lucid Nodes", { exact: true }).waitFor();
    assertFailure(await browserRequest(page, { path: hosted, method: "GET" }), 401, "session_required");
    const mira = page.getByRole("button", { name: "Sign in as Mira" });
    const riley = page.getByRole("button", { name: "Sign in as Riley" });
    await mira.waitFor();
    await page.keyboard.press("Tab");
    await assertKeyboardFocus(mira, "Mira identity");
    await page.keyboard.press("Tab");
    await assertKeyboardFocus(riley, "Riley identity");
    await page.keyboard.press("Shift+Tab");
    await assertKeyboardFocus(mira, "Mira identity");
    await page.keyboard.press("Enter");
    await page.getByText("Signed in as Mira", { exact: false }).waitFor();
    await exerciseColdSessionRecovery(page, origin);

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

    const { id, createKey } = await exerciseCommittedCreateRetry(page, origin, assertBrowserCreate);
    console.log("Create replay verified: Chromium retried a committed create after response loss and kept one linked row and receipt.");
    console.log("Create confirmation verified: a scoped read failure after HTTP 201 preserved the draft, and exact-key replay confirmed the original row.");
    const detail = page.getByRole("region", { name: "Memory details" });
    assert.equal(await detail.locator("strong").count(), 0);
    const displayedRef = detail.getByText(sourceRef, { exact: true });
    assert.equal(await displayedRef.evaluate((item) => item.tagName), "CODE");
    assert.equal(await detail.getByRole("link", { name: sourceRef }).count(), 0);
    assert.ok((await detail.getByLabel("Stored metadata").innerText()).includes("MixedCase"));
    await page.getByLabel("Include in context", { exact: true }).check();
    const preview = page.getByRole("region", { name: "Agent context preview" });
    await preview.getByRole("button", { name: "Assemble context" }).click();
    const assembled = preview.getByRole("list", { name: "Assembled context" });
    await assembled.getByText(id, { exact: true }).waitFor();
    assert.equal(await assembled.locator("li").count(), 1);
    assert.ok((await assembled.innerText()).includes(original));

    const mask = "**/api/memory/v1/memories/search";
    const filterCaptured = latch();
    const releaseFilter = latch();
    const filterDelivered = latch();
    releases.push(releaseFilter.finish);
    const holdFilter = async (route) => {
      if (route.request().postDataJSON()?.source_ref !== sourceRef) return route.continue();
      try {
        const actual = await route.fetch();
        const data = await actual.json();
        filterCaptured.finish(actual.ok() && data.items.length === 1 && data.items[0].id === id &&
          !route.request().url().includes(sourceRef));
        await releaseFilter.result;
        await route.fulfill({ response: actual }).catch(() => {});
      } catch {
        filterCaptured.finish(false);
      } finally {
        filterDelivered.finish();
      }
    };
    await page.route(mask, holdFilter);
    await search(page, "notebook", sourceRef);
    assert.equal(await bounded(filterCaptured.result, "genuine exact-source response"), true);
    await search(page, "notebook", sourceRef.toLowerCase());
    await page.getByText("No matching memories.", { exact: true }).waitFor();
    releaseFilter.finish();
    await bounded(filterDelivered.result, "delivery of superseded exact-source response");
    await page.unroute(mask, holdFilter);
    assert.equal(await matching(page, original).count(), 0);
    await search(page, "notebook", sourceRef);
    await matching(page, original).waitFor();
    const unfiltered = page.waitForRequest((request) => request.url().endsWith("/v1/memories/search") &&
      request.method() === "POST" && !Object.hasOwn(request.postDataJSON(), "source_ref"));
    await search(page, "notebook", "");
    const clearing = await unfiltered;
    assert.equal(clearing.postDataJSON().query, "notebook");
    await matching(page, original).waitFor();

    assert.equal(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), "America/Los_Angeles");
    const datedRecord = await browserRequest(page, { path: `${hosted}/${id}`, method: "GET" });
    assert.equal(datedRecord.status, 200);
    const today = datedRecord.data.created_at.slice(0, 10);
    const midnight = `${today}T00:00:00.000Z`;
    const tomorrow = new Date(Date.parse(midnight) + 86_400_000).toISOString().slice(0, 10);
    const dateField = page.getByLabel("Created on or after (UTC, optional)", { exact: true });
    const dateCaptured = latch();
    const releaseDate = latch();
    const dateDelivered = latch();
    releases.push(releaseDate.finish);
    const holdDate = async (route) => {
      if (route.request().postDataJSON()?.created_from !== midnight) return route.continue();
      try {
        const actual = await route.fetch();
        const body = await actual.json();
        dateCaptured.finish(actual.ok() && body.items.map((item) => item.id).join() === id &&
          route.request().url().endsWith("/v1/memories/search"));
        await releaseDate.result;
        await route.fulfill({ response: actual }).catch(() => {});
      } catch {
        dateCaptured.finish(false);
      } finally {
        dateDelivered.finish();
      }
    };
    await page.route(mask, holdDate);
    await dateField.fill(today);
    assert.equal(await page.getByText(`Creation filter: ${today} UTC`, { exact: true }).count(), 0);
    await search(page, "notebook", sourceRef);
    assert.equal(await bounded(dateCaptured.result, "genuine creation-time response"), true);
    await dateField.fill(tomorrow);
    await page.getByText(`Creation filter: ${today} UTC`, { exact: true }).waitFor();
    await search(page, "notebook", sourceRef);
    await page.getByText("No matching memories.", { exact: true }).waitFor();
    await page.getByText(`Creation filter: ${tomorrow} UTC`, { exact: true }).waitFor();
    releaseDate.finish();
    await bounded(dateDelivered.result, "delivery of superseded creation-time response");
    await page.unroute(mask, holdDate);
    assert.equal(await matching(page, original).count(), 0);
    const clearedCutoff = page.waitForRequest((request) => request.url().endsWith("/v1/memories/search") &&
      request.method() === "POST" && !Object.hasOwn(request.postDataJSON(), "created_from"));
    await dateField.fill("");
    await search(page, "notebook", sourceRef);
    assert.equal((await clearedCutoff).postDataJSON().source_ref, sourceRef);
    await matching(page, original).waitFor();
    assertFailure(await browserRequest(page, { path: hosted + "/search", method: "POST", appendCsrf: true,
      body: { query: "notebook", created_from: today } }), 400, "validation_error");
    const metadataToggle = page.getByRole("checkbox", { name: "Match metadata text" });
    await metadataToggle.check();
    const metadataKey = page.getByLabel("Metadata key", { exact: true });
    await metadataKey.fill(browserMetadataKey);
    const metadataValue = page.getByLabel("Metadata value (empty matches an empty string)", { exact: true });
    assert.equal(await metadataValue.inputValue(), "");
    const metadataRecordPath = `${hosted}/${id}?user_id=demo-mira`;
    const beforeMetadataTransfer = await browserRequest(page, { path: metadataRecordPath, method: "GET" });
    assert.equal(beforeMetadataTransfer.status, 200);
    assert.equal(beforeMetadataTransfer.data.id, id);
    assert.equal(beforeMetadataTransfer.data.metadata[browserMetadataKey], "");
    const metadataCaptured = latch();
    const releaseMetadata = latch();
    const metadataDelivered = latch();
    releases.push(releaseMetadata.finish);
    const holdMetadata = async (route) => {
      const filter = route.request().postDataJSON()?.metadata_equals;
      if (filter?.key !== browserMetadataKey || filter.value !== "") return route.continue();
      try {
        const actual = await route.fetch();
        const body = await actual.json();
        metadataCaptured.finish(actual.ok() && body.items.length === 1 && body.items[0].id === id &&
          route.request().url().endsWith("/v1/memories/search"));
        await releaseMetadata.result;
        await route.fulfill({ response: actual }).catch(() => {});
      } catch {
        metadataCaptured.finish(false);
      } finally {
        metadataDelivered.finish();
      }
    };
    const searchButton = page.getByRole("button", { name: "Search", exact: true });
    const metadataWarning = page.getByRole("alert").filter({ hasText: "Enter the metadata key and value on a single line." });
    const transferSearches = [];
    const observeTransferSearch = (request) => {
      if (request.method() === "POST" && request.url() === origin + hosted + "/search") {
        transferSearches.push(request.postDataJSON());
      }
    };
    page.on("request", observeTransferSearch);
    try {
      for (const [input, kind, text, correction] of [
        [metadataValue, "paste", "first line\r\nsecond line", ""],
        [metadataKey, "drop", "first line\nsecond line", browserMetadataKey],
      ]) {
        assert.equal(await input.evaluate((element, { kind, text }) => {
          const transfer = new DataTransfer();
          transfer.setData("text/plain", text);
          const options = { bubbles: true, cancelable: true };
          const event = kind === "paste" ? new ClipboardEvent(kind, { ...options, clipboardData: transfer })
            : new DragEvent(kind, { ...options, dataTransfer: transfer });
          return !element.dispatchEvent(event);
        }, { kind, text }), true);
        await metadataWarning.waitFor();
        assert.equal(await input.inputValue(), correction);
        assert.equal(await searchButton.isDisabled(), true);
        assert.equal(await input.evaluate((element) => !element.form.dispatchEvent(
          new SubmitEvent("submit", { bubbles: true, cancelable: true }),
        )), true);
        assert.equal(transferSearches.length, 0, "invalid metadata must not start a search through the form");
        await input.fill("corrected");
        await input.fill(correction);
        await metadataWarning.waitFor({ state: "hidden" });
        assert.equal(await searchButton.isEnabled(), true);
      }
      await page.route(mask, holdMetadata);
      await search(page, "notebook", sourceRef);
      assert.equal(await bounded(metadataCaptured.result, "genuine empty metadata value response"), true);
      assert.ok(isDeepStrictEqual(transferSearches, [{
        user_id: "demo-mira", query: "notebook", source_ref: sourceRef,
        metadata_equals: { key: browserMetadataKey, value: "" },
      }]), "paste and drop recovery must send exactly one scoped empty-value search");
    } finally {
      page.off("request", observeTransferSearch);
    }
    await metadataValue.fill(browserMetadataMismatch);
    await search(page, "notebook", sourceRef);
    await page.getByText("No matching memories.", { exact: true }).waitFor();
    releaseMetadata.finish();
    await bounded(metadataDelivered.result, "delivery of superseded metadata response");
    await page.unroute(mask, holdMetadata);
    assert.equal(await matching(page, original).count(), 0);
    await metadataValue.fill("");
    await search(page, "notebook", sourceRef);
    await matching(page, original).waitFor();
    const afterMetadataTransfer = await browserRequest(page, { path: metadataRecordPath, method: "GET" });
    assert.equal(afterMetadataTransfer.status, 200);
    assert.ok(isDeepStrictEqual(afterMetadataTransfer.data, beforeMetadataTransfer.data),
      "metadata transfer recovery must preserve the persisted record");
    console.log("Metadata transfer guard verified: Chromium blocked multiline paste, drop and direct submit, then recalled the unchanged empty-value record.");
    await metadataToggle.uncheck();
    await page.getByText("Metadata filter submitted", { exact: true }).waitFor();
    const clearedMetadata = page.waitForRequest((request) => request.url().endsWith("/v1/memories/search") &&
      request.method() === "POST" && !Object.hasOwn(request.postDataJSON(), "metadata_equals"));
    await search(page, "notebook", "");
    assert.equal((await clearedMetadata).postDataJSON().query, "notebook");
    await matching(page, original).waitFor();
    assert.equal(await page.getByText("Metadata filter submitted", { exact: true }).count(), 0);
    assertFailure(await browserRequest(page, { path: hosted + "/search", method: "POST", appendCsrf: true,
      body: { query: "notebook", metadata_equals: { key: browserMetadataKey, value: true } } }), 400, "validation_error");

    const recall = page.getByRole("region", { name: "Recall memories" });
    const explain = recall.getByRole("checkbox", { name: "Explain matches" });
    const reason = recall.getByRole("note", { name: "Search explanation" });
    assert.equal(await explain.isChecked(), false);
    assert.equal(await reason.count(), 0);
    await explain.check();
    const announced = page.waitForResponse((reply) => new URL(reply.url()).pathname === hosted + "/search" &&
      reply.request().postDataJSON()?.explain === true);
    await search(page, "notebook", sourceRef);
    const explainedResult = await announced;
    assert.equal(explainedResult.status(), 200);
    const { items: explainedItems, explanation } = await explainedResult.json();
    assert.deepEqual(explainedItems.map((item) => item.id), [id]);
    assert.deepEqual(explanation, { mode: "lexical", matched_on: "live_text", source_filter_applied: true });
    await reason.waitFor();
    assert.equal((await reason.textContent()).trim(), "Lexical search checks live memory text. Exact source filter applied.");
    await search(page, "notebook", "");
    await matching(page, original).waitFor();
    assert.equal((await reason.textContent()).trim(), "Lexical search checks live memory text.");
    await search(page, "!!!", "");
    await recall.getByText("No matching memories.", { exact: true }).waitFor();
    assert.equal((await reason.textContent()).trim(), "Lexical search checks live memory text.");
    await explain.uncheck();
    await search(page, "notebook", "");
    await matching(page, original).waitFor();
    assert.equal(await reason.count(), 0);
    await explain.check();

    const captured = latch();
    const release = latch();
    const delivered = latch();
    releases.push(release.finish);
    let held = false;
    const holdRoute = async (route) => {
      if (held) return route.continue();
      held = true;
      try {
        const actual = await route.fetch();
        const data = await actual.json();
        captured.finish(actual.ok() && data.items.some((item) => item.id === id) &&
          data.explanation?.matched_on === "live_text" && data.explanation.source_filter_applied === false);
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
    assert.equal(await explain.isChecked(), false);
    await search(page, "notebook");
    await page.getByText("No matching memories.", { exact: true }).waitFor();
    assert.equal(await reason.count(), 0);
    console.log("E06 verified: Chromium showed only opt-in explanations from the current scoped search.");
    assert.equal(await page.getByText(original, { exact: true }).count(), 0);
    assert.equal(await page.getByText(id, { exact: true }).count(), 0);
    assert.equal(await page.getByText(sourceRef, { exact: true }).count(), 0);
    await search(page, "notebook", sourceRef);
    await page.getByText("No matching memories.", { exact: true }).waitFor();
    assert.equal(await matching(page, original).count(), 0);
    assertFailure(await browserRequest(page, { path: hosted + "/search", method: "POST", appendCsrf: true,
      body: { user_id: "demo-mira", query: "notebook", source_ref: sourceRef } }), 403, "scope_mismatch");
    await dateField.fill(today);
    await search(page, "notebook", sourceRef);
    await page.getByText(`Creation filter: ${today} UTC`, { exact: true }).waitFor();
    await page.getByText("No matching memories.", { exact: true }).waitFor();
    assertFailure(await browserRequest(page, { path: hosted + "/search", method: "POST", appendCsrf: true,
      body: { user_id: "demo-mira", query: "notebook", source_ref: sourceRef, created_from: midnight } }), 403, "scope_mismatch");
    console.log("E09 verified: Chromium submitted, superseded and cleared a UTC creation date through the scoped BFF.");
    await metadataToggle.check();
    await page.getByLabel("Metadata key", { exact: true }).fill(browserMetadataKey);
    const scopedMetadata = page.waitForResponse((reply) => new URL(reply.url()).pathname === hosted + "/search" &&
      reply.request().postDataJSON()?.metadata_equals?.key === browserMetadataKey);
    await search(page, "notebook", sourceRef);
    const scopedMetadataReply = await scopedMetadata;
    assert.equal(scopedMetadataReply.status(), 200);
    assert.deepEqual(await scopedMetadataReply.json(), { items: [] });
    assertFailure(await browserRequest(page, { path: hosted + "/search", method: "POST", appendCsrf: true,
      body: { user_id: "demo-mira", query: "notebook", metadata_equals: { key: browserMetadataKey, value: "" } } }), 403, "scope_mismatch");
    console.log("E11 verified: Chromium submitted, superseded and cleared exact metadata through the scoped BFF.");

    console.log("E04 verified: Chromium changed and cleared the source filter through the BFF and kept session scope.");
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
    await exerciseHeldDetailSwitch(renewed, origin, id);
    await renewed.getByRole("button", { name: "Switch to Mira" }).click();
    await renewed.getByText("Signed in as Mira", { exact: false }).waitFor();
    await search(renewed, "notebook");
    assert.equal(await inspect(renewed, original), id);

    const renewedRecall = renewed.getByRole("region", { name: "Recall memories" });
    await renewedRecall.getByRole("checkbox", { name: "Explain matches" }).check();
    const submitRecall = async () => {
      const [reply] = await Promise.all([
        renewed.waitForResponse((response) => response.url() === origin + hosted + "/search" &&
          response.request().method() === "POST"),
        renewedRecall.getByRole("button", { name: "Search", exact: true }).click(),
      ]);
      assert.ok(isDeepStrictEqual(reply.request().postDataJSON(), { user_id: "demo-mira", query: "notebook", explain: true }),
        "recall recovery must send the same scoped explained search");
      return reply;
    };

    await stopMemory();
    const searchRefusal = await submitRecall();
    assert.equal(searchRefusal.status(), 503);
    const searchRequestId = searchRefusal.headers()["x-request-id"];
    assert.match(searchRequestId, uuid);
    const recallAlert = renewedRecall.getByRole("alert");
    await recallAlert.getByText("Memory is unavailable. Retry this read when the service is ready.", { exact: true }).waitFor();
    await recallAlert.getByText("Request " + searchRequestId, { exact: true }).waitFor();
    assert.equal(await matching(renewed, original).count(), 0);
    await renewed.getByRole("button", { name: "Refresh memories" }).click();
    const storedRegion = renewed.getByRole("region", { name: "Stored memories" });
    await storedRegion.getByText("Memory is unavailable. Retry this read when the service is ready.", { exact: true }).waitFor();
    await renewed.getByLabel("Edit memory text").fill("Synthetic edit while unavailable");
    await renewed.getByRole("button", { name: "Save changes" }).click();
    await renewed.getByText("The write could not be confirmed. Recall the record before retrying.").waitFor();
    await renewed.getByRole("region", { name: "Memory details" }).getByRole("paragraph").filter({ hasText: original }).waitFor();
    await startMemory();
    assert.equal((await submitRecall()).status(), 200);
    await recallAlert.waitFor({ state: "hidden" });
    await matching(renewed, original).waitFor();
    await renewedRecall.getByRole("note", { name: "Search explanation" }).waitFor();
    const recalledRecord = await browserRequest(renewed, { path: hosted + "/" + id + "?user_id=demo-mira", method: "GET" });
    assert.equal(recalledRecord.status, 200);
    assert.equal(recalledRecord.data.id, id);
    assert.ok(recalledRecord.data.text === original, "read recovery left the original persisted text intact");
    console.log("Search recovery verified: Chromium showed the correlated refusal and recalled the original persisted record with an explanation after explicit retry.");
    const refresh = renewed.getByRole("button", { name: "Refresh memories" });
    const retry = renewed.getByRole("button", { name: "Retry reading memories" });
    await refresh.focus();
    await renewed.keyboard.press("Tab");
    await assertKeyboardFocus(retry, "Retry reading memories");
    const retryReply = renewed.waitForResponse((response) => new URL(response.url()).pathname === hosted &&
      response.request().method() === "GET");
    await renewed.keyboard.press("Enter");
    assert.equal((await retryReply).status(), 200);
    await retry.waitFor({ state: "hidden" });
    await assertKeyboardFocus(refresh, "Refresh memories after Retry");
    await storedRegion.getByRole("button", { name: original, exact: true }).waitFor();
    const sameScope = await openPage(origin);
    try {
      await exerciseSameScopeListRefresh(sameScope.page, origin, id);
      await cleanPage(sameScope.page, sameScope.context);
    } finally {
      await sameScope.context.close();
    }
    const competingText = "A separate editor adjusted the café notebook.";
    const nextCompetingText = "The other editor checked the latest café notebook.";
    await renewed.getByLabel("Edit memory text").fill(updated);
    const retainDraft = renewed.getByRole("checkbox", { name: "Keep the current text and metadata as the previous version" });
    await retainDraft.check();
    const secondEditor = await openPage(origin);
    await signIn(secondEditor.page, "Mira");
    await search(secondEditor.page, "notebook");
    assert.equal(await inspect(secondEditor.page, original), id);
    assert.ok((await browserRequest(secondEditor.page, { path: `${hosted}/${id}?user_id=demo-mira` })).data?.id === id,
      "a separate session can read the persisted record after Retry");
    let historyRequests = 0;
    secondEditor.page.on("request", (entry) => {
      if (entry.method() === "GET" && new URL(entry.url()).pathname.endsWith("/previous")) historyRequests += 1;
    });
    const keepVersion = secondEditor.page.getByRole("checkbox", { name: "Keep the current text and metadata as the previous version" });
    async function editFromOtherPage(text, retain = false) {
      assert.equal(await keepVersion.isChecked(), false);
      if (retain) await keepVersion.check();
      await secondEditor.page.getByLabel("Edit memory text").fill(text);
      await secondEditor.page.getByRole("button", { name: "Save changes" }).click();
      await secondEditor.page.locator(".record-text").filter({ hasText: text }).waitFor();
      await secondEditor.page.getByText("Memory updated.", { exact: true }).waitFor();
    }
    const saveChanges = renewed.getByRole("button", { name: "Save changes" });
    const assertStoredText = async (text) =>
      assert.equal((await browserRequest(renewed, { path: `${hosted}/${id}?user_id=demo-mira`, method: "GET" })).data.text, text);
    async function assertStaleDraft(latest) {
      const staleResponse = renewed.waitForResponse((response) =>
        response.request().method() === "PATCH" && response.url().includes(`${hosted}/${id}`));
      await saveChanges.click();
      const staleReply = await staleResponse;
      assertFailure({ status: staleReply.status(), id: staleReply.headers()["x-request-id"], data: await staleReply.json() },
        409, "revision_conflict");
      await renewed.getByText("This memory changed. Review the latest text before saving your draft.", { exact: true }).waitFor();
      assert.equal(await renewed.getByLabel("Edit memory text").inputValue(), updated);
      assert.equal(await saveChanges.isDisabled(), true);
      await assertStoredText(latest);
    }
    async function assertReviewed(latest) {
      await renewed.locator(".record-text").filter({ hasText: latest }).waitFor();
      await renewed.getByText("Latest memory loaded. Your edit draft is intact.", { exact: true }).waitFor();
      assert.equal(await renewed.getByLabel("Edit memory text").inputValue(), updated);
      await assertStoredText(latest);
    }
    await editFromOtherPage(competingText, true);
    const showPrevious = secondEditor.page.getByRole("button", { name: "Show previous version" });
    const previousPanel = secondEditor.page.getByRole("region", { name: "Previous version" });
    assert.equal(historyRequests, 0);
    assert.equal(await previousPanel.count(), 0);
    await showPrevious.click();
    await previousPanel.getByText(original, { exact: true }).waitFor();
    assert.equal(await previousPanel.locator("strong").count(), 0);
    assert.ok((await previousPanel.getByLabel("Previous metadata").textContent()).includes("MixedCase"));
    assert.equal(historyRequests, 1);
    await assertStaleDraft(competingText);
    await renewed.getByRole("region", { name: "Stored memories" }).getByRole("button", { name: original, exact: true }).click();
    await assertReviewed(competingText);
    assert.equal(await retainDraft.isChecked(), false);
    await retainDraft.check();
    await editFromOtherPage(nextCompetingText);
    assert.equal(await previousPanel.count(), 0);
    assert.equal(historyRequests, 1);
    await showPrevious.click();
    await previousPanel.getByText("No previous version retained.", { exact: true }).waitFor();
    assert.equal(historyRequests, 2);
    await secondEditor.page.getByRole("button", { name: "Switch to Riley" }).click();
    await secondEditor.page.getByText("Signed in as Riley", { exact: false }).waitFor();
    assert.equal(await previousPanel.count(), 0);
    assertFailure(await browserRequest(secondEditor.page, {
      path: `${hosted}/${id}/previous?user_id=demo-riley`, method: "GET",
    }), 404, "not_found");
    await assertStaleDraft(nextCompetingText);
    await renewed.getByRole("button", { name: "Review latest" }).click();
    await assertReviewed(nextCompetingText);
    assert.equal(await retainDraft.isChecked(), false);
    await cleanPage(secondEditor.page, secondEditor.context);
    await saveChanges.click();
    await renewed.getByText("Memory updated.", { exact: true }).waitFor();
    const afterReview = await browserRequest(renewed, { path: `${hosted}/${id}/previous?user_id=demo-mira`, method: "GET" });
    assert.equal(afterReview.status, 200);
    assert.equal(afterReview.data.previous, null);
    await search(renewed, "notebook");
    await renewed.getByText("No matching memories.", { exact: true }).waitFor();
    await search(renewed, "outlines");
    assert.equal(await inspect(renewed, updated), id);
    assert.equal(await renewed.getByText(sourceRef, { exact: true }).count(), 1);

    const guardedRecordPath = `${hosted}/${id}?user_id=demo-mira`;
    const guardedPreviousPath = `${hosted}/${id}/previous?user_id=demo-mira`;
    const readGuardedState = async (page) => {
      const current = await browserRequest(page, { path: guardedRecordPath, method: "GET" });
      const history = await browserRequest(page, { path: guardedPreviousPath, method: "GET" });
      assert.equal(current.status, 200);
      assert.equal(history.status, 200);
      assert.equal(current.data.id, id);
      assert.ok(current.data.text === updated, "scoped record must retain the saved text");
      assert.match(current.data.revision, uuid);
      assert.equal(history.data.current_revision, current.data.revision);
      assert.ok(history.data.previous === null, "scoped history must remain empty");
      return { current: current.data, history: history.data };
    };
    const beforeGuardedExpiry = await readGuardedState(renewed);
    const editSession = await openPage(origin);
    const expiredEditor = editSession.page;
    const guardedEditDraft = "Synthetic refused guarded edit draft";
    const guardedEditField = expiredEditor.getByLabel("Edit memory text", { exact: true });
    const guardedRetention = expiredEditor.getByRole("checkbox", { name: "Keep the current text and metadata as the previous version" });
    let guardedAttempts = 0;
    expiredEditor.on("request", (request) => {
      if (request.url() === origin + guardedRecordPath && request.method() === "PATCH") guardedAttempts += 1;
    });
    await signIn(expiredEditor, "Mira");
    await search(expiredEditor, "outlines");
    assert.equal(await inspect(expiredEditor, updated), id);
    await guardedEditField.fill(guardedEditDraft);
    await guardedRetention.check();
    assert.equal(guardedAttempts, 0, "preparing the edit must not send a PATCH");

    const searchSession = await openPage(origin);
    const searchPage = searchSession.page;
    const recallPanel = searchPage.getByRole("region", { name: "Recall memories" });
    const draftField = searchPage.getByLabel("Memory text", { exact: true });
    const searchExplanation = recallPanel.getByRole("note", { name: "Search explanation" });
    await signIn(searchPage, "Mira");
    await recallPanel.getByRole("checkbox", { name: "Explain matches" }).check();
    await search(searchPage, "outlines");
    await matching(searchPage, updated).waitFor();
    await searchExplanation.waitFor();
    await draftField.fill("Synthetic unsaved recall expiry draft");

    const previousHost = host.pid;
    await stop(host);
    await probeProxyOutage(origin, id);
    host = await startHost(bffPort, origin);
    assert.notEqual(host.pid, previousHost);
    async function expectExpiredRequest(page, url, dispatch) {
      const expiry = latch();
      const observeExpiry = async (route) => {
        try {
          const response = await route.fetch({ maxRedirects: 0, timeout: 5_000 });
          let reply;
          try {
            // Capture the live BFF reply before the browser handles expiry and unmounts.
            const request = route.request();
            reply = { method: request.method(), body: request.postDataJSON(), status: response.status(),
              id: response.headers()["x-request-id"], data: await response.json() };
            await route.fulfill({ response });
          } finally {
            await response.dispose();
          }
          expiry.finish(reply);
        } catch {
          await route.abort().catch(() => {});
          expiry.finish(undefined);
        }
      };
      await page.route(url, observeExpiry, { times: 1 });
      try {
        await dispatch();
        const reply = await bounded(expiry.result, "the expired scoped response");
        assert.ok(reply, "could not observe and forward the real session expiry response");
        assertFailure(reply, 401, "session_required");
        await page.getByText("Your demo session ended. Select an identity to continue.").waitFor();
        assert.equal(await page.getByRole("region", { name: "Stored memories" }).count(), 0);
        return reply;
      } finally {
        await page.unroute(url, observeExpiry);
      }
    }
    const expiredList = await expectExpiredRequest(renewed, origin + hosted + "?user_id=demo-mira",
      () => renewed.getByRole("button", { name: "Refresh memories" }).click());
    assert.equal(expiredList.method, "GET");
    await signIn(renewed, "Mira");
    await search(renewed, "outlines");
    assert.equal(await inspect(renewed, updated), id);
    assert.equal(await renewed.getByText(sourceRef, { exact: true }).count(), 1);
    console.log("Session expiry verified: Chromium cleared the workspace after a correlated list refusal and recovered the original record after sign-in.");
    const refreshExpiry = await openPage(origin);
    try {
      await exerciseExpiredSessionRefresh(refreshExpiry.page, renewed, origin, id, expectExpiredRequest);
      await cleanPage(refreshExpiry.page, refreshExpiry.context);
    } finally {
      await refreshExpiry.context.close();
    }
    const expiredSearch = await expectExpiredRequest(searchPage, origin + hosted + "/search",
      () => recallPanel.getByRole("button", { name: "Search", exact: true }).click());
    assert.equal(expiredSearch.method, "POST");
    assert.ok(isDeepStrictEqual(expiredSearch.body, { user_id: "demo-mira", query: "outlines", explain: true }),
      "session expiry must come from the current scoped recall");
    assert.equal(await recallPanel.count(), 0);
    assert.equal(await draftField.count(), 0);
    await signIn(searchPage, "Mira");
    await draftField.waitFor();
    assert.equal(await draftField.inputValue(), "");
    assert.equal(await recallPanel.getByLabel("Search text", { exact: true }).inputValue(), "");
    assert.equal(await searchExplanation.count(), 0);
    await search(searchPage, "outlines");
    assert.equal(await inspect(searchPage, updated), id);
    await cleanPage(searchPage, searchSession.context);
    await searchSession.context.close();
    console.log("Recall session expiry verified: Chromium cleared the workspace after a correlated search refusal and read the original stored record after sign-in.");
    const expiredEdit = await expectExpiredRequest(expiredEditor, origin + guardedRecordPath,
      () => expiredEditor.getByRole("button", { name: "Save changes", exact: true }).click());
    assert.equal(expiredEdit.method, "PATCH");
    assert.ok(isDeepStrictEqual(expiredEdit.body, {
      text: guardedEditDraft, if_revision: beforeGuardedExpiry.current.revision, retain_previous: true,
    }), "the refused edit must carry the original revision and explicit retention");
    assert.equal(await guardedEditField.count(), 0);
    assert.equal(guardedAttempts, 1, "the expired session must send one guarded edit");
    const afterGuardedExpiry = await readGuardedState(renewed);
    assert.ok(isDeepStrictEqual(afterGuardedExpiry, beforeGuardedExpiry),
      "the guarded refusal must preserve the exact persisted record and history");
    await signIn(expiredEditor, "Mira");
    await search(expiredEditor, "outlines");
    assert.equal(await inspect(expiredEditor, updated), id);
    assert.ok(await guardedEditField.inputValue() === updated, "the renewed editor must open with the saved text");
    assert.equal(await guardedRetention.isChecked(), false);
    assert.equal(guardedAttempts, 1, "signing in again must not retry the guarded edit");
    await cleanPage(expiredEditor, editSession.context);
    await editSession.context.close();
    console.log("Guarded edit session expiry verified: Chromium cleared the refused edit draft and reloaded the same stored record. The scoped record and history were unchanged.");
    const deletionReader = await openPage(origin);
    await signIn(deletionReader.page, "Mira");
    await renewed.bringToFront();
    const remove = renewed.getByRole("button", { name: "Delete memory", exact: true });
    const keep = renewed.getByRole("button", { name: "Keep memory", exact: true });
    const confirmDelete = renewed.getByRole("button", { name: "Confirm deletion", exact: true });
    const deletionPath = `${hosted}/${id}`;
    const pendingDelete = latch();
    const releaseDelete = latch();
    releases.push(releaseDelete.finish);
    let deleteRequests = 0;
    const deleteRoute = async (route) => {
      if (route.request().method() === "DELETE") {
        deleteRequests += 1;
        pendingDelete.finish();
        await releaseDelete.result;
      }
      await route.continue();
    };
    const deleteMask = "**" + deletionPath + "?*";
    await renewed.route(deleteMask, deleteRoute);
    await remove.focus();
    await renewed.keyboard.press("Enter");
    await keep.waitFor();
    await assertKeyboardFocus(keep, "Keep memory when confirmation opens");
    await renewed.keyboard.press("Space");
    await keep.waitFor({ state: "hidden" });
    await assertKeyboardFocus(remove, "Delete memory after Keep");
    assert.equal(deleteRequests, 0);
    const persistedBeforeDelete = await browserRequest(deletionReader.page, {
      path: deletionPath + "?user_id=demo-mira", method: "GET",
    });
    assert.equal(persistedBeforeDelete.status, 200);
    assert.ok(persistedBeforeDelete.data.text === updated, "Keep preserves the persisted text");

    await renewed.keyboard.press("Enter");
    await assertKeyboardFocus(keep, "Keep memory when confirmation reopens");
    await renewed.keyboard.press("Tab");
    await assertKeyboardFocus(confirmDelete, "Confirm deletion");
    await renewed.keyboard.press("Enter");
    await bounded(pendingDelete.result, "the staged deletion request");
    assert.equal(await confirmDelete.getAttribute("aria-disabled"), "true");
    await assertKeyboardFocus(confirmDelete, "Confirm deletion while pending");
    assert.equal(await confirmDelete.evaluate((control) => getComputedStyle(control).backgroundColor), "rgb(238, 241, 245)",
      "pending confirmation is visibly disabled");
    await renewed.keyboard.press("Shift+Tab");
    await assertKeyboardFocus(keep, "Keep while deletion is pending");
    await renewed.keyboard.press("Space");
    assert.equal(await keep.count(), 1, "Keep cannot dismiss a pending delete");
    await renewed.keyboard.press("Tab");
    await renewed.keyboard.press("Enter");
    releaseDelete.finish();
    await renewed.getByText("Memory deleted.", { exact: true }).waitFor();
    assert.equal(deleteRequests, 1, "repeated confirmation cannot send another delete");
    await renewed.unroute(deleteMask, deleteRoute);
    await assertKeyboardFocus(refresh, "Refresh memories after deletion");
    assert.equal(await renewed.getByText(sourceRef, { exact: true }).count(), 0);
    await renewed.getByText("No matching memories.", { exact: true }).waitFor();
    assertFailure(await browserRequest(deletionReader.page, {
      path: deletionPath + "?user_id=demo-mira", method: "GET",
    }), 404, "not_found");
    await cleanPage(deletionReader.page, deletionReader.context);
    await deletionReader.context.close();
    await cleanPage(renewed, fresh.context);
    report("fresh-session recall, read/write outage recovery, service and host restart persistence, edit and confirmed delete");
    console.log("E02 verified: two Chromium editors preserved the stale draft until explicit review and resubmission.");
    console.log("E03 verified: Chromium retained and disclosed previous content through explicit scoped actions.");

    const contextDemo = await openPage(origin);
    const contextEditor = await openPage(origin);
    await exerciseContextAssembly(contextDemo.page, contextEditor.page, { stopMemory, startMemory, releases, openPage });
    await cleanPage(contextDemo.page, contextDemo.context);
    await contextDemo.context.close();
    await contextEditor.context.close();

    const recoveryDemo = await openPage(origin);
    const recoveryEditor = await openPage(origin);
    const recoveryPrivate = await exercisePreviousDraft(recoveryDemo.page, recoveryEditor.page, releases);
    await cleanPage(recoveryDemo.page, recoveryDemo.context);
    await recoveryDemo.context.close();
    await recoveryEditor.context.close();

    const examplePort = await localPort();
    const exampleHost = await localPort();
    const exampleOrigin = `http://127.0.0.1:${examplePort}`;
    const runningExampleHost = await startHost(exampleHost, exampleOrigin);
    await startWeb("examples/react", exampleHost, examplePort);
    await fixture.assertBundle("examples/react/web-dist");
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
    await expectAppHeading(example.page, "LucidLLM Memory React example");
    assert.equal(await example.page.title(), "LucidLLM Memory React example");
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

    await fixture.assertRequests();
    const retained = logs.join("");
    assert.equal(retained.split("The local demo host is unavailable.").length - 1, 2);
    for (const value of [...privateValues, ...recoveryPrivate, createKey, original, updated, competingText, nextCompetingText, sourceRef, midnight, browserMetadataKey, browserMetadataMismatch, exampleText, outageCursor, "demo-mira", id, exampleId]) {
      assert.ok(!retained.includes(value), "server or frontend diagnostics exposed private fixture data");
    }
    report("browser bundle, network, visible storage and host logs held their credential and data boundaries");
    console.log("E01 verified: Chromium created and displayed the scoped source reference through the real BFF.");
  } finally {
    for (const release of releases) release();
    await fixture.close();
  }
}
