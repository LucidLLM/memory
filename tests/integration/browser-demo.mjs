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

async function exerciseContextAssembly(page, editor, { stopMemory, startMemory, releases }) {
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
  page.on("request", (entry) => {
    const url = new URL(entry.url());
    if (entry.method() === "GET" && records.some((id) => url.pathname === `${hosted}/${id}`)) {
      awaitsRead.push({ id: url.pathname.split("/").at(-1), user: url.searchParams.get("user_id") });
    }
  });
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
  await detail.getByRole("button", { name: "Review latest" }).click();
  await detail.locator("p.record-text").filter({ hasText: newText }).waitFor();
  assert.equal(await draft.inputValue(), conflictDraft);
  assert.equal(await include.isChecked(), false);
  await include.check();
  await assemble.click();
  await assertPreview([1, 3, 0], [newText, ...texts.slice(1)]);

  const deleted = await browserRequest(editor, { path: pathFor(1), method: "DELETE", appendCsrf: true });
  assert.equal(deleted.status, 204);
  await assemble.click();
  await missing.waitFor();
  assert.equal(await preview.count(), 0);

  await inspectRecord(3);
  const deletedForHistory = await browserRequest(editor, { path: pathFor(3), method: "DELETE", appendCsrf: true });
  assert.equal(deletedForHistory.status, 204);
  await detail.getByRole("button", { name: "Show previous version" }).click();
  await page.getByText("This record is unavailable for the current session.", { exact: true }).waitFor();
  assert.equal(await include.isDisabled(), true);
  await remove(1);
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

  await inspectRecord(2);
  const ownText = "Locally revised context fact.";
  await draft.fill(ownText);
  await detail.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Memory updated.", { exact: true }).waitFor();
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
  for (const value of [...records, ...texts, newText, ownText, conflictDraft, contextSource, contextMetadata]) assert.ok(!storage.includes(value));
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

async function exercisePreviousDraft(page, editor, releases) {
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
    await show.click();
    await history.locator(".previous-text").waitFor();
    assert.equal(await history.locator(".previous-text").textContent(), entry.previous);
    assert.equal(await history.locator("em").count(), 0);
    await use.waitFor();
  }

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
  const readsBeforeUse = previousReads.length;
  await use.focus();
  await page.keyboard.press("Enter");
  await page.getByText("Previous text is in your draft. Save changes to update the memory.", { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), entry.previous);
  assert.equal(await draft.evaluate((input) => document.activeElement === input), true);
  assert.equal(await retain.isChecked(), false);
  assert.equal(writes.length, 0);
  assert.deepEqual(previousReads.slice(readsBeforeUse), [entry.path + "/previous"]);
  assert.deepEqual(await read(page, entry), entry.record);
  assert.equal(await selected.isChecked(), true);
  assert.equal(await assembled.getByText(entry.current, { exact: true }).count(), 1);
  assert.equal(await assembled.getByText(entry.previous, { exact: true }).count(), 0);

  const competing = await revise(entry, entry.record.revision, entry.term + " competing text.", otherMetadata);
  await save.click();
  await page.getByText("This memory changed. Review the latest text before saving your draft.", { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), entry.previous);
  assert.equal(await save.isDisabled(), true);
  assert.deepEqual(writes, [{ method: "PATCH", path: entry.path, body: { text: entry.previous, if_revision: entry.record.revision } }]);
  assert.deepEqual(await read(page, entry), competing);
  await detail.getByRole("button", { name: "Review latest" }).click();
  await page.getByText("Latest memory loaded. Your edit draft is intact.", { exact: true }).waitFor();
  assert.equal(await savedText.textContent(), competing.text);
  assert.equal(await draft.inputValue(), entry.previous);
  assert.equal(await retain.isChecked(), false);
  await save.click();
  await page.getByText("Memory updated.", { exact: true }).waitFor();
  assert.deepEqual(writes[1], { method: "PATCH", path: entry.path, body: { text: entry.previous, if_revision: competing.revision } });
  assert.equal(writes.length, 2);
  const recovered = await read(page, entry);
  assert.equal(recovered.text, entry.previous);
  assert.equal(recovered.source_ref, source);
  assert.deepEqual(recovered.metadata, otherMetadata);
  assert.notEqual(recovered.revision, competing.revision);
  privateValues.push(recovered.revision);
  assert.equal(await assembled.count(), 0);
  await show.click();
  await history.getByText("No previous version retained.", { exact: true }).waitFor();
  assert.equal(await use.count(), 0);
  console.log("E12 verified: Chromium seeded a reviewed previous text draft without writing, then saved only text with a current revision.");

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
    const sourceField = page.getByLabel("Source reference (optional)", { exact: true });
    await sourceField.fill(sourceRef);
    await page.getByText("Optional metadata", { exact: true }).click();
    await page.getByLabel("Metadata JSON").fill(JSON.stringify({ MixedCase: { Valid: true }, [browserMetadataKey]: "" }));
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
    assert.equal(await sourceField.evaluate((input) => input.readOnly), true);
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
    await page.getByLabel("Metadata key", { exact: true }).fill(browserMetadataKey);
    const metadataValue = page.getByLabel("Metadata value (empty matches an empty string)", { exact: true });
    assert.equal(await metadataValue.inputValue(), "");
    assert.equal(await metadataValue.evaluate((input) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "first line\r\nsecond line");
      const paste = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
      input.dispatchEvent(paste);
      return paste.defaultPrevented;
    }), true);
    await page.getByRole("alert").filter({ hasText: "Enter the metadata key and value on a single line." }).waitFor();
    assert.equal(await metadataValue.inputValue(), "");
    assert.equal(await page.getByRole("button", { name: "Search", exact: true }).isDisabled(), true);
    await metadataValue.fill("ready");
    await metadataValue.fill("");
    assert.equal(await page.getByRole("button", { name: "Search", exact: true }).isEnabled(), true);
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
    await page.route(mask, holdMetadata);
    await search(page, "notebook", sourceRef);
    assert.equal(await bounded(metadataCaptured.result, "genuine empty metadata value response"), true);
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
    const competingText = "A separate editor adjusted the café notebook.";
    const nextCompetingText = "The other editor checked the latest café notebook.";
    await renewed.getByLabel("Edit memory text").fill(updated);
    const retainDraft = renewed.getByRole("checkbox", { name: "Keep the current text and metadata as the previous version" });
    await retainDraft.check();
    const secondEditor = await openPage(origin);
    await signIn(secondEditor.page, "Mira");
    await search(secondEditor.page, "notebook");
    assert.equal(await inspect(secondEditor.page, original), id);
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
    assert.equal(await renewed.getByText(sourceRef, { exact: true }).count(), 1);
    await renewed.getByRole("button", { name: "Delete memory", exact: true }).focus();
    await renewed.keyboard.press("Enter");
    await renewed.getByRole("button", { name: "Confirm deletion", exact: true }).focus();
    await renewed.keyboard.press("Enter");
    await renewed.getByText("Memory deleted.", { exact: true }).waitFor();
    assert.equal(await renewed.getByText(sourceRef, { exact: true }).count(), 0);
    await renewed.getByText("No matching memories.", { exact: true }).waitFor();
    assertFailure(await browserRequest(renewed, { path: `${hosted}/${id}?user_id=demo-mira`, method: "GET" }), 404, "not_found");
    await cleanPage(renewed, fresh.context);
    report("fresh-session recall, read/write outage recovery, service and host restart persistence, edit and confirmed delete");
    console.log("E02 verified: two Chromium editors preserved the stale draft until explicit review and resubmission.");
    console.log("E03 verified: Chromium retained and disclosed previous content through explicit scoped actions.");

    const contextDemo = await openPage(origin);
    const contextEditor = await openPage(origin);
    await exerciseContextAssembly(contextDemo.page, contextEditor.page, { stopMemory, startMemory, releases });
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
    for (const value of [...privateValues, ...recoveryPrivate, original, updated, competingText, nextCompetingText, sourceRef, midnight, browserMetadataKey, browserMetadataMismatch, exampleText, outageCursor, "demo-mira", id, exampleId]) {
      assert.ok(!retained.includes(value), "server or frontend diagnostics exposed private fixture data");
    }
    report("browser bundle, network, visible storage and host logs held their credential and data boundaries");
    console.log("E01 verified: Chromium created and displayed the scoped source reference through the real BFF.");
  } finally {
    for (const release of releases) release();
    try {
      await browser.close();
    } finally {
      for (const child of processes.reverse()) await stop(child);
    }
  }
}
