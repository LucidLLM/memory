import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { MemoryApiError } from "@lucidllm/memory/browser";
import { App, failure, memoryFailureCode, whenActive, whenRevisionChanges } from "../../demo/frontend/dist/app.js";

const sessionPath = "/api/demo/session";
const memoryPath = "/api/memory/v1/memories";
const scope = "demo-mira";
const csrf = "0".repeat(64);
const requestId = "af07bdcc-cb21-4aa7-8eb8-22066afb103c";
const id = "c5535b31-0a1f-4c5d-abfd-e15e879ed5a7";
const time = "2026-01-02T03:04:05.000Z";
const headers = { "X-Request-Id": requestId };
const draft = { text: "Synthetic dashboard draft", source_ref: "Fixture.dashboard", metadata: { category: "fixture" } };
const receipt = () => Response.json({ id, created_at: time }, { status: 201, headers });
const unavailable = () => Response.json({
  error: { code: "unavailable", request_id: requestId, message: "Private fixture diagnostic" },
}, { status: 503, headers });
const record = () => Response.json({ ...draft, id, user_id: scope, created_at: time, updated_at: time }, { headers });

async function mountDashboard(t, initialRecords = [], { holdInitialSession = false, abortInitialSession = false, assistant = false, preference, preferenceReview, preferenceDeletePreview, preferenceDeleteReview, preferenceConfirm } = {}) {
  let renderer;
  const requests = [];
  const dispatches = [];
  const responses = [];
  const addressed = new Map();
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input, "https://fixture.invalid");
    dispatches.push({ ...options, url: url.href });
    const addressedReply = addressed.get(url.href);
    if (!addressedReply && options.method === "GET" && url.pathname === sessionPath) {
      return Response.json({ session: { alias: "Mira", userId: scope, csrf, generation: "save-fixture", assistant, preference, preferenceReview, preferenceDeletePreview, preferenceDeleteReview, preferenceConfirm } });
    }
    if (!addressedReply && options.method === "GET" && url.pathname === memoryPath) {
      return Response.json({ items: initialRecords, next_cursor: null }, { headers });
    }
    const requestHeaders = new Headers(options.headers);
    requests.push({
      method: options.method, url: url.href, mode: options.mode, credentials: options.credentials,
      key: requestHeaders.get("Idempotency-Key"), csrf: requestHeaders.get("X-Memory-CSRF"),
      body: options.body === undefined ? undefined : JSON.parse(options.body),
    });
    const response = addressedReply ?? responses.shift();
    addressed.delete(url.href);
    assert.ok(response, "the dashboard only sends staged requests");
    if (!response.abortWithRequest) return response.promise;
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener("abort", abort, { once: true });
      if (options.signal.aborted) abort();
      void response.promise.then((reply) => {
        options.signal.removeEventListener("abort", abort);
        resolve(reply);
      });
    });
  });
  const staged = [];
  function stage(url, abortWithRequest = false) {
    const response = { ...Promise.withResolvers(), abortWithRequest };
    if (url === undefined) responses.push(response);
    else addressed.set(url, response);
    staged.push(response);
    return (value) => act(async () => { response.resolve(value); });
  }
  const initialSession = holdInitialSession ? stage("https://fixture.invalid" + sessionPath, abortInitialSession) : undefined;
  function unmountCurrent() {
    const current = renderer;
    renderer = undefined;
    current?.unmount();
  }
  t.after(async () => {
    await act(async () => {
      try {
        unmountCurrent();
      } finally {
        for (const response of staged) response.resolve(unavailable());
      }
    });
  });
  await act(async () => { renderer = create(createElement(App)); });
  const section = (name) => renderer.root.findByProps({ "aria-labelledby": name });
  const field = (id, panel = "remember") => section(panel).findByProps({ id });
  const button = (label) => renderer.root.findAllByType("button").find((item) => item.props.children === label);
  const submit = (name, count) => act(async () => {
    const handler = section(name).findByType("form").props.onSubmit;
    for (let i = 0; i < count; i += 1) handler({ preventDefault() {} });
  });
  return {
    requests,
    dispatches,
    stage,
    initialSession,
    unmount: () => act(async () => { unmountCurrent(); }),
    field,
    button,
    press: (label) => act(async () => { button(label).props.onClick(); }),
    set: (id, value, panel) => act(async () => { field(id, panel).props.onChange({ target: { value } }); }),
    submit: (count = 1) => submit("remember", count),
    submitEdit: (count = 1) => submit("details", count),
    submitSearch: () => submit("recall", 1),
    submitAssistant: (count = 1) => submit("assistant", count),
    assistant: () => section("assistant"),
    notice: () => renderer.root.findByProps({ role: "alert" }).findAllByType("p").map((p) => [p.props.children].flat().join("")),
    feedback: (message) => renderer.root.findAllByProps({ role: "status" }).some((item) => item.props.children === message),
    details: () => section("details"),
    context: () => section("context"),
    recall: () => section("recall"),
  };
}

test("dashboard preserves a committed draft and reuses its key after a failed confirmation read", async (t) => {
  const dashboard = await mountDashboard(t);
  const fields = [["memory-text", draft.text], ["memory-source", draft.source_ref], ["metadata", JSON.stringify(draft.metadata)]];
  await dashboard.press("Use sample text");
  for (const [field, value] of fields) await dashboard.set(field, value);
  assert.equal(dashboard.requests.length, 0, "preparing a draft sends no write");

  const committed = dashboard.stage();
  const confirmation = dashboard.stage();
  await dashboard.submit(2);
  assert.equal(dashboard.requests.length, 1, "duplicate submission cannot start a second pending create");
  const [first] = dashboard.requests;
  assert.match(first.key, /^[0-9a-f-]{36}$/);
  assert.deepEqual(first, {
    method: "POST", url: "https://fixture.invalid" + memoryPath, mode: "same-origin", credentials: "same-origin",
    key: first.key, csrf, body: { ...draft, user_id: scope },
  });
  await committed(receipt());
  assert.equal(dashboard.requests.length, 2);
  const detailRead = dashboard.requests[1];
  assert.equal(detailRead.method, "GET");
  assert.equal(detailRead.url, `https://fixture.invalid${memoryPath}/${id}?user_id=${scope}`);
  assert.equal(dashboard.button("Save memory").props.disabled, true);
  assert.equal(dashboard.button("Switch to Riley").props.disabled, true);
  assert.equal(dashboard.button("Sign out").props.disabled, true);
  const pendingConfirmation = dashboard.dispatches.at(-1).signal;
  const beforeDisabledSwitch = dashboard.dispatches.length;
  // A browser cannot click this disabled identity control.
  await dashboard.press("Switch to Riley");
  assert.equal(dashboard.dispatches.length, beforeDisabledSwitch, "The disabled identity handler must not dispatch during confirmation.");
  assert.equal(pendingConfirmation.aborted, false, "The disabled identity handler must preserve the in-flight confirmation.");
  for (const [field] of fields) assert.equal(dashboard.field(field).props.readOnly, true);
  assert.equal(dashboard.feedback("Memory saved."), false, "a create receipt alone is not a confirmed save");

  await confirmation(unavailable());
  assert.deepEqual(dashboard.notice(), [
    "The write could not be confirmed. Recall the record before retrying.",
    `Request ${requestId}`,
  ]);
  assert.equal(dashboard.button("Save memory").props.disabled, false);
  assert.equal(dashboard.button("Switch to Riley").props.disabled, false);
  for (const [field, value] of fields) {
    assert.equal(dashboard.field(field).props.value, value);
    assert.equal(dashboard.field(field).props.readOnly, false);
  }
  assert.equal(dashboard.feedback("Memory saved."), false);
  assert.equal(dashboard.requests.length, 2, "confirmation failure does not retry automatically");

  const replay = dashboard.stage();
  const recovered = dashboard.stage();
  await dashboard.submit();
  assert.equal(dashboard.requests[2]?.key, first.key, "an explicit retry reuses the original create key");
  assert.deepEqual(dashboard.requests[2], first);
  await replay(receipt());
  assert.deepEqual(dashboard.requests[3], detailRead);
  await recovered(record());
  assert.equal(dashboard.feedback("Memory saved."), true);
  assert.ok(dashboard.details().findAllByType("code").some((item) => item.props.children === id));
  assert.equal(dashboard.details().findByProps({ id: "edit-text" }).props.value, draft.text);
  for (const [field] of fields) assert.equal(dashboard.field(field).props.value, "");
  assert.equal(dashboard.requests.length, 4);
});

test("dashboard rejects malformed drafts and rotates the create key when the draft changes", async (t) => {
  const dashboard = await mountDashboard(t);
  await dashboard.set("memory-text", " ");
  await dashboard.submit();
  assert.deepEqual(dashboard.notice(), ["Enter memory text and a JSON object for optional metadata."]);
  await dashboard.set("memory-text", draft.text);
  for (const invalid of ["{", "null", "1", "[]"]) {
    await dashboard.set("metadata", invalid);
    await dashboard.submit();
    assert.deepEqual(dashboard.notice(), ["Enter memory text and a JSON object for optional metadata."]);
  }
  assert.equal(dashboard.requests.length, 0, "invalid drafts never reach the BFF");

  await dashboard.set("metadata", "");
  const variants = [
    [undefined, undefined, { text: draft.text, user_id: scope }],
    ["memory-text", "Synthetic changed draft", { text: "Synthetic changed draft", user_id: scope }],
    ["metadata", "{}", { text: "Synthetic changed draft", user_id: scope, metadata: {} }],
    ["memory-source", draft.source_ref, { text: "Synthetic changed draft", user_id: scope, metadata: {}, source_ref: draft.source_ref }],
  ];
  const keys = new Set();
  for (const [field, value, body] of variants) {
    if (field) await dashboard.set(field, value);
    const failure = dashboard.stage();
    await dashboard.submit();
    const request = dashboard.requests.at(-1);
    assert.equal(request.method, "POST");
    assert.deepEqual(request.body, body);
    assert.match(request.key, /^[0-9a-f-]{36}$/);
    assert.ok(!keys.has(request.key), "each changed payload gets a fresh create key");
    keys.add(request.key);
    await failure(unavailable());
  }
  assert.equal(dashboard.requests.length, variants.length);
});

test("dashboard keeps a retained edit draft through conflict and saves it with the reviewed revision", async (t) => {
  const revision = "132b9b9e-9e02-42a1-b595-b24c69f019a8";
  const reviewedRevision = "c37c0d24-1b11-4c8f-af56-25a57e4b6e72";
  const savedRevision = "6bb67d20-e57e-4813-927b-f2b7f4360138";
  const previous = {
    revision: "17135aec-e32e-4d7e-9427-d8dba64355f8",
    text: "Earlier synthetic text", metadata: { tag: "previous" }, updated_at: time,
  };
  const current = { ...draft, id, user_id: scope, created_at: time, updated_at: time, revision };
  const latest = { ...current, revision: reviewedRevision, text: "Competing synthetic edit", metadata: { tag: "latest" } };
  const dashboard = await mountDashboard(t, [current]);
  const endpoint = "https://fixture.invalid" + memoryPath + "/" + id;
  const query = "?user_id=" + scope;
  const read = { method: "GET", url: endpoint + query, mode: "same-origin", credentials: "same-origin", key: null,
    csrf: null, body: undefined };
  const historyRead = { ...read, url: endpoint + "/previous" + query };
  const patch = (body) => ({ ...read, method: "PATCH", csrf, body });
  const edit = () => dashboard.details().findByProps({ id: "edit-text" });
  const savedText = () => dashboard.details().findByProps({ className: "record-text" }).props.children;
  const retention = () => dashboard.details().findByType("form").findByType("input");
  const chooseRetention = () => act(async () => { retention().props.onChange({ target: { checked: true } }); });
  const previousVersion = () => Response.json({ current_revision: revision, previous }, { headers });

  const open = dashboard.stage();
  await dashboard.press(current.text);
  await open(Response.json(current, { headers }));
  assert.deepEqual(dashboard.requests, [read]);
  const show = dashboard.stage();
  await dashboard.press("Show previous version");
  await show(previousVersion());
  await chooseRetention();
  const reread = dashboard.stage();
  await dashboard.press("Use previous text in draft");
  await reread(previousVersion());
  assert.deepEqual(dashboard.requests, [read, historyRead, historyRead], "retained text only reads the current predecessor");
  assert.equal(edit().props.value, previous.text);
  assert.equal(savedText(), current.text);
  assert.equal(retention().props.checked, false);
  assert.equal(dashboard.feedback("Previous text is in your draft. Save changes to update the memory."), true);
  await dashboard.press(current.text);
  assert.equal(dashboard.requests.length, 3, "reopening the same result cannot replace a dirty draft");
  assert.equal(edit().props.value, previous.text);

  await chooseRetention();
  const stale = dashboard.stage();
  await dashboard.submitEdit(2);
  const stalePatch = patch({ text: previous.text, if_revision: revision, retain_previous: true });
  assert.deepEqual(dashboard.requests.slice(3), [stalePatch], "only one guarded PATCH is sent while Save is pending");
  assert.equal(edit().props.readOnly, true);
  assert.equal(dashboard.button("Save changes").props.disabled, true);
  await stale(Response.json({ error: { code: "revision_conflict", message: "Private fixture diagnostic", request_id: requestId } },
    { status: 409, headers }));
  assert.deepEqual(dashboard.notice(), [
    "This memory changed. Review the latest text before saving your draft.", `Request ${requestId}`,
  ]);
  assert.equal(dashboard.button("Save changes").props.disabled, true);
  assert.equal(edit().props.value, previous.text);
  assert.equal(savedText(), current.text);
  assert.equal(dashboard.feedback("Memory updated."), false);
  await dashboard.submitEdit();
  assert.deepEqual(dashboard.requests.slice(3), [stalePatch], "an unresolved conflict blocks another PATCH");

  const review = dashboard.stage();
  await dashboard.press("Review latest");
  await review(Response.json(latest, { headers }));
  assert.deepEqual(dashboard.requests.slice(3), [stalePatch, read], "Review latest only reads the same scoped record");
  assert.equal(edit().props.value, previous.text, "Review latest preserves the retained-text draft");
  assert.equal(savedText(), latest.text);
  assert.equal(retention().props.checked, false, "the changed revision clears the old retention choice");
  assert.equal(dashboard.button("Save changes").props.disabled, false);
  assert.equal(dashboard.feedback("Latest memory loaded. Your edit draft is intact."), true);

  const save = dashboard.stage();
  await dashboard.submitEdit();
  assert.deepEqual(dashboard.requests.slice(3), [stalePatch, read, patch({ text: previous.text, if_revision: reviewedRevision })],
    "the explicit retry uses the reviewed revision and sends only text");
  await save(Response.json({ ...latest, text: previous.text, revision: savedRevision }, { headers }));
  assert.equal(savedText(), previous.text);
  assert.equal(dashboard.feedback("Memory updated."), true);
  assert.deepEqual(dashboard.details().findAllByType("code").map((item) => item.props.children), [id, latest.source_ref]);
  assert.deepEqual(JSON.parse(dashboard.details().findByProps({ "aria-label": "Stored metadata" }).props.children), latest.metadata);
});

const rereadCurrent = { ...draft, id, user_id: scope, created_at: time, updated_at: time,
  revision: "132b9b9e-9e02-42a1-b595-b24c69f019a8" };
const rereadPrevious = {
  revision: "17135aec-e32e-4d7e-9427-d8dba64355f8", text: "Earlier synthetic reread text",
  metadata: { category: "earlier" }, updated_at: time,
};

test("dashboard shows empty history and protects a dirty draft from a retained copy", { timeout: 5_000 }, async (t) => {
  const dashboard = await mountDashboard(t, [rereadCurrent]);
  const detailGet = scopedRead(rereadCurrent);
  const historyGet = { ...detailGet,
    url: "https://fixture.invalid" + memoryPath + "/" + id + "/previous?user_id=" + scope };
  const history = () => dashboard.details().findByProps({ "aria-label": "Previous version" });
  const edit = () => dashboard.field("edit-text", "details").props.value;
  const copyLabel = "Use previous text in draft";
  const dirtyHint = "Save your draft or match the saved text before using previous text.";
  const showsDirtyHint = () => history().findAllByType("p").some(({ props }) => props.children === dirtyHint);
  async function showPrevious(previous) {
    const reply = dashboard.stage(historyGet.url);
    await dashboard.press("Show previous version");
    await reply(Response.json({ current_revision: rereadCurrent.revision, previous }, { headers }));
  }

  const detail = dashboard.stage(detailGet.url);
  await dashboard.press(rereadCurrent.text);
  await detail(Response.json(rereadCurrent, { headers }));
  await showPrevious(null);
  assert.ok(history().findAllByType("p").some(({ props }) => props.children === "No previous version retained."),
    "Empty retained history must use the empty state.");
  assert.equal(history().findAllByType("time").length, 0);
  assert.equal(dashboard.button(copyLabel), undefined);
  assert.equal(edit(), rereadCurrent.text);

  await showPrevious(rereadPrevious);
  assert.equal(history().findByProps({ className: "previous-text" }).props.children, rereadPrevious.text);
  assert.equal(dashboard.button(copyLabel).props.disabled, false);
  const dirty = "Synthetic unsaved revision";
  await dashboard.set("edit-text", dirty, "details");
  assert.equal(dashboard.button(copyLabel).props.disabled, true, "A dirty draft must disable copying retained text.");
  assert.equal(showsDirtyHint(), true);
  // Invoke the guarded handler directly; a browser cannot click the disabled control.
  await dashboard.press(copyLabel);
  assert.equal(edit(), dirty, "A refused copy must preserve the dirty draft.");
  assert.deepEqual(dashboard.requests, [detailGet, historyGet, historyGet], "A dirty draft must not start a reread or a write.");

  await dashboard.set("edit-text", rereadPrevious.text, "details");
  assert.equal(dashboard.button(copyLabel).props.disabled, true);
  assert.equal(showsDirtyHint(), false, "Text already matching the predecessor needs no copy hint.");
  await dashboard.set("edit-text", rereadCurrent.text, "details");
  assert.equal(dashboard.button(copyLabel).props.disabled, false);
  assert.equal(dashboard.details().findByProps({ className: "record-text" }).props.children, rereadCurrent.text);
  assert.equal(dashboard.feedback("Memory updated."), false);
  assert.ok(isDeepStrictEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", "https://fixture.invalid" + sessionPath],
    ["GET", "https://fixture.invalid" + memoryPath + "?user_id=" + scope],
    ["GET", detailGet.url], ["GET", historyGet.url], ["GET", historyGet.url],
  ]), "Showing history and editing the draft must only read the exact scoped record.");
});

test("dashboard keeps a retained draft and retention choice when the reviewed revision is unchanged", { timeout: 5_000 }, async (t) => {
  const dashboard = await mountDashboard(t, [rereadCurrent]);
  const detail = scopedRead(rereadCurrent);
  const history = { ...detail, url: `https://fixture.invalid${memoryPath}/${id}/previous?user_id=${scope}` };
  const retained = () => dashboard.details().findByType("form").findByType("input");
  const edit = () => dashboard.field("edit-text", "details").props.value;
  const show = () => Response.json({ current_revision: rereadCurrent.revision, previous: rereadPrevious }, { headers });
  const open = dashboard.stage(detail.url);
  await dashboard.press(rereadCurrent.text);
  await open(Response.json(rereadCurrent, { headers }));
  const initialHistory = dashboard.stage(history.url);
  await dashboard.press("Show previous version");
  assert.equal(approvalControl(dashboard).props.disabled, true);
  await act(async () => { approvalControl(dashboard).props.onChange({ target: { checked: true } }); });
  assert.equal(approvalControl(dashboard).props.checked, false, "The disabled approval handler must preserve selection during a read.");
  await initialHistory(show());
  const copy = dashboard.stage(history.url);
  await dashboard.press("Use previous text in draft");
  await copy(show());
  assert.equal(edit(), rereadPrevious.text);
  await act(async () => { retained().props.onChange({ target: { checked: true } }); });

  const missing = dashboard.stage(history.url);
  await dashboard.press("Show previous version");
  await missing(Response.json({ error: { code: "not_found", request_id: requestId, message: "Private fixture diagnostic" } },
    { status: 404, headers }));
  assert.equal(dashboard.button("Save changes").props.disabled, true);
  assert.equal(retained().props.checked, true);
  assert.equal(edit(), rereadPrevious.text);

  const review = dashboard.stage(detail.url);
  const listUrl = `https://fixture.invalid${memoryPath}?user_id=${scope}`;
  const refreshed = dashboard.stage(listUrl);
  await dashboard.press("Review latest");
  await review(Response.json(rereadCurrent, { headers }));
  await refreshed(Response.json({ items: [rereadCurrent], next_cursor: null }, { headers }));
  assert.equal(retained().props.checked, true, "Reviewing the same saved revision must keep the retention choice.");
  assert.equal(edit(), rereadPrevious.text, "Reviewing the same saved revision must keep the unsaved predecessor text.");
  assert.equal(dashboard.details().findByProps({ className: "record-text" }).props.children, rereadCurrent.text);
  assert.equal(dashboard.button("Save changes").props.disabled, false);
  assert.equal(dashboard.feedback("Memory updated."), false);
  assert.deepEqual(dashboard.requests, [detail, history, history, history, detail, { ...detail, url: listUrl }],
    "Recovering a retained draft must only read the same scoped record, its history and the list.");
});

test("dashboard clears the workspace when a guarded edit session expires", async (t) => {
  const current = rereadCurrent;
  const dashboard = await mountDashboard(t, [current]);
  const origin = "https://fixture.invalid";
  const sessionUrl = origin + sessionPath;
  const listUrl = origin + memoryPath + "?user_id=" + scope;
  const detailUrl = origin + memoryPath + "/" + id + "?user_id=" + scope;
  const read = {
    method: "GET", url: detailUrl, mode: "same-origin", credentials: "same-origin",
    key: null, csrf: null, body: undefined,
  };
  const edit = () => dashboard.field("edit-text", "details");
  const unsaved = "Synthetic guarded edit before expiry";
  const firstDetail = dashboard.stage(detailUrl);
  await dashboard.press(current.text);
  await firstDetail(Response.json(current, { headers }));
  assert.deepEqual(dashboard.requests, [read]);
  await dashboard.set("edit-text", unsaved, "details");
  assert.equal(edit().props.value, unsaved);
  assert.deepEqual(dashboard.requests, [read], "preparing an edit sends no write");

  const expired = dashboard.stage(detailUrl);
  await dashboard.submitEdit(2);
  assert.deepEqual(dashboard.requests, [read, {
    ...read, method: "PATCH", csrf, body: { text: unsaved, if_revision: current.revision },
  }], "only one scoped guarded PATCH is sent");
  assert.equal(dashboard.dispatches.at(-1).signal.aborted, false);
  assert.equal(dashboard.button("Switch to Riley").props.disabled, true);
  assert.equal(dashboard.button("Sign out").props.disabled, true);
  assert.equal(dashboard.feedback("Waiting for the write to finish…"), true);
  const beforeExpiry = dashboard.dispatches.length;
  await expired(Response.json({ error: {
    code: "session_required", message: "Private fixture diagnostic", request_id: requestId,
  } }, { status: 401, headers }));
  assert.ok(!dashboard.button("Refresh memories") && !dashboard.button("Save changes"),
    "guarded edit session expiry must clear the signed-in workspace");
  assert.ok(!dashboard.button(current.text) && !dashboard.button("Sign out"));
  assert.deepEqual(dashboard.notice(), ["Your demo session ended. Select an identity to continue."]);
  assert.equal(dashboard.feedback("Waiting for the write to finish…"), false);
  assert.equal(dashboard.feedback("Memory updated."), false);
  assert.equal(dashboard.button("Sign in as Mira").props.disabled, false);
  assert.equal(dashboard.dispatches.length, beforeExpiry, "expiry must not sign in or retry a write automatically");

  const signIn = dashboard.stage(sessionUrl);
  const freshList = dashboard.stage(listUrl);
  await dashboard.press("Sign in as Mira");
  assert.deepEqual(dashboard.requests.at(-1), {
    ...read, method: "POST", url: sessionUrl, body: { alias: "Mira" },
  });
  await signIn(Response.json({ session: { alias: "Mira", userId: scope, csrf: "2".repeat(64), generation: "fresh-edit" } }));
  await freshList(Response.json({ items: [current], next_cursor: null }, { headers }));
  assert.ok(dashboard.button(current.text) && !dashboard.button("Save changes"));
  const freshDetail = dashboard.stage(detailUrl);
  await dashboard.press(current.text);
  assert.deepEqual(dashboard.requests.at(-1), read);
  await freshDetail(Response.json(current, { headers }));
  assert.equal(dashboard.details().findByProps({ className: "record-text" }).props.children, current.text);
  assert.equal(edit().props.value, current.text);
  assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", sessionUrl], ["GET", listUrl], ["GET", detailUrl], ["PATCH", detailUrl],
    ["POST", sessionUrl], ["GET", listUrl], ["GET", detailUrl],
  ]);
});

const changedPredecessor = "The previous version is no longer available. Show it again before using its text.";
const rereadCases = [
  {
    name: "current revision changed", currentRevision: "c37c0d24-1b11-4c8f-af56-25a57e4b6e72", previous: rereadPrevious,
    notice: "This memory changed. Review the latest text before using its previous version.", review: true,
  },
  { name: "predecessor disappeared", previous: null, notice: changedPredecessor, review: false },
  {
    name: "predecessor revision changed", previous: { ...rereadPrevious, revision: "2fc91bf0-2ca8-47b8-a465-b4dd9e51a759" },
    notice: changedPredecessor, review: false,
  },
  {
    name: "predecessor text changed under the same revision", previous: { ...rereadPrevious, text: "Changed synthetic reread text" },
    notice: changedPredecessor, review: false,
  },
];

for (const scenario of rereadCases) {
  test("dashboard keeps the edit draft when " + scenario.name, async (t) => {
    const dashboard = await mountDashboard(t, [rereadCurrent]);
    const detailGet = scopedRead(rereadCurrent);
    const historyGet = { ...detailGet,
      url: "https://fixture.invalid" + memoryPath + "/" + id + "/previous?user_id=" + scope };
    const editor = () => dashboard.details().findByProps({ id: "edit-text" });
    const history = () => dashboard.details().findAllByProps({ "aria-label": "Previous version" });
    const historyResponse = (currentRevision, previous) => Response.json({
      current_revision: currentRevision, previous,
    }, { headers });

    const detail = dashboard.stage(detailGet.url);
    await dashboard.press(rereadCurrent.text);
    await detail(Response.json(rereadCurrent, { headers }));
    const shown = dashboard.stage(historyGet.url);
    await dashboard.press("Show previous version");
    await shown(historyResponse(rereadCurrent.revision, rereadPrevious));
    assert.equal(history()[0].findByProps({ className: "previous-text" }).props.children, rereadPrevious.text);
    assert.equal(dashboard.button("Use previous text in draft").props.disabled, false);

    const rechecked = dashboard.stage(historyGet.url);
    await dashboard.press("Use previous text in draft");
    assert.deepEqual(dashboard.requests, [detailGet, historyGet, historyGet], "using previous text must re-read scoped history");
    assert.equal(history().length, 0, "old history is hidden while the new read is pending");
    assert.equal(editor().props.value, rereadCurrent.text);
    assert.equal(editor().props.readOnly, true);
    assert.equal(dashboard.button("Save changes").props.disabled, true);

    await rechecked(historyResponse(scenario.currentRevision ?? rereadCurrent.revision, scenario.previous));
    assert.ok(editor().props.value === rereadCurrent.text, "refused predecessor must leave the edit draft untouched");
    assert.equal(editor().props.readOnly, false);
    assert.equal(dashboard.details().findByProps({ className: "record-text" }).props.children, rereadCurrent.text);
    assert.equal(history().length, 0);
    assert.equal(dashboard.button("Use previous text in draft"), undefined);
    assert.deepEqual(dashboard.notice(), [scenario.notice]);
    assert.equal(dashboard.button("Save changes").props.disabled, scenario.review);
    assert.equal(dashboard.button("Show previous version").props["aria-disabled"], scenario.review);
    assert.equal(Boolean(dashboard.button("Review latest")), scenario.review);
    assert.equal(dashboard.feedback("Previous text is in your draft. Save changes to update the memory."), false);
    assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
      ["GET", "https://fixture.invalid" + sessionPath],
      ["GET", "https://fixture.invalid" + memoryPath + "?user_id=" + scope],
      ["GET", detailGet.url], ["GET", historyGet.url], ["GET", historyGet.url],
    ], "a refusal cannot issue a write or retry by itself");
    for (const dispatch of dashboard.dispatches.slice(2)) {
      assert.equal(new Headers(dispatch.headers).has("Authorization"), false);
    }
  });
}

for (const populated of [false, true]) {
  test("dashboard previous metadata " + (populated ? "populated" : "empty"), async (t) => {
    const metadata = populated ? { historical: "<em>literal text</em>", empty: "" } : {};
    const predecessor = { ...rereadPrevious, metadata };
    const dashboard = await mountDashboard(t, [rereadCurrent]);
    const detailGet = scopedRead(rereadCurrent);
    const historyGet = { ...detailGet,
      url: "https://fixture.invalid" + memoryPath + "/" + id + "/previous?user_id=" + scope };
    const current = dashboard.stage(detailGet.url);
    await dashboard.press(rereadCurrent.text);
    await current(Response.json(rereadCurrent, { headers }));
    const history = () => dashboard.details().findAllByProps({ "aria-label": "Previous version" });
    assert.equal(history().length, 0, "previous metadata stays hidden before the history read");

    const previous = dashboard.stage(historyGet.url);
    await dashboard.press("Show previous version");
    await previous(Response.json({ current_revision: rereadCurrent.revision, previous: predecessor }, { headers }));
    const [region] = history();
    assert.equal(history().length, 1, "the same present predecessor must render in both metadata states");
    assert.ok(region.findByProps({ className: "previous-text" }).props.children === predecessor.text);
    assert.equal(region.findByType("time").props.dateTime, predecessor.updated_at);
    const shown = region.findAllByProps({ "aria-label": "Previous metadata" });
    assert.equal(shown.length, Number(populated), "previous metadata visibility must follow its own keys");
    if (populated) {
      assert.equal(shown[0].type, "pre");
      assert.ok(shown[0].props.children === JSON.stringify(metadata, null, 2), "previous metadata must render as literal JSON");
      assert.equal(shown[0].findAllByType("em").length, 0);
    }
    const details = dashboard.details();
    assert.ok(details.findByProps({ "aria-label": "Stored metadata" }).props.children ===
      JSON.stringify(rereadCurrent.metadata, null, 2), "history must leave current metadata untouched");
    assert.ok(details.findByProps({ id: "edit-text" }).props.value === rereadCurrent.text);
    assert.deepEqual(dashboard.requests, [detailGet, historyGet]);
    assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
      ["GET", "https://fixture.invalid" + sessionPath],
      ["GET", "https://fixture.invalid" + memoryPath + "?user_id=" + scope],
      ["GET", detailGet.url], ["GET", historyGet.url],
    ], "revealing previous metadata should only read the scoped current record and history");
  });
}

test("dashboard shows a legacy record without attempting an unguarded edit", async (t) => {
  const legacy = { ...draft, id, user_id: scope, created_at: time, updated_at: time };
  const dashboard = await mountDashboard(t, [legacy]);
  const open = dashboard.stage();
  await dashboard.press(legacy.text);
  await open(Response.json(legacy, { headers }));
  assert.equal(dashboard.details().findByProps({ className: "record-text" }).props.children, legacy.text);
  assert.equal(dashboard.button("Save changes").props.disabled, true);
  assert.equal(dashboard.button("Show previous version").props.disabled, true);
  assert.equal(approvalControl(dashboard).props.disabled, true);
  // A browser cannot toggle this disabled checkbox.
  await act(async () => { approvalControl(dashboard).props.onChange({ target: { checked: true } }); });
  assert.equal(approvalControl(dashboard).props.checked, false, "The legacy approval handler must refuse an absent revision.");
  assert.equal(dashboard.button("Assemble context"), undefined);
  await dashboard.submitEdit();
  await dashboard.press("Show previous version");
  assert.deepEqual(dashboard.requests.map(({ method }) => method), ["GET"], "a legacy record cannot send an unguarded write");
});

const contextRecords = [
  [id, "132b9b9e-9e02-42a1-b595-b24c69f019a8", "Zulu approved with <em>literal text</em>"],
  ["a43ffc4d-3dfd-4cc8-86f2-041a1130219a", "c37c0d24-1b11-4c8f-af56-25a57e4b6e72", "Alpha approved"],
].map(([id, revision, text]) => ({ ...draft, id, revision, text, user_id: scope, created_at: time, updated_at: time }));

const contextUnavailable = "A selection changed or is unavailable. Remove it or review and select it again.";
const scopedRead = ({ id, user_id = scope }) => ({
  method: "GET", url: "https://fixture.invalid" + memoryPath + "/" + id + "?user_id=" + user_id,
  mode: "same-origin", credentials: "same-origin", key: null, csrf: null, body: undefined,
});

for (const hasSource of [false, true]) {
  for (const hasMetadata of [false, true]) {
    const name = "dashboard detail source " + (hasSource ? "present" : "absent") +
      " metadata " + (hasMetadata ? "populated" : "empty");
    test(name, async (t) => {
      const sourceRef = "Fixture.MixedCase-~.42";
      const metadata = hasMetadata ? { label: "<em>synthetic text</em>", empty: "" } : {};
      const record = {
        id, user_id: scope, text: draft.text, metadata, created_at: time, updated_at: time,
        revision: "132b9b9e-9e02-42a1-b595-b24c69f019a8",
        ...(hasSource ? { source_ref: sourceRef } : {}),
      };
      const dashboard = await mountDashboard(t, [record]);
      const get = scopedRead(record);
      const detail = dashboard.stage(get.url);
      await dashboard.press(record.text);
      await detail(Response.json(record, { headers }));
      const details = dashboard.details();
      const sourceLabels = details.findAllByType("p")
        .filter(({ props }) => Array.isArray(props.children) && props.children[0] === "Source reference at creation ");
      assert.equal(sourceLabels.length, Number(hasSource),
        "detail source visibility must match the optional record source");
      const expectedCodes = hasSource ? [id, sourceRef] : [id];
      const codes = details.findAllByType("code").map(({ props }) => props.children);
      assert.ok(codes.length === expectedCodes.length && codes.every((code, index) => code === expectedCodes[index]),
        "record ID and any source reference must render literally");
      assert.equal(details.findAllByType("a").length, 0, "the source reference must remain plain text");

      const stored = details.findAllByProps({ "aria-label": "Stored metadata" });
      assert.equal(stored.length, Number(hasMetadata), "detail metadata visibility must match the stored keys");
      if (hasMetadata) {
        assert.equal(stored[0].type, "pre");
        assert.ok(stored[0].props.children === JSON.stringify(metadata, null, 2), "stored metadata must render as literal JSON");
        assert.equal(stored[0].findAllByType("em").length, 0);
      }
      assert.deepEqual(dashboard.requests, [get]);
      assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
        ["GET", "https://fixture.invalid" + sessionPath],
        ["GET", "https://fixture.invalid" + memoryPath + "?user_id=" + scope],
        ["GET", get.url],
      ], "opening a record detail should only read the scoped record");
    });
  }
}

function approvalControl(dashboard) {
  return dashboard.details().findAllByType("label")
    .find(({ props }) => Array.isArray(props.children) && props.children.includes("Include in context")).findByType("input");
}

async function mountContext(t, approved = contextRecords) {
  const dashboard = await mountDashboard(t, [...approved].reverse());
  const approve = () => act(async () => { approvalControl(dashboard).props.onChange({ target: { checked: true } }); });
  const preview = () => dashboard.context().findAllByProps({ "aria-label": "Assembled context" })[0];
  for (const record of approved) {
    const open = dashboard.stage();
    await dashboard.press(record.text);
    await open(Response.json(record, { headers }));
    assert.equal(approvalControl(dashboard).props.disabled, false);
    await approve();
  }
  assert.deepEqual(dashboard.requests, approved.map(scopedRead), "approving records sends no write or additional read");
  return {
    dashboard,
    approve,
    approvedIds: () => dashboard.context().findByProps({ "aria-label": "Selected memory IDs" })
      .findAllByType("code").map(({ props }) => props.children),
    preview,
    async assemble(records = approved) {
      const start = dashboard.requests.length;
      const expected = records.map(scopedRead);
      const replies = expected.map(({ url }) => dashboard.stage(url));
      await dashboard.press("Assemble context");
      const byUrl = (a, b) => a.url.localeCompare(b.url);
      assert.deepEqual(dashboard.requests.slice(start).sort(byUrl), expected.sort(byUrl), "assembly only rereads approved records in scope");
      return replies;
    },
    assertPreview(records) {
      const rows = preview().findAllByType("li").map(({ props }) => props.children.map((child) => child.props.children));
      assert.deepEqual(rows, records.map(({ id, text }) => [text, id]), "the preview contains only approved text and IDs in order");
    },
  };
}

test("dashboard waits for the complete scoped context and displays approval order", async (t) => {
  const context = await mountContext(t);
  const [first, second] = await context.assemble();
  assert.equal(context.preview(), undefined);
  assert.equal(context.dashboard.button("Assemble context").props.disabled, true);
  await context.dashboard.press("Assemble context");
  assert.equal(context.dashboard.requests.length, 4, "a pending assembly cannot start again");
  await second(Response.json(contextRecords[1], { headers }));
  assert.equal(context.preview(), undefined, "a healthy response cannot appear while another approved read is pending");
  assert.equal(context.dashboard.feedback("Checking selected memories…"), true);
  await first(Response.json(contextRecords[0], { headers }));
  context.assertPreview(contextRecords);
  await act(async () => {
    context.dashboard.context().findByProps({ "aria-label": "Remove " + id + " from context" }).props.onClick();
  });
  assert.equal(context.preview(), undefined, "removing an approval clears the assembled output");
  assert.deepEqual(context.approvedIds(), [contextRecords[1].id]);
  const [remaining] = await context.assemble([contextRecords[1]]);
  await remaining(Response.json(contextRecords[1], { headers }));
  context.assertPreview([contextRecords[1]]);
  const dispatches = context.dashboard.dispatches.length;
  assert.equal(approvalControl(context.dashboard).props.checked, true);
  await act(async () => { approvalControl(context.dashboard).props.onChange({ target: { checked: false } }); });
  assert.equal(approvalControl(context.dashboard).props.checked, false, "Unchecking the current record must remove its approval.");
  assert.equal(context.preview(), undefined, "Unchecking the current record must clear the preview.");
  assert.equal(context.dashboard.context().findAllByProps({ "aria-label": "Selected memory IDs" }).length, 0);
  assert.equal(context.dashboard.dispatches.length, dispatches, "Revoking an approval must not read or write.");
});

test("dashboard keeps one approval per record and bounds selection at three", { timeout: 5_000 }, async (t) => {
  const records = [
    ...contextRecords,
    { ...rereadCurrent, id: "dad8fe33-c35f-48aa-95cc-d42518efb0f6", text: "Synthetic third context record" },
    { ...rereadCurrent, id: "7e7591a0-6d0f-46b1-8cc2-9f5d1407f083", text: "Synthetic fourth context record" },
  ];
  const dashboard = await mountDashboard(t, records);
  const selected = () => dashboard.context().findByProps({ "aria-label": "Selected memory IDs" })
    .findAllByType("code").map(({ props }) => props.children);
  const approve = () => act(async () => { approvalControl(dashboard).props.onChange({ target: { checked: true } }); });
  async function open(record) {
    const detail = dashboard.stage(scopedRead(record).url);
    await dashboard.press(record.text);
    await detail(Response.json(record, { headers }));
  }

  await open(records[0]);
  assert.equal(approvalControl(dashboard).props.disabled, false);
  await approve();
  await approve();
  assert.deepEqual(selected(), [records[0].id], "Approving a selected record again must not duplicate its ID.");
  for (const record of records.slice(1, 3)) {
    await open(record);
    assert.equal(approvalControl(dashboard).props.disabled, false);
    await approve();
  }
  await open(records[3]);
  assert.equal(approvalControl(dashboard).props.disabled, true);
  // A browser cannot approve the fourth record using this disabled checkbox.
  await approve();
  assert.deepEqual(selected(), records.slice(0, 3).map(({ id }) => id), "Approving a fourth record must preserve the first three IDs.");
  assert.deepEqual(dashboard.requests, records.map(scopedRead), "Approvals must not issue an additional scoped read or write.");
});

test("dashboard aborts both held context reads before switching scope", { timeout: 5_000 }, async (t) => {
  const context = await mountContext(t);
  const { dashboard } = context;
  const riley = {
    ...contextRecords[0],
    id: "1822e4f2-45db-48f8-ae7a-c934bc1802a2",
    user_id: "demo-riley",
    text: "Synthetic Riley record after canceled context",
  };
  const origin = "https://fixture.invalid";
  const sessionUrl = origin + sessionPath;
  const rileyList = origin + memoryPath + "?user_id=" + riley.user_id;
  const miraList = origin + memoryPath + "?user_id=" + scope;
  const approvedReads = contextRecords.map(scopedRead);
  await dashboard.set("memory-text", "Synthetic abandoned context draft");
  const [first, second] = await context.assemble();
  const pending = dashboard.dispatches.slice(-2);
  assert.deepEqual(pending.map(({ url }) => url), approvedReads.map(({ url }) => url));
  assert.deepEqual(pending.map(({ signal }) => signal.aborted), [false, false]);
  assert.equal(dashboard.feedback("Checking selected memories…"), true);
  assert.equal(context.preview(), undefined);
  assert.equal(dashboard.button("Switch to Riley").props.disabled, false);

  const session = dashboard.stage(sessionUrl);
  const list = dashboard.stage(rileyList);
  await dashboard.press("Switch to Riley");
  assert.deepEqual(pending.map(({ signal }) => signal.aborted), [true, true],
    "scope change must abort both approved reads before either reply");
  assert.ok(!dashboard.button("Assemble context") && !dashboard.button("Save memory"));
  assert.deepEqual(dashboard.requests.at(-1), {
    ...scopedRead(riley), method: "POST", url: sessionUrl, csrf, body: { alias: "Riley" },
  });
  await session(Response.json({ session: {
    alias: "Riley", userId: riley.user_id, csrf: "1".repeat(64), generation: "context-switch",
  } }));
  await list(Response.json({ items: [riley], next_cursor: null }, { headers }));

  function assertRileyOnly() {
    assert.ok(dashboard.button("Switch to Mira") && dashboard.button(riley.text));
    assert.ok(contextRecords.every(({ text }) => !dashboard.button(text)));
    assert.equal(dashboard.field("memory-text").props.value, "");
    assert.equal(dashboard.context().findAllByProps({ "aria-label": "Selected memory IDs" }).length, 0);
    assert.equal(context.preview(), undefined);
    assert.equal(dashboard.feedback("Checking selected memories…"), false);
    assert.equal(dashboard.button("Assemble context"), undefined);
  }
  assertRileyOnly();
  await second(Response.json(contextRecords[1], { headers }));
  await first(Response.json(contextRecords[0], { headers }));
  assertRileyOnly();
  assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", sessionUrl], ["GET", miraList],
    ...[...approvedReads, ...approvedReads].map(({ url }) => ["GET", url]),
    ["POST", sessionUrl], ["GET", rileyList],
  ]);
});

test("dashboard prioritizes session expiry over an earlier context read failure", async (t) => {
  const approved = [...contextRecords, {
    ...contextRecords[0], id: "ae3ab32e-de7b-4dad-86ac-a925e97bb73c",
    revision: "32fdf4d3-91c1-434f-a643-9068617fba54", text: "Synthetic healthy approved context record",
  }];
  const context = await mountContext(t, approved);
  const { dashboard } = context;
  assert.deepEqual(context.approvedIds(), approved.map(({ id }) => id));
  const previous = await context.assemble();
  for (const [index, record] of approved.entries()) await previous[index](Response.json(record, { headers }));
  context.assertPreview(approved);

  const draftText = "Synthetic unsaved context expiry draft";
  await dashboard.set("memory-text", draftText);
  assert.equal(dashboard.field("memory-text").props.value, draftText);
  const [earlierFailure, expiry, healthy] = await context.assemble();
  const readUrls = approved.map(scopedRead).map(({ url }) => url);
  assert.deepEqual(dashboard.dispatches.slice(-3).map(({ url }) => url), readUrls);
  assert.equal(context.preview(), undefined);
  const beforeSettlement = dashboard.dispatches.length;
  const expiryId = "2ae2f3a1-ef2a-4cce-a7d4-ec59d71f4be0";
  await expiry(Response.json({ error: {
    code: "session_required", message: "Private fixture session diagnostic", request_id: expiryId,
  } }, { status: 401, headers: { "X-Request-Id": expiryId } }));
  await healthy(Response.json(approved[2], { headers }));
  assert.equal(context.preview(), undefined, "no approved content can appear while the assembly is pending");
  assert.equal(dashboard.feedback("Checking selected memories…"), true);
  assert.equal(dashboard.field("memory-text").props.value, draftText);
  assert.equal(dashboard.dispatches.length, beforeSettlement);
  await earlierFailure(unavailable());
  assert.ok(!dashboard.button("Assemble context") && !dashboard.button("Save memory"),
    "session expiry must take precedence over an earlier context read failure");
  assert.deepEqual(dashboard.notice(), ["Your demo session ended. Select an identity to continue."]);
  assert.equal(dashboard.dispatches.length, beforeSettlement, "expiry cannot retry, sign in or write automatically");

  const origin = "https://fixture.invalid";
  const sessionUrl = origin + sessionPath;
  const listUrl = origin + memoryPath + "?user_id=" + scope;
  const signIn = dashboard.stage(sessionUrl);
  const list = dashboard.stage(listUrl);
  await dashboard.press("Sign in as Mira");
  await signIn(Response.json({ session: { alias: "Mira", userId: scope, csrf: "2".repeat(64), generation: "fresh-context" } }));
  await list(Response.json({ items: approved, next_cursor: null }, { headers }));
  assert.ok(approved.every(({ text }) => dashboard.button(text)));
  assert.equal(dashboard.field("memory-text").props.value, "");
  assert.equal(context.preview(), undefined);
  assert.equal(dashboard.button("Assemble context"), undefined);
  assert.equal(dashboard.context().findAllByProps({ "aria-label": "Selected memory IDs" }).length, 0);
  assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", sessionUrl], ["GET", listUrl],
    ...[...readUrls, ...readUrls, ...readUrls].map((url) => ["GET", url]),
    ["POST", sessionUrl], ["GET", listUrl],
  ]);
});

test("dashboard withdraws a missing detail approval and reviews its stale edit without writing", async (t) => {
  const [missing, editing] = contextRecords;
  const context = await mountContext(t);
  const { dashboard } = context;
  const [first, second] = await context.assemble();
  await first(Response.json(missing, { headers }));
  await second(Response.json(editing, { headers }));
  context.assertPreview(contextRecords);

  const unsaved = "Synthetic draft to preserve through detail review";
  const edit = () => dashboard.field("edit-text", "details");
  const saved = () => dashboard.details().findByProps({ className: "record-text" }).props.children;
  await dashboard.set("edit-text", unsaved, "details");
  const beforeFreshCard = dashboard.dispatches.length;
  await dashboard.press(editing.text);
  assert.equal(dashboard.dispatches.length, beforeFreshCard, "reselecting a fresh dirty record must not send a read");
  assert.equal(edit().props.value, unsaved);

  const absentRead = scopedRead(missing);
  const absent = dashboard.stage(absentRead.url);
  await dashboard.press(missing.text);
  assert.deepEqual(dashboard.requests.at(-1), absentRead);
  await absent(Response.json({ error: {
    code: "not_found", message: "Private fixture diagnostic", request_id: requestId,
  } }, { status: 404, headers }));
  assert.deepEqual(context.approvedIds(), [editing.id], "missing detail must withdraw only its own approval");
  assert.equal(context.preview(), undefined);
  assert.deepEqual(dashboard.notice(), ["This record is unavailable for the current session.", "Request " + requestId]);
  assert.equal(edit().props.value, unsaved);
  assert.equal(saved(), editing.text);
  assert.equal(dashboard.button("Save changes").props.disabled, false);

  const latest = { ...editing, revision: "6bb67d20-e57e-4813-927b-f2b7f4360138", text: "Synthetic latest saved detail" };
  const [changed] = await context.assemble([editing]);
  await changed(Response.json(latest, { headers }));
  assert.equal(context.preview(), undefined);
  assert.equal(dashboard.button("Save changes").props.disabled, true);
  assert.equal(edit().props.value, unsaved);
  assert.equal(saved(), editing.text);

  const currentRead = scopedRead(editing);
  const listUrl = "https://fixture.invalid" + memoryPath + "?user_id=" + scope;
  const review = dashboard.stage(currentRead.url);
  const refresh = dashboard.stage(listUrl);
  const beforeReview = dashboard.requests.length;
  await dashboard.press(editing.text);
  assert.deepEqual(dashboard.requests.slice(beforeReview), [currentRead], "reselecting a stale record must issue one scoped review GET");
  await review(Response.json(latest, { headers }));
  await refresh(Response.json({ items: [latest], next_cursor: null }, { headers }));
  assert.equal(saved(), latest.text);
  assert.equal(edit().props.value, unsaved);
  assert.equal(dashboard.button("Save changes").props.disabled, false);
  assert.equal(dashboard.feedback("Latest memory loaded. Your edit draft is intact."), true);
  assert.equal(context.preview(), undefined);
  assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", "https://fixture.invalid" + sessionPath], ["GET", listUrl],
    ["GET", absentRead.url], ["GET", currentRead.url],
    ["GET", absentRead.url], ["GET", currentRead.url],
    ["GET", absentRead.url], ["GET", currentRead.url],
    ["GET", currentRead.url], ["GET", listUrl],
  ]);
});

test("dashboard withholds the context until a changed revision is reviewed and approved again", async (t) => {
  const context = await mountContext(t);
  const [first, second] = contextRecords;
  const [initialFirst, initialSecond] = await context.assemble();
  await initialFirst(Response.json(first, { headers }));
  await initialSecond(Response.json(second, { headers }));
  context.assertPreview(contextRecords);

  const { dashboard } = context;
  const edit = () => dashboard.details().findByProps({ id: "edit-text" });
  const unsaved = "Synthetic local draft stays in the editor";
  await act(async () => { edit().props.onChange({ target: { value: unsaved } }); });
  const current = { ...second, revision: "6bb67d20-e57e-4813-927b-f2b7f4360138", text: "Synthetic replacement context text" };
  const [healthy, changed] = await context.assemble();
  assert.equal(context.preview(), undefined, "starting another assembly clears the earlier preview");
  await healthy(Response.json(first, { headers }));
  await changed(Response.json(current, { headers }));
  assert.equal(context.preview(), undefined, "a changed revision must withhold the entire preview");
  assert.deepEqual(dashboard.notice(), [contextUnavailable]);
  assert.equal(edit().props.value, unsaved);
  assert.equal(dashboard.button("Save changes").props.disabled, true);

  const review = dashboard.stage();
  await dashboard.press("Review latest");
  assert.deepEqual(dashboard.requests.at(-1), scopedRead(second));
  await review(Response.json(current, { headers }));
  assert.equal(edit().props.value, unsaved);
  assert.deepEqual(context.approvedIds(), [first.id], "review withdraws the old approval");
  assert.equal(approvalControl(dashboard).props.checked, false);
  assert.equal(context.preview(), undefined);
  await context.approve();
  const [approvedFirst, approvedSecond] = await context.assemble();
  await approvedSecond(Response.json(current, { headers }));
  await approvedFirst(Response.json(first, { headers }));
  context.assertPreview([first, current]);
  assert.equal(dashboard.requests.length, 9, "review and reapproval only read the records verified above");
});

test("dashboard withdraws an obsolete approval when a clean card is reopened", async (t) => {
  const context = await mountContext(t);
  const { dashboard } = context;
  const [unchanged, old] = contextRecords;
  const [initialUnchanged, initialOld] = await context.assemble();
  await initialUnchanged(Response.json(unchanged, { headers }));
  await initialOld(Response.json(old, { headers }));
  context.assertPreview(contextRecords);

  const current = { ...old, revision: "83f9065c-74e9-4c42-958b-7e0046090c72", text: "Synthetic newly committed context text" };
  const draftText = "Synthetic draft based on the current revision";
  const detailRead = scopedRead(current);
  const reopened = dashboard.stage(detailRead.url);
  await dashboard.press(old.text);
  assert.deepEqual(dashboard.requests.at(-1), detailRead);
  await reopened(Response.json(current, { headers }));
  assert.deepEqual(context.approvedIds(), [unchanged.id], "a clean card reread must withdraw only its obsolete approval");
  assert.equal(context.preview(), undefined, "the preview from before the committed change must clear");
  assert.equal(approvalControl(dashboard).props.checked, false);
  assert.equal(dashboard.field("edit-text", "details").props.value, current.text);
  await dashboard.set("edit-text", draftText, "details");

  const [onlyUnchanged] = await context.assemble([unchanged]);
  await onlyUnchanged(Response.json(unchanged, { headers }));
  context.assertPreview([unchanged]);
  await context.approve();
  const [reapprovedUnchanged, reapprovedCurrent] = await context.assemble([unchanged, current]);
  await reapprovedCurrent(Response.json(current, { headers }));
  assert.equal(context.preview(), undefined);
  await reapprovedUnchanged(Response.json(unchanged, { headers }));
  context.assertPreview([unchanged, current]);
  assert.equal(dashboard.field("edit-text", "details").props.value, draftText);
  assert.equal(dashboard.button("Save changes").props.disabled, false);
  assert.equal(dashboard.button("Review latest"), undefined);
  assert.deepEqual(dashboard.requests, [
    ...contextRecords.map(scopedRead), ...contextRecords.map(scopedRead),
    detailRead, scopedRead(unchanged), scopedRead(unchanged), detailRead,
  ], "reopening and reapproving send only the exact scoped reads");
});

const unavailableSelections = [
  { label: "missing", response: () => Response.json({ error: {
    code: "not_found", message: "Private fixture diagnostic", request_id: requestId,
  } }, { status: 404, headers }), notice: [contextUnavailable], stale: true },
  { label: "returned under the wrong ID", response: () => Response.json({
    ...contextRecords[1], id: "ae3ab32e-de7b-4dad-86ac-a925e97bb73c", text: "Synthetic unapproved text",
  }, { headers }), notice: [contextUnavailable], stale: false },
  { label: "temporarily unavailable", response: unavailable,
    notice: ["Memory is unavailable. Retry this read when the service is ready.", `Request ${requestId}`], stale: false },
];
for (const { label, response, notice, stale } of unavailableSelections) {
  test("dashboard withholds the entire context when one approved read is " + label, async (t) => {
    const context = await mountContext(t);
    const [healthy, failing] = await context.assemble();
    await healthy(Response.json(contextRecords[0], { headers }));
    await failing(response());
    assert.ok(!context.preview(), "a failed approved read must withhold the entire preview");
    assert.deepEqual(context.dashboard.notice(), notice);
    assert.equal(Boolean(context.dashboard.button("Review latest")), stale);
    assert.equal(context.dashboard.requests.length, 4, "a failed assembly sends no follow-up request");
  });
}

test("dashboard starts signed out and clears a revoked session without another memory request", { timeout: 5_000 }, async (t) => {
  const dashboard = await mountDashboard(t, [], { holdInitialSession: true });
  const origin = "https://fixture.invalid";
  const sessionUrl = origin + sessionPath;
  const listUrl = origin + memoryPath + "?user_id=" + scope;
  const dispatches = () => dashboard.dispatches.map(({ method, url }) => [method, url]);
  const assertChooser = () => {
    for (const alias of ["Mira", "Riley"]) {
      assert.equal(dashboard.button("Sign in as " + alias)?.props.disabled, false, "The identity chooser must be ready.");
    }
    assert.ok(!dashboard.button("Save memory") && !dashboard.button("Refresh memories") && !dashboard.button("Sign out"),
      "A signed-out user must have no memory workspace.");
    assert.equal(dashboard.button("Refresh session"), undefined, "A normal signed-out session must not show a host failure.");
    assert.equal(dashboard.feedback("Changing identity…"), false);
  };

  assert.equal(dashboard.feedback("Checking your session…"), true);
  await dashboard.initialSession(Response.json({ session: null }));
  assertChooser();
  assert.ok(isDeepStrictEqual(dispatches(), [["GET", sessionUrl]]), "A cold null session must not dispatch a memory operation.");

  const signedIn = dashboard.stage(sessionUrl);
  const listed = dashboard.stage(listUrl);
  await dashboard.press("Sign in as Mira");
  await signedIn(Response.json({ session: { alias: "Mira", userId: scope, csrf, generation: "revoked-fixture" } }));
  await listed(Response.json({ items: [rereadCurrent], next_cursor: null }, { headers }));
  assert.ok(dashboard.button(rereadCurrent.text) && dashboard.button("Sign out"));
  const localDraft = "Synthetic local draft before sign-out";
  await dashboard.set("memory-text", localDraft);
  assert.equal(dashboard.field("memory-text").props.value, localDraft);

  const revoked = dashboard.stage(sessionUrl);
  await dashboard.press("Sign out");
  assert.equal(dashboard.feedback("Changing identity…"), true);
  assert.ok(isDeepStrictEqual(dashboard.requests.at(-1), {
    method: "DELETE", url: sessionUrl, mode: "same-origin", credentials: "same-origin", key: null, csrf, body: undefined,
  }), "Signing out must dispatch one scoped session deletion with its CSRF value.");
  await revoked(Response.json({ error: {
    code: "session_required", message: "Private fixture session diagnostic", request_id: requestId,
  } }, { status: 401, headers }));
  assertChooser();
  assert.equal(dashboard.button(rereadCurrent.text), undefined, "A revoked session must hide its previous workspace.");
  assert.ok(isDeepStrictEqual(dispatches(), [
    ["GET", sessionUrl], ["POST", sessionUrl], ["GET", listUrl], ["DELETE", sessionUrl],
  ]), "A revoked sign-out must not reset the scope by reading again or commit the draft.");
});

test("dashboard bounds a stalled session check and recovers on explicit refresh", { timeout: 5_000 }, async (t) => {
  const deadline = new AbortController();
  const actualTimeout = AbortSignal.timeout.bind(AbortSignal);
  const durations = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    durations.push(milliseconds);
    return durations.length === 1 ? deadline.signal : actualTimeout(milliseconds);
  });
  const dashboard = await mountDashboard(t, [], { holdInitialSession: true, abortInitialSession: true });
  const sessionUrl = "https://fixture.invalid" + sessionPath;
  const listUrl = "https://fixture.invalid" + memoryPath + "?user_id=" + scope;
  const record = rereadCurrent;
  assert.equal(dashboard.feedback("Checking your session…"), true);
  assert.deepEqual(durations, [8_000], "The initial session request must have its own eight-second bound.");
  const initial = dashboard.dispatches[0];
  assert.equal(initial.signal.aborted, false);
  await act(async () => { deadline.abort(new DOMException("Synthetic session timeout", "TimeoutError")); });
  assert.equal(initial.signal.aborted, true, "The session timeout must abort the active fetch.");
  assert.deepEqual(dashboard.notice(), ["The application host is unavailable."]);
  assert.equal(dashboard.dispatches.length, 1, "A timed-out session request must not retry on its own.");
  assert.equal(dashboard.button("Save memory"), undefined);

  const recovered = dashboard.stage(sessionUrl);
  const list = dashboard.stage(listUrl);
  await dashboard.press("Refresh session");
  assert.deepEqual(durations, [8_000, 8_000]);
  const retry = dashboard.dispatches[1];
  assert.notEqual(retry.signal, initial.signal);
  assert.equal(retry.signal.aborted, false);
  await recovered(Response.json({ session: { alias: "Mira", userId: scope, csrf, generation: "bounded-recovery" } }));
  await list(Response.json({ items: [record], next_cursor: null }, { headers }));
  assert.ok(dashboard.button(record.text) && !dashboard.button("Refresh session"));
  assert.ok(isDeepStrictEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", sessionUrl], ["GET", sessionUrl], ["GET", listUrl],
  ]), "Recovery must read the current session and then the one scoped list.");
});

test("dashboard requires explicit refresh after a cold session failure", async (t) => {
  const origin = "https://fixture.invalid";
  const sessionUrl = origin + sessionPath;
  const recovered = {
    ...rereadCurrent, user_id: "demo-riley", text: "Synthetic recovered Riley record",
  };
  const listUrl = origin + memoryPath + "?user_id=" + recovered.user_id;
  const getSession = {
    method: "GET", url: sessionUrl, mode: "same-origin", credentials: "same-origin",
    key: null, csrf: null, body: undefined,
  };
  const dashboard = await mountDashboard(t, [], { holdInitialSession: true });
  assert.equal(dashboard.feedback("Checking your session…"), true);
  assert.ok(!dashboard.button("Sign in as Riley") && !dashboard.button("Save memory"));
  assert.deepEqual(dashboard.requests, [getSession]);
  const initialRequest = dashboard.dispatches[0];
  assert.equal(initialRequest.signal.aborted, false);

  await dashboard.initialSession(unavailable());
  assert.ok(dashboard.button("Refresh session"), "cold session failure must show an explicit refresh action");
  assert.deepEqual(dashboard.notice(), ["The application host is unavailable."]);
  assert.ok(dashboard.button("Sign in as Riley") && !dashboard.button("Save memory"));
  assert.equal(dashboard.dispatches.length, 1, "the failure must not automatically fetch or retry");

  const retry = dashboard.stage(sessionUrl);
  const list = dashboard.stage(listUrl);
  await dashboard.press("Refresh session");
  assert.deepEqual(dashboard.requests, [getSession, getSession]);
  assert.equal(initialRequest.signal.aborted, true);
  const retryRequest = dashboard.dispatches[1];
  assert.notEqual(retryRequest.signal, initialRequest.signal);
  assert.equal(retryRequest.signal.aborted, false);
  assert.ok(!dashboard.button("Refresh memories"), "the workspace awaits a validated session");
  await retry(Response.json({ session: {
    alias: "Riley", userId: recovered.user_id, csrf: "1".repeat(64), generation: "recovered-bootstrap",
  } }));
  assert.deepEqual(dashboard.requests.at(-1), { ...getSession, url: listUrl });
  await list(Response.json({ items: [recovered], next_cursor: null }, { headers }));
  assert.ok(dashboard.button("Switch to Mira") && dashboard.button(recovered.text));
  assert.equal(dashboard.field("memory-text").props.value, "");
  assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", sessionUrl], ["GET", sessionUrl], ["GET", listUrl],
  ]);
  for (const request of [initialRequest, retryRequest]) {
    assert.equal(request.redirect, "error");
    assert.equal(request.cache, "no-store");
    assert.equal(new Headers(request.headers).has("Authorization"), false);
  }
});

test("dashboard aborts a held identity choice on teardown before its late response", { timeout: 5_000 }, async (t) => {
  const dashboard = await mountDashboard(t, [], { holdInitialSession: true });
  await dashboard.initialSession(Response.json({ session: null }));
  const url = "https://fixture.invalid" + sessionPath;
  const choice = dashboard.stage(url);
  await dashboard.press("Sign in as Riley");
  const pending = dashboard.dispatches.at(-1);
  assert.equal(pending.signal.aborted, false);
  await dashboard.unmount();
  assert.equal(pending.signal.aborted, true, "Teardown must abort the owned identity choice request.");
  const late = Response.json({ session: { alias: "Riley", userId: "demo-riley", csrf, generation: "late-choice" } });
  const parsed = t.mock.method(late, "json");
  await choice(late);
  assert.equal(parsed.mock.callCount(), 1, "The deferred transport must deliver the late choice response after abort.");
  assert.deepEqual(dashboard.dispatches.map(({ method, url: target }) => [method, target]), [["GET", url], ["POST", url]]);
});

test("dashboard reports an uncorrelated list failure without losing the draft or retrying automatically", { timeout: 5_000 }, async (t) => {
  const dashboard = await mountDashboard(t, [rereadCurrent]);
  const url = `https://fixture.invalid${memoryPath}?user_id=${scope}`;
  await dashboard.set("memory-text", draft.text);
  const down = dashboard.stage(url);
  await dashboard.press("Refresh memories");
  const beforeHeaders = Promise.reject(new Error("Private fixture network diagnostic"));
  void beforeHeaders.catch(() => {});
  await down(beforeHeaders);
  assert.deepEqual(dashboard.notice(), ["Memory is unavailable. Retry this read when the service is ready."]);
  assert.ok(dashboard.button(rereadCurrent.text));
  assert.equal(dashboard.field("memory-text").props.value, draft.text);
  assert.equal(dashboard.dispatches.length, 3, "A failed scoped read must not retry automatically.");

  const retry = dashboard.stage(url);
  await dashboard.press("Retry reading memories");
  const recovered = { ...rereadCurrent, text: "Synthetic recovered list" };
  await retry(Response.json({ items: [recovered], next_cursor: null }, { headers }));
  assert.ok(dashboard.button(recovered.text));
  assert.equal(dashboard.field("memory-text").props.value, draft.text);
  assert.deepEqual(dashboard.dispatches.map(({ method, url: target }) => [method, target]), [
    ["GET", "https://fixture.invalid" + sessionPath], ["GET", url], ["GET", url], ["GET", url],
  ]);
});

test("dashboard notices expose only recognized safe messages and available correlation", () => {
  const unexpected = Object.assign(new Error("Private fixture diagnostic"), { code: "session_required" });
  assert.equal(memoryFailureCode(unexpected), undefined);
  assert.deepEqual(failure(unexpected, "write"), { message: "The demo could not complete this action." });
  const cases = [
    [new MemoryApiError("http", { code: "not_found", requestId }), "read", "This record is unavailable for the current session."],
    [new MemoryApiError("http", { code: "validation_error" }), "read", "Check the memory text, source reference and metadata."],
    [new MemoryApiError("validation"), "read", "Check the memory text, source reference and metadata."],
    [new MemoryApiError("http", { code: "revision_conflict", requestId }), "write", "This memory changed. Review the latest text before saving your draft."],
    [new MemoryApiError("http", { code: "idempotency_conflict" }), "write", "This save key belongs to a different draft."],
    [new MemoryApiError("network"), "write", "The write could not be confirmed. Recall the record before retrying."],
    [new MemoryApiError("network"), "read", "Memory is unavailable. Retry this read when the service is ready."],
  ];
  for (const [error, action, expected] of cases) {
    assert.deepEqual(failure(error, action), { message: expected, ...(error.requestId ? { requestId } : {}) });
    assert.equal(memoryFailureCode(error), error.code);
  }
});

test("dashboard settlement and revision helpers keep aborted and equal values inert", () => {
  const signal = new AbortController();
  let effects = 0;
  const apply = () => { effects += 1; };
  whenActive(signal.signal, apply);
  signal.abort();
  whenActive(signal.signal, apply);
  assert.equal(effects, 1, "Aborted dashboard work must not apply its settlement.");

  const current = rereadCurrent.revision;
  whenRevisionChanges(current, current, apply);
  whenRevisionChanges(undefined, undefined, apply);
  assert.equal(effects, 1, "Equal and unchanged legacy revisions must not apply a change.");
  whenRevisionChanges(current, rereadPrevious.revision, apply);
  whenRevisionChanges(current, undefined, apply);
  whenRevisionChanges(undefined, current, apply);
  assert.equal(effects, 4, "Changed or transitioning legacy revisions must apply a change once each.");
});

test("dashboard aborts a held session refresh on expiry and ignores its late success", async (t) => {
  const origin = "https://fixture.invalid";
  const sessionUrl = origin + sessionPath;
  const listUrl = origin + memoryPath + "?user_id=" + scope;
  const saved = contextRecords[0];
  const detail = scopedRead(saved);
  const dashboard = await mountDashboard(t, [saved]);
  const selected = () => dashboard.context().findAllByProps({ "aria-label": "Selected memory IDs" });
  const oldSession = { alias: "Mira", userId: scope, csrf, generation: "save-fixture" };

  const switchFailure = dashboard.stage(sessionUrl);
  await dashboard.press("Switch to Riley");
  await switchFailure(unavailable());
  assert.deepEqual(dashboard.notice(), ["The session could not change. Refresh it before trying again."]);
  const opened = dashboard.stage(detail.url);
  await dashboard.press(saved.text);
  await opened(Response.json(saved, { headers }));
  await act(async () => approvalControl(dashboard).props.onChange({ target: { checked: true } }));
  await dashboard.set("memory-text", draft.text);
  assert.deepEqual(selected().flatMap((list) => list.findAllByType("code").map(({ props }) => props.children)), [saved.id]);

  const refresh = dashboard.stage(sessionUrl);
  await dashboard.press("Refresh session");
  assert.deepEqual(dashboard.requests.at(-1), { ...detail, url: sessionUrl });
  const refreshSignal = dashboard.dispatches.at(-1).signal;
  assert.equal(refreshSignal.aborted, false);
  assert.equal(dashboard.field("memory-text").props.value, draft.text, "the draft remains present while the refresh is pending");
  assert.equal(selected().length, 1);

  const expiry = dashboard.stage(listUrl);
  await dashboard.press("Refresh memories");
  assert.deepEqual(dashboard.requests.at(-1), { ...detail, url: listUrl });
  assert.equal(refreshSignal.aborted, false);
  const dispatchedBeforeExpiry = dashboard.dispatches.length;
  const expiredNotice = ["Your demo session ended. Select an identity to continue."];
  await expiry(Response.json({ error: {
    code: "session_required", message: "Private fixture diagnostic", request_id: requestId,
  } }, { status: 401, headers }));
  assert.equal(refreshSignal.aborted, true, "session expiry must abort the held session refresh");
  assert.ok(dashboard.button("Sign in as Mira") && !dashboard.button(saved.text));
  assert.ok(!dashboard.button("Refresh memories") && !dashboard.button("Save memory") && !dashboard.button("Assemble context"));
  assert.deepEqual(dashboard.notice(), expiredNotice);
  assert.equal(dashboard.dispatches.length, dispatchedBeforeExpiry);

  const oldReply = Response.json({ session: oldSession });
  const parsed = t.mock.method(oldReply, "json");
  await refresh(oldReply);
  assert.equal(parsed.mock.callCount(), 1, "the aborted refresh still delivered and parsed the old session");
  assert.ok(dashboard.button("Sign in as Mira") && !dashboard.button("Refresh memories"),
    "the late session refresh must not restore the expired workspace");
  assert.ok(!dashboard.button("Save memory") && !dashboard.button("Assemble context") && !dashboard.button(saved.text));
  assert.deepEqual(dashboard.notice(), expiredNotice);
  assert.equal(dashboard.dispatches.length, dispatchedBeforeExpiry, "the late session success must not dispatch another list");

  const signIn = dashboard.stage(sessionUrl);
  const list = dashboard.stage(listUrl);
  await dashboard.press("Sign in as Mira");
  assert.deepEqual(dashboard.requests.at(-1), {
    ...detail, method: "POST", url: sessionUrl, csrf: null, body: { alias: "Mira" },
  });
  await signIn(Response.json({ session: { ...oldSession, csrf: "2".repeat(64), generation: "fresh-after-expiry" } }));
  await list(Response.json({ items: [saved], next_cursor: null }, { headers }));
  assert.ok(dashboard.button(saved.text) && dashboard.button("Switch to Riley"));
  assert.equal(dashboard.field("memory-text").props.value, "");
  assert.equal(selected().length, 0);
  assert.ok(!dashboard.button("Assemble context"));
  assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", sessionUrl], ["GET", listUrl], ["POST", sessionUrl], ["GET", listUrl], ["GET", detail.url],
    ["GET", sessionUrl], ["GET", listUrl], ["POST", sessionUrl], ["GET", listUrl],
  ]);
});

for (const [label, status, body] of [
  ["malformed", 200, { session: {
    alias: "Mira", userId: scope, csrf: "synthetic-invalid-token", generation: "obsolete-mira",
  } }],
  ["failed", 503, { error: { code: "unavailable", message: "Synthetic stale session diagnostic", request_id: requestId } }],
]) {
  test(`dashboard keeps a switched identity after a superseded ${label} session refresh`, { timeout: 5_000 }, async (t) => {
    const origin = "https://fixture.invalid";
    const sessionUrl = origin + sessionPath;
    const miraList = origin + memoryPath + "?user_id=" + scope;
    const rileyScope = "demo-riley";
    const rileyList = origin + memoryPath + "?user_id=" + rileyScope;
    const savedMira = { ...draft, id, user_id: scope, created_at: time, updated_at: time };
    const savedRiley = {
      ...savedMira, id: "1822e4f2-45db-48f8-ae7a-c934bc1802a2", user_id: rileyScope, text: "Synthetic switched Riley record",
    };
    const dashboard = await mountDashboard(t, [savedMira]);
    assert.ok(dashboard.button(savedMira.text));

    const refusedSwitch = dashboard.stage(sessionUrl);
    await dashboard.press("Switch to Riley");
    await refusedSwitch(unavailable());
    assert.deepEqual(dashboard.notice(), ["The session could not change. Refresh it before trying again."]);
    assert.ok(dashboard.button(savedMira.text));

    const older = dashboard.stage(sessionUrl);
    await dashboard.press("Refresh session");
    const oldRequest = dashboard.dispatches.at(-1);
    assert.equal(oldRequest.signal.aborted, false);
    assert.ok(dashboard.button(savedMira.text));

    const switched = dashboard.stage(sessionUrl);
    const list = dashboard.stage(rileyList);
    await dashboard.press("Switch to Riley");
    assert.equal(oldRequest.signal.aborted, true, "The replacement switch must abort the previous GET session request");
    assert.ok(dashboard.feedback("Changing identity…"));
    await switched(Response.json({ session: {
      alias: "Riley", userId: rileyScope, csrf: "1".repeat(64), generation: "selected-riley",
    } }));
    await list(Response.json({ items: [savedRiley], next_cursor: null }, { headers }));
    assert.ok(dashboard.button("Switch to Mira") && dashboard.button(savedRiley.text) && !dashboard.button(savedMira.text));
    const unsaved = "Synthetic draft for the newer session";
    await dashboard.set("memory-text", unsaved);

    const stale = Response.json(body, { status, headers });
    const parsed = t.mock.method(stale, "json");
    let statusReads = 0;
    Object.defineProperty(stale, "status", { get() { statusReads += 1; return status; } });
    await older(stale);
    assert.ok(statusReads > 0, "The abort-ignoring fixture delivered the superseded response to the caller");
    assert.equal(parsed.mock.callCount(), status === 200 ? 1 : 0, "The caller uses the expected status or parsing failure");
    assert.ok(dashboard.button("Switch to Mira") && dashboard.button(savedRiley.text) && !dashboard.button(savedMira.text),
      "A superseded session failure cannot erase the replacement identity or its records");
    assert.ok(!dashboard.button("Refresh session") && !dashboard.button("Sign in as Riley"));
    assert.equal(dashboard.field("memory-text").props.value, unsaved, "The newer identity keeps its unsaved draft");

    assert.ok(isDeepStrictEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
      ["GET", sessionUrl], ["GET", miraList], ["POST", sessionUrl], ["GET", miraList],
      ["GET", sessionUrl], ["POST", sessionUrl], ["GET", rileyList],
    ]), "The delayed response cannot cause a session, list or memory request");
    const selectRiley = {
      method: "POST", url: sessionUrl, mode: "same-origin", credentials: "same-origin",
      key: null, csrf, body: { alias: "Riley" },
    };
    const scopedRead = (url) => ({
      method: "GET", url, mode: "same-origin", credentials: "same-origin", key: null, csrf: null, body: undefined,
    });
    assert.ok(isDeepStrictEqual(dashboard.requests, [
      selectRiley, scopedRead(sessionUrl), selectRiley, scopedRead(rileyList),
    ]), "Only the explicit identity selections and scoped reads reach the fixture");
  });
}

test("dashboard aborts the held detail read before switching identities", async (t) => {
  const mira = rereadCurrent;
  const riley = {
    ...mira, id: "1822e4f2-45db-48f8-ae7a-c934bc1802a2", user_id: "demo-riley",
    text: "Synthetic Riley detail after switch",
  };
  const dashboard = await mountDashboard(t, [mira]);
  const miraRead = scopedRead(mira);
  const rileyRead = scopedRead(riley);
  const sessionUrl = "https://fixture.invalid" + sessionPath;
  const miraList = "https://fixture.invalid" + memoryPath + "?user_id=" + mira.user_id;
  const rileyList = "https://fixture.invalid" + memoryPath + "?user_id=" + riley.user_id;
  await dashboard.set("memory-text", "Synthetic old identity draft");
  const oldDetail = dashboard.stage(miraRead.url);
  await dashboard.press(mira.text);
  assert.deepEqual(dashboard.requests, [miraRead]);
  const oldSignal = dashboard.dispatches.at(-1).signal;
  assert.equal(oldSignal.aborted, false);
  assert.equal(dashboard.button("Switch to Riley").props.disabled, false);

  const switching = dashboard.stage(sessionUrl);
  const list = dashboard.stage(rileyList);
  await dashboard.press("Switch to Riley");
  assert.equal(oldSignal.aborted, true, "identity switch must abort the held detail read before its response");
  assert.ok(!dashboard.button(mira.text) && !dashboard.button("Save memory") && !dashboard.button("Save changes"));
  assert.deepEqual(dashboard.requests.at(-1), {
    ...miraRead, method: "POST", url: sessionUrl, csrf, body: { alias: "Riley" },
  });
  await switching(Response.json({ session: {
    alias: "Riley", userId: riley.user_id, csrf: "1".repeat(64), generation: "fresh-detail",
  } }));
  assert.deepEqual(dashboard.requests.at(-1), { ...rileyRead, url: rileyList });
  await list(Response.json({ items: [riley], next_cursor: null }, { headers }));
  const currentDetail = dashboard.stage(rileyRead.url);
  await dashboard.press(riley.text);
  await currentDetail(Response.json(riley, { headers }));
  await oldDetail(Response.json(mira, { headers }));
  assert.ok(!dashboard.button(mira.text) && dashboard.button("Switch to Mira"));
  assert.equal(dashboard.details().findByProps({ className: "record-text" }).props.children, riley.text);
  assert.equal(dashboard.field("edit-text", "details").props.value, riley.text);
  assert.equal(dashboard.field("memory-text").props.value, "");
  assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", sessionUrl], ["GET", miraList], ["GET", miraRead.url], ["POST", sessionUrl],
    ["GET", rileyList], ["GET", rileyRead.url],
  ]);
});

test("dashboard keeps the newest same-scope list when refreshes overlap", { timeout: 5_000 }, async (t) => {
  const initial = { ...draft, id, user_id: scope, created_at: time, updated_at: time };
  const stale = { ...initial, text: "Synthetic superseded list record" };
  const current = { ...initial, text: "Synthetic current list record" };
  const latest = { ...initial, text: "Synthetic final list record" };
  const listUrl = "https://fixture.invalid" + memoryPath + "?user_id=" + scope;
  const dashboard = await mountDashboard(t, [initial]);
  const list = (item) => Response.json({ items: [item], next_cursor: null }, { headers });
  const unsaved = "Synthetic draft while refreshing the same scope";
  const loading = "Loading stored memories…";
  const refresh = async () => {
    const deliver = dashboard.stage(listUrl);
    await dashboard.press("Refresh memories");
    return { deliver, signal: dashboard.dispatches.at(-1).signal };
  };

  assert.ok(dashboard.button(initial.text));
  await dashboard.set("memory-text", unsaved);
  const older = await refresh();
  assert.equal(older.signal.aborted, false);
  const newer = await refresh();
  const olderWasAborted = older.signal.aborted;
  assert.equal(newer.signal.aborted, false);
  assert.ok(dashboard.feedback(loading), "The newest list must be visibly loading");

  await newer.deliver(list(current));
  assert.ok(dashboard.button(current.text), "The newest scoped list must render its record");
  assert.equal(dashboard.feedback(loading), false);
  const deferredSuccess = list(stale);
  const consumedSuccess = t.mock.method(deferredSuccess, "arrayBuffer");
  await older.deliver(deferredSuccess);
  assert.equal(consumedSuccess.mock.callCount(), 1, "The old success reaches the SDK despite the aborted request");
  assert.ok(dashboard.button(current.text) && !dashboard.button(stale.text),
    "Superseded success cannot replace the latest scoped list");
  assert.equal(olderWasAborted, true, "The second refresh must abort the first before either reply");

  const earlier = await refresh();
  assert.equal(earlier.signal.aborted, false);
  const pending = await refresh();
  assert.equal(earlier.signal.aborted, true);
  assert.equal(pending.signal.aborted, false);
  const deferredExpiry = Response.json({ error: {
    code: "session_required", request_id: requestId, message: "Synthetic stale session diagnostic",
  } }, { status: 401, headers });
  const consumedExpiry = t.mock.method(deferredExpiry, "arrayBuffer");
  await earlier.deliver(deferredExpiry);
  assert.equal(consumedExpiry.mock.callCount(), 1, "The superseded refusal reaches the SDK");
  assert.ok(dashboard.button("Switch to Riley") && !dashboard.button("Sign in as Mira"),
    "A superseded session refusal cannot sign out the current workspace");
  assert.ok(dashboard.feedback(loading), "A superseded refusal cannot finish the newer loading state");
  assert.equal(pending.signal.aborted, false);
  assert.ok(dashboard.button(current.text) && !dashboard.button("Retry reading memories"));

  await pending.deliver(list(latest));
  assert.ok(dashboard.button(latest.text) && !dashboard.button(current.text) && !dashboard.button(stale.text));
  assert.equal(dashboard.feedback(loading), false);
  assert.equal(dashboard.field("memory-text").props.value, unsaved);
  const scopedRequest = {
    method: "GET", url: listUrl, mode: "same-origin", credentials: "same-origin", key: null, csrf: null, body: undefined,
  };
  assert.ok(isDeepStrictEqual(dashboard.requests, Array(4).fill(scopedRequest)),
    "Each explicit refresh issues one identical read");
  assert.ok(isDeepStrictEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", "https://fixture.invalid" + sessionPath], ...Array(5).fill(["GET", listUrl]),
  ]), "The workspace performs only the initial reads and the four explicit refreshes");
});

test("dashboard cancels an old list on identity switch and clears the workspace on expiry", async (t) => {
  const savedMira = { ...draft, id, user_id: scope, created_at: time, updated_at: time };
  const rileyScope = "demo-riley";
  const rileyCsrf = "1".repeat(64);
  const savedRiley = { ...savedMira, id: "1822e4f2-45db-48f8-ae7a-c934bc1802a2", user_id: rileyScope,
    text: "Synthetic Riley record" };
  const delayed = { ...savedMira, text: "Synthetic delayed Mira record" };
  const recovered = { ...savedMira, text: "Synthetic re-signed-in Mira record" };
  const dashboard = await mountDashboard(t, [savedMira]);
  const listUrl = (user) => "https://fixture.invalid" + memoryPath + "?user_id=" + user;
  const sessionUrl = "https://fixture.invalid" + sessionPath;
  const list = (record) => Response.json({ items: [record], next_cursor: null }, { headers });
  const session = (alias, userId, csrf, generation) => Response.json({ session: { alias, userId, csrf, generation } });
  const listRequest = (user) => ({ method: "GET", url: listUrl(user), mode: "same-origin", credentials: "same-origin",
    key: null, csrf: null, body: undefined });
  function assertSessionRequest(alias, token) {
    assert.deepEqual(dashboard.requests.at(-1), {
      method: alias ? "POST" : "DELETE", url: sessionUrl, mode: "same-origin", credentials: "same-origin",
      key: null, csrf: token, body: alias ? { alias } : undefined,
    });
    const options = dashboard.dispatches.at(-1);
    const sessionHeaders = new Headers(options.headers);
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(sessionHeaders.get("Authorization"), null);
    assert.equal(sessionHeaders.get("Content-Type"), alias ? "application/json" : null);
  }

  assert.ok(dashboard.button(savedMira.text));
  const unsaved = "Synthetic Mira draft";
  await dashboard.set("memory-text", unsaved);
  const oldList = dashboard.stage(listUrl(scope));
  await dashboard.press("Refresh memories");
  assert.deepEqual(dashboard.requests.at(-1), listRequest(scope));
  const oldSignal = dashboard.dispatches.at(-1).signal;
  assert.equal(oldSignal.aborted, false);

  const switching = dashboard.stage(sessionUrl);
  const newList = dashboard.stage(listUrl(rileyScope));
  await dashboard.press("Switch to Riley");
  assertSessionRequest("Riley", csrf);
  assert.equal(dashboard.feedback("Changing identity…"), true);
  assert.ok(!dashboard.button("Refresh memories") && !dashboard.button("Save memory") && !dashboard.button(savedMira.text),
    "switching hides the previous workspace");
  assert.equal(oldSignal.aborted, true, "switching cancels the previous list before its response settles");
  await switching(session("Riley", rileyScope, rileyCsrf, "riley-fixture"));
  assert.deepEqual(dashboard.requests.at(-1), listRequest(rileyScope));
  await newList(list(savedRiley));
  await oldList(list(delayed));
  assert.ok(dashboard.button(savedRiley.text) && dashboard.button("Switch to Mira"));
  assert.ok(!dashboard.button(savedMira.text) && !dashboard.button(delayed.text), "a late result cannot restore the old scope");
  assert.equal(dashboard.field("memory-text").props.value, "");

  const expiry = dashboard.stage(listUrl(rileyScope));
  await dashboard.press("Refresh memories");
  assert.deepEqual(dashboard.requests.at(-1), listRequest(rileyScope));
  const beforeExpiry = dashboard.dispatches.length;
  await expiry(Response.json({ error: {
    code: "session_required", message: "Private fixture diagnostic", request_id: requestId,
  } }, { status: 401, headers }));
  assert.ok(!dashboard.button("Refresh memories"), "list session expiry must remove the signed-in workspace");
  assert.ok(!dashboard.button(savedRiley.text) && !dashboard.button("Sign out"));
  assert.deepEqual(dashboard.notice(), ["Your demo session ended. Select an identity to continue."]);
  assert.equal(dashboard.dispatches.length, beforeExpiry, "expiry does not automatically sign in or retry a read");

  const invalid = dashboard.stage(sessionUrl);
  await dashboard.press("Sign in as Mira");
  assertSessionRequest("Mira", null);
  const beforeInvalid = dashboard.dispatches.length;
  await invalid(session("Mira", scope, "invalid", "malformed-fixture"));
  assert.ok(!dashboard.button("Refresh memories"));
  assert.equal(dashboard.dispatches.length, beforeInvalid, "malformed identity cannot start a scoped read");
  assert.deepEqual(dashboard.notice(), ["The session could not change. Refresh it before trying again."]);

  const signIn = dashboard.stage(sessionUrl);
  const recoveredList = dashboard.stage(listUrl(scope));
  await dashboard.press("Sign in as Mira");
  assertSessionRequest("Mira", null);
  const freshCsrf = "2".repeat(64);
  await signIn(session("Mira", scope, freshCsrf, "recovered-fixture"));
  assert.deepEqual(dashboard.requests.at(-1), listRequest(scope));
  await recoveredList(list(recovered));
  assert.ok(dashboard.button(recovered.text) && !dashboard.button(savedRiley.text));
  assert.equal(dashboard.field("memory-text").props.value, "");

  const signOut = dashboard.stage(sessionUrl);
  await dashboard.press("Sign out");
  assertSessionRequest(undefined, freshCsrf);
  await signOut(new Response(null, { status: 204 }));
  assert.ok(dashboard.button("Sign in as Mira") && !dashboard.button("Refresh memories"));
  assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", sessionUrl], ["GET", listUrl(scope)], ["GET", listUrl(scope)],
    ["POST", sessionUrl], ["GET", listUrl(rileyScope)], ["GET", listUrl(rileyScope)],
    ["POST", sessionUrl], ["POST", sessionUrl], ["GET", listUrl(scope)], ["DELETE", sessionUrl],
  ], "only the expected session and scoped list requests are dispatched");
});

test("dashboard blocks multiline metadata transfers and directly submitted recall until correction", async (t) => {
  const dashboard = await mountDashboard(t);
  const searchUrl = "https://fixture.invalid" + memoryPath + "/search";
  const query = "synthetic recall";
  const key = "Fixture.Empty";
  const initialValue = "previous filter value";
  const warning = "Enter the metadata key and value on a single line.";
  const field = (id) => dashboard.field(id, "recall");
  const set = (id, value) => dashboard.set(id, value, "recall");
  const warnings = () => dashboard.recall().findAllByProps({ role: "alert" }).map(({ props }) => props.children);
  const checkbox = dashboard.recall().findAllByType("label")
    .find(({ props }) => Array.isArray(props.children) && props.children.includes("Match metadata text")).findByType("input");
  async function transfer(id, handler, fieldName, value) {
    const mime = [];
    let prevented = false;
    await act(async () => field(id).props[handler]({
      [fieldName]: { getData(type) { mime.push(type); return value; } },
      preventDefault() { prevented = true; },
    }));
    assert.deepEqual(mime, ["text/plain"]);
    return prevented;
  }
  await set("query", "  " + query + "  ");
  await act(async () => checkbox.props.onChange({ target: { checked: true } }));
  assert.equal(await transfer("metadata-key", "onPaste", "clipboardData", key), false);
  assert.deepEqual(warnings(), []);
  // The native renderer supplies the input change that follows an accepted paste.
  await set("metadata-key", key);
  await set("metadata-value", initialValue);

  const cases = [
    { id: "metadata-value", handler: "onPaste", fieldName: "clipboardData", text: "first\r\nsecond", correction: initialValue },
    { id: "metadata-key", handler: "onDrop", fieldName: "dataTransfer", text: "first\nsecond", correction: key },
    { id: "metadata-value", handler: "onDrop", fieldName: "dataTransfer", text: "first\rsecond", correction: "" },
  ];
  const baselineDispatches = dashboard.dispatches.length;
  for (const { id, handler, fieldName, text, correction } of cases) {
    const before = field(id).props.value;
    assert.equal(await transfer(id, handler, fieldName, text), true, "multiline metadata input must cancel the transfer");
    assert.equal(field(id).props.value, before);
    assert.deepEqual(warnings(), [warning]);
    assert.equal(dashboard.button("Search").props.disabled, true);
    await dashboard.submitSearch();
    assert.equal(dashboard.dispatches.length, baselineDispatches, "direct form submission must not dispatch while metadata is multiline");
    await set(id, "corrected");
    await set(id, correction);
    assert.deepEqual(warnings(), []);
    assert.equal(dashboard.button("Search").props.disabled, false);
  }

  const saved = { ...rereadCurrent, text: "Synthetic exact empty-value match", metadata: { [key]: "" } };
  const reply = dashboard.stage(searchUrl);
  await dashboard.submitSearch();
  assert.deepEqual(dashboard.requests, [{
    method: "POST", url: searchUrl, mode: "same-origin", credentials: "same-origin",
    key: null, csrf, body: { user_id: scope, query, metadata_equals: { key, value: "" } },
  }]);
  await reply(Response.json({ items: [saved] }, { headers }));
  assert.ok(dashboard.button(saved.text));
  assert.equal(field("metadata-value").props.value, "");
  assert.equal(dashboard.dispatches.length, baselineDispatches + 1);
});

test("dashboard supersedes a filtered recall and retries a correlated read failure", async (t) => {
  const dashboard = await mountDashboard(t);
  const searchUrl = "https://fixture.invalid" + memoryPath + "/search";
  const query = "synthetic notebook";
  const sourceRef = "Fixture.Recall";
  const date = "2026-01-02";
  const metadataKey = "Fixture.Empty";
  const typedQuery = "  " + query + "  ";
  const result = (recordId, text) => ({
    id: recordId, user_id: scope, text, source_ref: sourceRef,
    metadata: { [metadataKey]: "" }, created_at: time, updated_at: time,
  });
  const stale = result(id, "Synthetic obsolete recall");
  const current = result("2344f586-1125-402d-adba-0b9d03d1db25", "Synthetic current recall");
  const explained = (item) => Response.json({
    items: [item], explanation: { mode: "lexical", matched_on: "live_text", source_filter_applied: true },
  }, { headers });
  const read = (filters = {}) => ({
    method: "POST", url: searchUrl, mode: "same-origin", credentials: "same-origin",
    key: null, csrf, body: { user_id: scope, query, ...filters },
  });
  const filtered = read({
    source_ref: sourceRef, created_from: date + "T00:00:00.000Z",
    metadata_equals: { key: metadataKey, value: "" }, explain: true,
  });

  const field = (id) => dashboard.field(id, "recall");
  const set = (id, value) => dashboard.set(id, value, "recall");
  const checkbox = (text) => dashboard.recall().findAllByType("label")
    .find(({ props }) => Array.isArray(props.children) && props.children.includes(text)).findByType("input");
  const check = (label, checked) => act(async () => checkbox(label).props.onChange({ target: { checked } }));
  const showFilters = async (enabled) => {
    await set("search-source", enabled ? sourceRef : "");
    await set("search-date", enabled ? date : "");
    await check("Match metadata text", enabled);
    await check("Explain matches", enabled);
  };
  const hasMessage = (message) => dashboard.recall().findAllByType("p").some(({ props }) => props.children === message);
  const explanations = () => dashboard.recall().findAllByProps({ "aria-label": "Search explanation" });

  await set("query", typedQuery);
  await showFilters(true);
  await set("metadata-key", metadataKey);
  assert.equal(field("metadata-value").props.value, "");
  const oldReply = dashboard.stage(searchUrl);
  await dashboard.submitSearch();
  assert.deepEqual(dashboard.requests, [filtered], "first recall must forward the exact scoped filters and explanation");
  assert.ok(hasMessage("Searching…"));
  const firstSignal = dashboard.dispatches.at(-1).signal;
  assert.equal(firstSignal.aborted, false);

  await showFilters(false);
  const latestReply = dashboard.stage(searchUrl);
  await dashboard.submitSearch();
  assert.deepEqual(dashboard.requests, [filtered, read()], "cleared filters must be omitted from the next scoped recall");
  assert.equal(firstSignal.aborted, true, "the older recall must abort before its response is released");
  await latestReply(Response.json({ items: [] }, { headers }));
  assert.ok(hasMessage("No matching memories."));
  await oldReply(explained(stale));
  assert.ok(hasMessage("No matching memories."), "late results must preserve the current empty state");
  assert.equal(dashboard.button(stale.text), undefined);
  assert.equal(explanations().length, 0, "a superseded reply cannot show its explanation");

  await showFilters(true);
  const refused = dashboard.stage(searchUrl);
  await dashboard.submitSearch();
  assert.deepEqual(dashboard.requests, [filtered, read(), filtered]);
  await refused(unavailable());
  const alert = dashboard.recall().findByProps({ role: "alert" });
  assert.deepEqual(alert.findAllByType("p").map(({ props }) => [props.children].flat().join("")), [
    "Memory is unavailable. Retry this read when the service is ready.",
    "Request " + requestId,
  ]);
  assert.equal(field("query").props.value, typedQuery);
  assert.equal(field("search-source").props.value, sourceRef);
  assert.equal(field("search-date").props.value, date);
  assert.equal(field("metadata-key").props.value, metadataKey);
  assert.equal(field("metadata-value").props.value, "");
  assert.equal(checkbox("Match metadata text").props.checked, true);
  assert.equal(checkbox("Explain matches").props.checked, true);
  assert.equal(dashboard.dispatches.length, 5, "the failed search must not retry or write automatically");

  const retry = dashboard.stage(searchUrl);
  await dashboard.submitSearch();
  assert.deepEqual(dashboard.requests, [filtered, read(), filtered, filtered], "explicit retry must resend the same scoped read");
  await retry(explained(current));
  assert.ok(dashboard.button(current.text));
  assert.ok(!dashboard.button(stale.text));
  assert.deepEqual(explanations().map(({ props }) => [props.children].flat().join("")), [
    "Lexical search checks live memory text. Exact source filter applied.",
  ]);
  assert.equal(dashboard.recall().findAllByProps({ role: "alert" }).length, 0);
  assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", "https://fixture.invalid" + sessionPath],
    ["GET", "https://fixture.invalid" + memoryPath + "?user_id=" + scope],
    ...Array.from({ length: 4 }, () => ["POST", searchUrl]),
  ]);
  for (const dispatch of dashboard.dispatches.slice(2)) {
    assert.equal(new Headers(dispatch.headers).has("Authorization"), false);
    assert.equal(dispatch.signal instanceof AbortSignal, true);
  }
});

test("dashboard clears the workspace when the current recall session expires", async (t) => {
  const dashboard = await mountDashboard(t);
  const sessionUrl = "https://fixture.invalid" + sessionPath;
  const listUrl = "https://fixture.invalid" + memoryPath + "?user_id=" + scope;
  const searchUrl = "https://fixture.invalid" + memoryPath + "/search";
  const query = "synthetic recall";
  const result = { ...draft, id, user_id: scope, text: "Synthetic recall result", created_at: time, updated_at: time };
  const recovered = { ...result, text: "Synthetic recovered list record" };
  const search = {
    method: "POST", url: searchUrl, mode: "same-origin", credentials: "same-origin",
    key: null, csrf, body: { user_id: scope, query, explain: true },
  };
  const explanation = () => dashboard.recall().findAllByProps({ "aria-label": "Search explanation" });
  const explain = () => dashboard.recall().findAllByType("label")
    .find(({ props }) => Array.isArray(props.children) && props.children.includes("Explain matches")).findByType("input");

  await dashboard.set("query", query, "recall");
  await act(async () => explain().props.onChange({ target: { checked: true } }));
  const found = dashboard.stage(searchUrl);
  await dashboard.submitSearch();
  assert.deepEqual(dashboard.requests, [search]);
  await found(Response.json({
    items: [result], explanation: { mode: "lexical", matched_on: "live_text", source_filter_applied: false },
  }, { headers }));
  assert.ok(dashboard.button(result.text));
  assert.equal(explanation().length, 1);
  await dashboard.set("memory-text", draft.text);

  const expire = dashboard.stage(searchUrl);
  await dashboard.submitSearch();
  assert.deepEqual(dashboard.requests, [search, search]);
  assert.equal(dashboard.dispatches.at(-1).signal.aborted, false);
  assert.equal(dashboard.feedback("Searching…"), true);
  assert.equal(dashboard.field("memory-text").props.value, draft.text);
  assert.ok(!dashboard.button(result.text));
  assert.equal(explanation().length, 0);
  const beforeExpiry = dashboard.dispatches.length;
  await expire(Response.json({ error: {
    code: "session_required", message: "Private fixture diagnostic", request_id: requestId,
  } }, { status: 401, headers }));
  assert.ok(!dashboard.button("Refresh memories") && !dashboard.button("Save memory"),
    "current recall session expiry must clear the signed-in workspace");
  assert.ok(!dashboard.button("Sign out") && !dashboard.button(result.text) && dashboard.button("Sign in as Mira"));
  assert.deepEqual(dashboard.notice(), ["Your demo session ended. Select an identity to continue."]);
  assert.equal(dashboard.dispatches.length, beforeExpiry, "expiry must not automatically sign in, read or write");

  const signIn = dashboard.stage(sessionUrl);
  const freshList = dashboard.stage(listUrl);
  await dashboard.press("Sign in as Mira");
  assert.deepEqual(dashboard.requests.at(-1), {
    method: "POST", url: sessionUrl, mode: "same-origin", credentials: "same-origin",
    key: null, csrf: null, body: { alias: "Mira" },
  });
  const sessionRequest = dashboard.dispatches.at(-1);
  assert.equal(sessionRequest.redirect, "error");
  assert.equal(sessionRequest.cache, "no-store");
  assert.equal(new Headers(sessionRequest.headers).has("Authorization"), false);
  await signIn(Response.json({ session: { alias: "Mira", userId: scope, csrf: "2".repeat(64), generation: "fresh-recall" } }));
  assert.deepEqual(dashboard.requests.at(-1), {
    method: "GET", url: listUrl, mode: "same-origin", credentials: "same-origin",
    key: null, csrf: null, body: undefined,
  });
  await freshList(Response.json({ items: [recovered], next_cursor: null }, { headers }));
  assert.ok(dashboard.button(recovered.text) && !dashboard.button(result.text));
  assert.equal(dashboard.field("memory-text").props.value, "");
  assert.equal(dashboard.field("query", "recall").props.value, "");
  assert.equal(explain().props.checked, false);
  assert.equal(explanation().length, 0);
  assert.deepEqual(dashboard.dispatches.map(({ method, url }) => [method, url]), [
    ["GET", sessionUrl], ["GET", listUrl], ["POST", searchUrl], ["POST", searchUrl],
    ["POST", sessionUrl], ["GET", listUrl],
  ]);
});

test("assistant renders ordered results, empty and failure states and ignores stale sessions", async (t) => {
  const ui = await mountDashboard(t, [], { assistant: true });
  assert.equal(ui.button("Check response style"), undefined);
  assert.equal(ui.button("Prepare review"), undefined);
  const label = "Search with assistant";
  const query = "deployment";
  assert.equal(ui.button(label).props.disabled, true);
  await ui.submitAssistant();
  assert.equal(ui.requests.length, 0);
  await ui.set("assistant-query", query, "assistant");
  const finish = ui.stage();
  await ui.submitAssistant(2);
  assert.equal(ui.feedback("Searching with assistant…"), true);
  assert.equal(ui.button(label).props.disabled, true);
  assert.deepEqual(ui.requests, [{ method: "POST", url: "https://fixture.invalid/api/demo/assistant",
    mode: "same-origin", credentials: "same-origin", key: null, csrf, body: { query } }]);
  const items = [
    { id, text: "<b>First</b>", revision: requestId, source_ref: "Page.2" },
    { id: requestId, text: "Second", revision: null, source_ref: null },
  ];
  await finish(Response.json({ items }));
  assert.deepEqual(ui.assistant().findAllByType("li").map((li) => li.findByType("p").props.children),
    items.map((item) => item.text));
  assert.deepEqual(ui.assistant().findAllByType("code").map((node) => node.props.children),
    [id, requestId, "Page.2", requestId]);
  const empty = ui.stage();
  await ui.submitAssistant();
  assert.equal(ui.assistant().findAllByType("li").length, 0);
  await empty(Response.json({ items: [] }));
  assert.equal(ui.feedback("No assistant matches."), true);
  for (const response of [unavailable(), Response.json({ items: null }), new Response(null, { status: 400 })]) {
    const complete = ui.stage();
    await ui.submitAssistant();
    await complete(response);
    assert.equal(ui.assistant().findByProps({ role: "alert" }).props.children,
      response.status === 400 ? "Enter a search up to 1,024 UTF-8 bytes." : "Assistant unavailable. Try the search again.");
    assert.equal(ui.button(label).props.disabled, false);
  }
  const delayed = ui.stage();
  await ui.submitAssistant();
  const signal = ui.dispatches.at(-1).signal;
  const change = ui.stage();
  await ui.press("Switch to Riley");
  assert.equal(signal.aborted, true);
  await change(Response.json({ session: { alias: "Riley", userId: "demo-riley", csrf, generation: "next", assistant: true } }));
  await delayed(new Response(null, { status: 401 }));
  assert.equal(ui.field("assistant-query", "assistant").props.value, "");
  const expired = ui.stage();
  await ui.set("assistant-query", query, "assistant");
  await ui.submitAssistant();
  await expired(new Response(null, { status: 403 }));
  assert.equal(ui.button(label), undefined);
  assert.ok(ui.button("Sign in as Mira"));
});

test("assistant keeps request IDs with the ordered revisions from a single successful search", async (t) => {
  const ui = await mountDashboard(t, [], { assistant: true });
  const codes = () => ui.assistant().findAllByType("code").map((node) => node.props.children);
  const messages = () => ui.assistant().findAllByType("p").map((node) => node.props.children);
  const items = [
    { id, text: "First", revision: requestId, source_ref: null },
    { id: requestId, text: "Second", revision: id, source_ref: null },
  ];
  await ui.set("assistant-query", "deployment", "assistant");
  async function search(response) {
    const finish = ui.stage();
    await ui.submitAssistant();
    assert.deepEqual(codes(), []);
    await finish(response);
  }
  const serviceId = crypto.randomUUID();
  await search(Response.json({ request_id: serviceId, items }));
  assert.deepEqual(codes(), [serviceId, `{${requestId},${id}}`, id, requestId, requestId, id]);
  assert.ok(messages().includes("Only the operator can verify a receipt."));
  await search(Response.json({ request_id: id, items: [] }));
  assert.deepEqual(codes(), [id, "{}"]);
  await search(unavailable());
  assert.deepEqual(codes(), []);
  await search(Response.json({ request_id: serviceId, items: [items[0], { ...items[1], revision: null }] }));
  assert.deepEqual(codes(), [serviceId, id, requestId, requestId]);
  assert.ok(messages().includes("Receipt comparison unavailable."));
  await ui.set("assistant-query", "another", "assistant");
  assert.deepEqual(codes(), []);
});

test("assistant discards success and failure while decoding a previous session's response", async (t) => {
  const ui = await mountDashboard(t, [], { assistant: true });
  for (const alias of ["Riley", "Mira"]) {
    const finish = ui.stage();
    const body = Promise.withResolvers();
    await ui.set("assistant-query", "deployment", "assistant");
    await ui.submitAssistant();
    await finish({ ok: true, status: 200, json: () => body.promise });
    const switchSession = ui.stage();
    await ui.press("Switch to " + alias);
    await switchSession(Response.json({ session: {
      alias, userId: "demo-" + alias.toLowerCase(), csrf, generation: alias, assistant: true,
    } }));
    await act(async () => {
      if (alias === "Riley") body.resolve({ request_id: requestId, items: [{ id, text: "First", revision: null, source_ref: null }] });
      else body.reject(new Error("interrupted read"));
    });
    assert.equal(ui.assistant().findAllByType("li").length, 0);
    assert.equal(ui.assistant().findAllByType("code").length, 0);
    assert.equal(ui.assistant().findAllByProps({ role: "alert" }).length, 0);
    assert.equal(ui.field("assistant-query", "assistant").props.value, "");
  }
});

test("assistant inspects only revisioned matches and handles missing, stale and unavailable evidence", async (t) => {
  const ui = await mountDashboard(t, [], { assistant: true });
  const label = "Inspect evidence";
  const search = ui.stage();
  await ui.set("assistant-query", "deployment", "assistant");
  await ui.submitAssistant();
  await search(Response.json({ items: [
    { id, revision: requestId, text: "First", source_ref: null },
    { id: requestId, revision: null, text: "Second", source_ref: null },
  ] }));
  const rows = ui.assistant().findAllByType("li");
  assert.equal(rows[1].findAllByType("button").length, 0);
  const populated = ui.stage();
  await ui.press(label);
  await ui.press(label);
  assert.equal(ui.feedback("Loading evidence…"), true);
  assert.equal(ui.button(label).props.disabled, true);
  assert.equal(ui.requests.length, 2);
  assert.deepEqual(ui.requests[1], { method: "POST", url: "https://fixture.invalid/api/demo/assistant/inspect",
    mode: "same-origin", credentials: "same-origin", key: null, csrf, body: { id, revision: requestId } });
  const current = { revision: requestId, evidence_refs: ["Page.2", "Page.1"] };
  await populated(Response.json({ current, retained: [{ revision: id, evidence_refs: ["Page.3"] }] }));
  const group = () => ui.assistant().findByProps({ "aria-label": "Revision evidence" });
  assert.deepEqual(group().findAllByType("code").map((node) => node.props.children),
    [requestId, "Page.2", "Page.1", id, "Page.3"]);
  for (const reply of [unavailable(), Response.json({ current: { ...current, revision: id }, retained: [] }),
    Response.json({ current, retained: null }), Response.json({ current, retained: [{ revision: null }] }),
    Response.json({ current, retained: [{ revision: id }] }),
    Response.json({ current, retained: [{ revision: id, evidence_refs: [{}] }] }), new Response(null, { status: 404 })]) {
    const finish = ui.stage();
    await ui.press(label);
    assert.equal(ui.assistant().findAllByProps({ role: "group" }).length, 0);
    await finish(reply);
    assert.equal(ui.assistant().findByProps({ role: "alert" }).props.children,
      reply.status === 404 ? "This match is no longer current. Search again." : "Evidence unavailable. Try again.");
  }
  const empty = ui.stage();
  await ui.press(label);
  await empty(Response.json({ current: { revision: requestId, evidence_refs: [] }, retained: [] }));
  assert.equal(group().findByType("p").props.children, "No retained revisions.");
  assert.ok(group().findAllByType("div").some((node) => node.props.children === "No evidence IDs."));
  const expired = ui.stage();
  await ui.press(label);
  await expired(new Response(null, { status: 401 }));
  assert.equal(ui.button(label), undefined);
  assert.ok(ui.button("Sign in as Mira"));
});

test("assistant cancels inspection on query change and ignores a late response or decode failure", async (t) => {
  const ui = await mountDashboard(t, [], { assistant: true });
  for (const phase of ["fetch", "decode", "failure"]) {
    const search = ui.stage();
    await ui.set("assistant-query", "deployment", "assistant");
    await ui.submitAssistant();
    await search(Response.json({ items: [{ id, revision: requestId, text: "First", source_ref: null }] }));
    const finish = ui.stage();
    await ui.press("Inspect evidence");
    const signal = ui.dispatches.at(-1).signal;
    const body = Promise.withResolvers();
    if (phase !== "fetch") await finish({ ok: true, status: 200, json: () => body.promise });
    await ui.set("assistant-query", "other", "assistant");
    assert.equal(signal.aborted, true);
    if (phase === "fetch") await finish(new Response(null, { status: 403 }));
    else await act(async () => {
      if (phase === "decode") body.resolve({ current: { revision: requestId, evidence_refs: [] }, retained: [] });
      else body.reject(new Error("interrupted read"));
    });
    assert.equal(ui.assistant().findAllByType("li").length, 0);
    assert.equal(ui.assistant().findAllByType("code").length, 0);
    assert.equal(ui.assistant().findAllByProps({ role: "alert" }).length, 0);
  }
});

const checkStyle = "Check response style";
const savedStyle = { state: "live", id, revision: requestId, text: "<b>Synthetic style</b>" };

test("assistant reads a response style on demand and distinguishes absence, retirement and failed reads", async t => {
  const ui = await mountDashboard(t, [], { assistant: true, preference: true });
  assert.equal(ui.button("Prepare review"), undefined);
  const group = () => ui.assistant().findByProps({ "aria-label": "Response style" });
  const codes = () => group().findAllByType("code").map(node => node.props.children);
  assert.equal(ui.requests.length, 0);
  const live = ui.stage();
  await ui.press(checkStyle);
  await ui.press(checkStyle);
  assert.ok(ui.feedback("Loading response style…"));
  assert.equal(ui.button(checkStyle).props.disabled, true);
  assert.deepEqual(ui.requests, [{ method: "POST", url: "https://fixture.invalid/api/demo/assistant/preference",
    mode: "same-origin", credentials: "same-origin", key: null, csrf, body: {} }]);
  const options = ui.dispatches.at(-1);
  assert.equal(options.cache, "no-store");
  assert.equal(options.redirect, "error");
  assert.equal(new Headers(options.headers).get("Content-Type"), "application/json");
  await live(Response.json(savedStyle));
  assert.deepEqual(codes(), [id, requestId]);
  assert.equal(group().findByType("p").props.children, savedStyle.text);
  for (const reply of [unavailable(), new Response(null, { status: 404 }), new Response("invalid"),
    Response.json({ state: "absent", text: savedStyle.text }), Response.json({ state: "unknown" }),
    Response.json({ ...savedStyle, id: "invalid" }), Response.json({ ...savedStyle, revision: 1 }),
    Response.json({ ...savedStyle, text: " " }), Response.json({ ...savedStyle, key: id })]) {
    const finish = ui.stage();
    await ui.press(checkStyle);
    assert.deepEqual(codes(), []);
    assert.equal(group().findAllByProps({ role: "alert" }).length, 0);
    await finish(reply);
    assert.equal(group().findByProps({ role: "alert" }).props.children, reply.status === 404
      ? "The response style changed or this service does not support it. Check again." : "Response style unavailable. Try again.");
    assert.equal(ui.button(checkStyle).props.disabled, false);
  }
  for (const [state, message] of [["absent", "No response style saved."],
    ["retired", "This response style was retired and cannot be reused."]]) {
    const finish = ui.stage();
    await ui.press(checkStyle);
    await finish(Response.json({ state }));
    assert.ok(ui.feedback(message));
  }
  const expired = ui.stage();
  await ui.press(checkStyle);
  await expired(new Response(null, { status: 401 }));
  assert.ok(ui.button("Sign in as Mira"));
});

test("assistant clears response style on save and ignores late reads after switching sessions", async t => {
  const ui = await mountDashboard(t, [], { assistant: true, preference: true });
  const live = ui.stage();
  await ui.press(checkStyle);
  await live(Response.json(savedStyle));
  const saved = ui.stage();
  const confirmed = ui.stage();
  await ui.set("memory-text", draft.text);
  await ui.submit();
  await saved(receipt());
  await confirmed(record());
  assert.ok(ui.feedback("Memory saved."));
  assert.equal(ui.assistant().findAllByType("code").length, 0);
  for (const [phase, alias] of [["fetch", "Riley"], ["decode", "Mira"], ["failure", "Riley"]]) {
    const finish = ui.stage();
    await ui.press(checkStyle);
    const signal = ui.dispatches.at(-1).signal;
    const body = Promise.withResolvers();
    if (phase !== "fetch") await finish({ status: 200, json: () => body.promise });
    const change = ui.stage();
    await ui.press("Switch to " + alias);
    assert.equal(signal.aborted, true);
    await change(Response.json({ session: {
      alias, userId: "demo-" + alias.toLowerCase(), csrf, generation: alias, assistant: true, preference: true,
    } }));
    if (phase === "fetch") await finish(new Response(null, { status: 401 }));
    else await act(async () => {
      if (phase === "decode") body.resolve(savedStyle);
      else body.reject(new Error("interrupted read"));
    });
    assert.equal(ui.assistant().findAllByType("code").length, 0);
    assert.equal(ui.assistant().findAllByProps({ role: "alert" }).length, 0);
  }
  const expired = ui.stage();
  await ui.press(checkStyle);
  await expired(new Response(null, { status: 403 }));
  assert.ok(ui.button("Sign in as Mira"));
});

const reviewSession = { assistant: true, preference: true, preferenceReview: true };
const prepareReview = "Prepare review";
const cancelReview = "Cancel review";
const proposal = "  <i>Short paragraphs</i>\nplease.  ";
const styleReview = () => ({
  current: savedStyle, text: proposal, handle: "34da4bf4-8489-448a-ac03-7b9e5f894d27",
  expires_at: new Date(Date.now() + 60_000).toISOString(),
});

const previewSession = { ...reviewSession, preferenceDeletePreview: true };
const previewStyle = "Preview response style deletion";
const stylePreview = {
  id, revision: requestId, text: savedStyle.text,
  warning: "Deleting this response style would remove its text, evidence and retained history and permanently retire its key. This preview does not check holds, reserve the revision or authorize deletion.",
};

async function checkSavedStyle(ui, value = savedStyle) {
  const done = ui.stage();
  await ui.press(checkStyle);
  await done(Response.json(value));
}

test("deletion preview requires an explicit capability and a checked live response style", async t => {
  const ui = await mountDashboard(t, [], reviewSession);
  await checkSavedStyle(ui);
  assert.equal(ui.button(previewStyle), undefined);
  for (const [alias, flags] of [["Riley", { preferenceDeletePreview: "true" }], ["Mira", { preferenceReview: false }], ["Riley", {}]]) {
    const change = ui.stage();
    await ui.press("Switch to " + alias);
    await change(Response.json({ session: {
      alias, userId: "demo-" + alias.toLowerCase(), csrf, generation: alias, ...previewSession, ...flags,
    } }));
    assert.equal(ui.button(previewStyle), undefined);
    for (const state of ["absent", "retired"]) {
      await checkSavedStyle(ui, { state });
      assert.equal(ui.button(previewStyle), undefined);
    }
    await checkSavedStyle(ui);
    if (Object.keys(flags).length) assert.equal(ui.button(previewStyle), undefined);
    else assert.ok(ui.button(previewStyle));
  }
  await reviewStyle(ui);
  assert.ok(ui.button(cancelReview));
  assert.equal(ui.button(previewStyle), undefined);
});

test("deletion preview sends one protected read, never a review handle or a change", async t => {
  const ui = await mountDashboard(t, [], previewSession);
  await checkSavedStyle(ui);
  const finish = ui.stage();
  const preview = ui.button(previewStyle);
  const click = preview.props.onClick;
  await act(async () => { click(); click(); });
  assert.ok(ui.feedback("Loading deletion preview…"));
  assert.equal(preview.props["aria-disabled"], true);
  assert.equal(ui.button(checkStyle).props.disabled, true);
  await ui.press(prepareReview);
  await ui.press(checkStyle);
  assert.deepEqual(ui.requests.slice(1), [{
    url: "https://fixture.invalid/api/demo/assistant/preference/preview-delete",
    method: "POST", mode: "same-origin", credentials: "same-origin", key: null, csrf, body: { id, revision: requestId },
  }]);
  const options = ui.dispatches.at(-1);
  assert.equal(options.cache, "no-store");
  assert.equal(options.redirect, "error");
  assert.equal(new Headers(options.headers).get("Content-Type"), "application/json");
  await finish(Response.json(stylePreview));
  assert.ok(ui.feedback(stylePreview.warning));
  assert.equal(preview.props["aria-disabled"], false);
  assert.equal(ui.assistant().findByProps({ className: "record-text" }).props.children, savedStyle.text);
  assert.deepEqual(ui.assistant().findAllByType("code").map(el => el.props.children), [id, requestId]);
  for (const label of [cancelReview, confirmStyle, reconcileStyle]) assert.equal(ui.button(label), undefined);
  assert.equal(ui.requests.length, 2);
  await ui.set("proposed-style", proposal, "assistant");
  assert.equal(ui.feedback(stylePreview.warning), false);
  const repeat = ui.stage();
  await ui.press(previewStyle);
  await repeat(Response.json(stylePreview));
  assert.ok(ui.feedback(stylePreview.warning));
  const read = ui.stage();
  await ui.press(checkStyle);
  assert.equal(ui.feedback(stylePreview.warning), false);
  await read(Response.json(savedStyle));
  const saved = ui.stage();
  const confirmed = ui.stage();
  await ui.set("memory-text", draft.text);
  await ui.submit();
  await saved(receipt());
  await confirmed(record());
  assert.equal(ui.button(previewStyle), undefined);
});

test("deletion preview rejects stale or malformed replies and requires a fresh check", async t => {
  const ui = await mountDashboard(t, [], { ...previewSession, preferenceConfirm: true });
  for (const response of [unavailable(), new Response(null, { status: 404 }), new Response(JSON.stringify(stylePreview)),
    new Response("invalid", { headers: { "Content-Type": "application/json" } }),
    ...[{ id: requestId }, { revision: id }, { text: "Other" }, { warning: "Other" }, { handle: id }]
      .map(patch => Response.json({ ...stylePreview, ...patch }))]) {
    await checkSavedStyle(ui);
    const finish = ui.stage();
    await ui.press(previewStyle);
    await finish(response);
    assert.equal(ui.assistant().findByProps({ role: "alert" }).props.children, response.status === 404
      ? "The response style changed or this service does not support it. Check again."
      : "Deletion preview unavailable. Check the response style and try again.");
    assert.equal(ui.assistant().findAllByType("code").length, 0);
    assert.equal(ui.button(previewStyle), undefined);
    assert.equal(ui.button(confirmStyle), undefined);
  }
  await checkSavedStyle(ui);
  const finish = ui.stage();
  await ui.press(previewStyle);
  await finish(Response.json(stylePreview));
  assert.ok(ui.feedback(stylePreview.warning));
  assert.equal(ui.button(confirmStyle), undefined);
  const expired = ui.stage();
  await ui.press(previewStyle);
  await expired(new Response(null, { status: 403 }));
  assert.ok(ui.button("Sign in as Mira"));
  assert.equal(ui.feedback(stylePreview.warning), false);
});

test("switching sessions drops a deletion preview during fetch or response decoding", async t => {
  const ui = await mountDashboard(t, [], previewSession);
  for (const alias of ["Riley", "Mira"]) {
    await checkSavedStyle(ui);
    const finish = ui.stage();
    await ui.press(previewStyle);
    const signal = ui.dispatches.at(-1).signal;
    const body = Promise.withResolvers();
    if (alias === "Mira") await finish({ status: 200, headers: new Headers({ "Content-Type": "application/json" }), json: () => body.promise });
    const change = ui.stage();
    await ui.press("Switch to " + alias);
    assert.equal(signal.aborted, true);
    await change(Response.json({ session: {
      alias, userId: "demo-" + alias.toLowerCase(), csrf, generation: alias, ...previewSession,
    } }));
    if (alias === "Mira") await act(async () => body.resolve(stylePreview));
    else await finish(new Response(null, { status: 401 }));
    assert.equal(ui.feedback(stylePreview.warning), false);
    assert.equal(ui.button(previewStyle), undefined);
    assert.equal(ui.assistant().findAllByType("code").length, 0);
  }
});

const deletionSession = { ...previewSession, preferenceDeleteReview: true, preferenceConfirm: true };
const prepareDeletion = "Prepare deletion review";
const deletionReview = () => ({
  current: savedStyle, action: "delete", handle: styleReview().handle, expires_at: styleReview().expires_at,
  warning: stylePreview.warning.replace("This preview", "This review"),
});

async function previewSavedStyle(ui) {
  await checkSavedStyle(ui);
  assert.equal(ui.button(prepareDeletion), undefined);
  const preview = ui.stage();
  await ui.press(previewStyle);
  await preview(Response.json(stylePreview));
  assert.ok(ui.feedback(stylePreview.warning));
}

test("dashboard prepares a deletion only after preview and cancels without dispatching a change", async t => {
  const ui = await mountDashboard(t, [], deletionSession);
  await previewSavedStyle(ui);
  await ui.set("proposed-style", proposal, "assistant");
  assert.equal(ui.button(prepareDeletion), undefined);
  await previewSavedStyle(ui);
  const finish = ui.stage();
  const click = ui.button(prepareDeletion).props.onClick;
  await act(async () => { click(); click(); });
  assert.ok(ui.feedback("Preparing deletion review…"));
  assert.equal(ui.button(checkStyle).props.disabled, true);
  assert.equal(ui.button(prepareReview).props.disabled, true);
  const path = "https://fixture.invalid/api/demo/assistant/preference";
  const common = { method: "POST", mode: "same-origin", credentials: "same-origin", key: null, csrf };
  assert.deepEqual(ui.requests.slice(4), [{ ...common, url: path + "/prepare-delete", body: { id, revision: requestId } }]);
  const review = deletionReview();
  await finish(Response.json(review));
  assert.ok(ui.feedback(review.warning));
  assert.equal(ui.assistant().findByType("time").props.dateTime, review.expires_at);
  assert.equal(ui.assistant().findByProps({ className: "record-text" }).props.children, savedStyle.text);
  assert.deepEqual(ui.assistant().findAllByType("code").map(item => item.props.children), [id, requestId]);
  for (const label of [previewStyle, prepareDeletion, confirmStyle, reconcileStyle]) assert.equal(ui.button(label), undefined);
  const cancel = ui.stage();
  await ui.press(cancelReview);
  await cancel(new Response(null, { status: 204 }));
  assert.deepEqual(ui.requests.slice(5), [{ ...common, url: path + "/cancel", body: { handle: review.handle } }]);
  assert.ok(ui.feedback("Review cancelled. No changes saved."));
  assert.equal(ui.field("proposed-style", "assistant").props.value, proposal);
  assert.equal(ui.button(cancelReview), undefined);
  assert.equal(ui.assistant().findAllByType("code").length, 0);
});

test("editing a draft or losing a cancellation reply drops the deletion review without a retry", async t => {
  const ui = await mountDashboard(t, [], deletionSession);
  for (const cancel of [false, true]) {
    await previewSavedStyle(ui);
    const finish = ui.stage();
    await ui.press(prepareDeletion);
    await finish(Response.json(deletionReview()));
    assert.ok(ui.button(cancelReview));
    if (cancel) {
      const done = ui.stage();
      await ui.press(cancelReview);
      await done(unavailable());
      assert.equal(ui.assistant().findByProps({ role: "alert" }).props.children,
        "Cancellation unconfirmed. The review may remain until expiry.");
    } else {
      await ui.set("proposed-style", proposal, "assistant");
    }
    for (const label of [previewStyle, prepareDeletion, confirmStyle, reconcileStyle, cancelReview]) assert.equal(ui.button(label), undefined);
    assert.equal(ui.assistant().findAllByType("code").length, 0);
  }
  assert.equal(ui.requests.length, 7);
  assert.ok(ui.requests.at(-1).url.endsWith("/preference/cancel"));
});

test("deletion preparation rejects stale and unsafe reviews and explains pending confirmation", async t => {
  const ui = await mountDashboard(t, [], deletionSession);
  const generic = "Deletion review unavailable. Check the response style and try again.";
  const replies = [
    [styleError(409, "preference_pending"), "An earlier confirmation is pending. Wait for it to finish. If needed, reconcile on the original page. If that page was closed or reloaded, consult the operator."],
    [new Response(null, { status: 404 }), "The response style changed or this service does not support it. Check again."],
    [styleError(409, "unchanged")], [unavailable()], [new Response(JSON.stringify(deletionReview()))],
    ...[{ current: { state: "retired" } }, { current: { state: "absent" } }, { current: { ...savedStyle, text: "changed" } },
      { current: { ...savedStyle, id: requestId } }, { current: { ...savedStyle, revision: id } },
      { action: "put" }, { handle: "invalid" }, { warning: stylePreview.warning }, { text: proposal },
      { expires_at: "bad" }, { expires_at: time }, { expires_at: new Date(Date.now() + 600_000).toISOString() }]
      .map(patch => [Response.json({ ...deletionReview(), ...patch })]),
  ];
  for (const [reply, message = generic] of replies) {
    await previewSavedStyle(ui);
    const finish = ui.stage();
    await ui.press(prepareDeletion);
    await finish(reply);
    assert.equal(ui.assistant().findByProps({ role: "alert" }).props.children, message);
    for (const label of [previewStyle, prepareDeletion, confirmStyle, reconcileStyle, cancelReview]) assert.equal(ui.button(label), undefined);
    assert.equal(ui.assistant().findAllByType("code").length, 0);
  }
  assert.equal(ui.requests.length, 3 * replies.length);
});

test("deletion reviews require a new capability and clear on expiry and session changes", async t => {
  const ui = await mountDashboard(t, [], previewSession);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  async function change(alias, capability) {
    const finish = ui.stage();
    await ui.press("Switch to " + alias);
    await finish(Response.json({ session: {
      alias, userId: "demo-" + alias.toLowerCase(), csrf, generation: alias, ...previewSession, preferenceDeleteReview: capability,
    } }));
  }
  await previewSavedStyle(ui);
  assert.equal(ui.button(prepareDeletion), undefined);
  await change("Riley", "true");
  await previewSavedStyle(ui);
  assert.equal(ui.button(prepareDeletion), undefined);
  await change("Mira", true);
  await previewSavedStyle(ui);
  const finish = ui.stage();
  await ui.press(prepareDeletion);
  await finish(Response.json(deletionReview()));
  assert.ok(ui.button(cancelReview));
  await act(async () => t.mock.timers.tick(60_000));
  assert.ok(ui.feedback("Review expired. Prepare a new review."));
  assert.equal(ui.button(cancelReview), undefined);
  assert.equal(ui.assistant().findAllByType("code").length, 0);
  await previewSavedStyle(ui);
  const late = ui.stage();
  await ui.press(prepareDeletion);
  const signal = ui.dispatches.at(-1).signal;
  const body = Promise.withResolvers();
  await late({ status: 200, headers: new Headers({ "Content-Type": "application/json" }), json: () => body.promise });
  await change("Riley", true);
  assert.ok(signal.aborted);
  await act(async () => body.resolve(deletionReview()));
  assert.equal(ui.button(cancelReview), undefined);
  assert.equal(ui.assistant().findAllByType("code").length, 0);
});

test("dashboard prepares an exact response style and cancels only by session handle", async t => {
  const ui = await mountDashboard(t, [], reviewSession);
  const group = () => ui.assistant().findByProps({ "aria-label": "Response style" });
  assert.equal(ui.button(prepareReview).props.disabled, true);
  await ui.set("proposed-style", proposal, "assistant");
  const prepared = ui.stage();
  await ui.press(prepareReview);
  await ui.press(prepareReview);
  await ui.press(checkStyle);
  assert.ok(ui.feedback("Preparing review…"));
  assert.equal(ui.field("proposed-style", "assistant").props.disabled, true);
  const path = "https://fixture.invalid/api/demo/assistant/preference";
  const common = { method: "POST", mode: "same-origin", credentials: "same-origin", key: null, csrf };
  assert.deepEqual(ui.requests, [{ ...common, url: path + "/prepare", body: { text: proposal } }]);
  const review = styleReview();
  await prepared(Response.json(review));
  assert.deepEqual(group().findAllByProps({ className: "record-text" }).map(item => item.props.children), [savedStyle.text, proposal]);
  assert.deepEqual(group().findAllByType("code").map(item => item.props.children), [id, requestId]);
  assert.equal(group().findByType("time").props.dateTime, review.expires_at);
  assert.equal(ui.button("Confirm response style"), undefined);
  assert.equal(group().findAllByType("i").length, 0);
  assert.equal(ui.button(checkStyle).props.disabled, true);
  assert.equal(ui.button(prepareReview).props.disabled, true);
  const cancelled = ui.stage();
  await ui.press(cancelReview);
  assert.ok(ui.feedback("Cancelling review…"));
  assert.equal(ui.button(cancelReview), undefined);
  assert.equal(ui.requests.length, 2);
  assert.deepEqual(ui.requests[1], { ...common, url: path + "/cancel", body: { handle: review.handle } });
  await cancelled(new Response(null, { status: 204 }));
  assert.ok(ui.feedback("Review cancelled. No changes saved."));
  assert.equal(ui.field("proposed-style", "assistant").props.value, "");
  assert.equal(group().findAllByType("code").length, 0);
});

test("dashboard discards reviews on edits, expiry and dashboard saves without applying them", async t => {
  const ui = await mountDashboard(t, [], reviewSession);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  async function prepare(current) {
    await ui.set("proposed-style", proposal, "assistant");
    const finish = ui.stage();
    await ui.press(prepareReview);
    await finish(Response.json({ ...styleReview(), current }));
    assert.ok(ui.button(cancelReview));
  }
  await prepare({ state: "absent" });
  assert.ok(ui.feedback("No response style saved."));
  await ui.set("proposed-style", "A new draft", "assistant");
  assert.equal(ui.button(cancelReview), undefined);
  assert.equal(ui.feedback("No response style saved."), false);
  await prepare(savedStyle);
  await act(async () => t.mock.timers.tick(60_000));
  assert.ok(ui.feedback("Review expired. Prepare a new review."));
  assert.equal(ui.button(cancelReview), undefined);
  assert.equal(ui.assistant().findAllByType("code").length, 0);
  await prepare(savedStyle);
  assert.equal(ui.requests.length, 3);
  const saved = ui.stage();
  const confirmed = ui.stage();
  await ui.set("memory-text", draft.text);
  await ui.submit();
  await saved(receipt());
  await confirmed(record());
  assert.equal(ui.button(cancelReview), undefined);
  assert.equal(ui.field("proposed-style", "assistant").props.value, "");
});

test("dashboard rejects unsafe review replies, handles cancellation uncertainty and ignores late responses", async t => {
  const ui = await mountDashboard(t, [], reviewSession);
  await ui.set("proposed-style", proposal, "assistant");
  const errors = [
    [400, "Check the proposed text and shorten it if needed."],
    [413, "Check the proposed text and shorten it if needed."],
    [409, "Review unavailable. Check the response style and try again."],
    [404, "The response style changed or this service does not support it. Check again."],
  ];
  for (const patch of [{ handle: id.toUpperCase() }, { expires_at: time }, { expires_at: "bad" },
    { expires_at: new Date(Date.now() + 600_000).toISOString() }, { key: id }, { current: { state: "retired" } },
    { current: { ...savedStyle, text: proposal } }, { current: { state: "absent", id } }, { text: proposal.trim() }]) {
    errors.push([200, "Review unavailable. Check the response style and try again.", patch]);
  }
  for (const [status, message, patch] of errors) {
    const finish = ui.stage();
    await ui.press(prepareReview);
    await finish(Response.json({ ...styleReview(), ...patch }, { status }));
    assert.equal(ui.assistant().findByProps({ role: "alert" }).props.children, message);
    assert.equal(ui.button(cancelReview), undefined);
    assert.equal(ui.assistant().findAllByType("code").length, 0);
  }
  const prepared = ui.stage();
  await ui.press(prepareReview);
  await prepared(Response.json(styleReview()));
  const cancel = ui.stage();
  await ui.press(cancelReview);
  await cancel(unavailable());
  assert.equal(ui.assistant().findByProps({ role: "alert" }).props.children,
    "Cancellation unconfirmed. The review may remain until expiry.");
  assert.equal(ui.button(cancelReview), undefined);
  const late = ui.stage();
  await ui.press(prepareReview);
  const signal = ui.dispatches.at(-1).signal;
  const change = ui.stage();
  await ui.press("Switch to Riley");
  assert.equal(signal.aborted, true);
  await change(Response.json({ session: { alias: "Riley", userId: "demo-riley", csrf, generation: "other", ...reviewSession } }));
  await late(Response.json(styleReview()));
  assert.equal(ui.button(cancelReview), undefined);
  assert.equal(ui.field("proposed-style", "assistant").props.value, "");
  await ui.set("proposed-style", "A separate proposal", "assistant");
  const expired = ui.stage();
  await ui.press(prepareReview);
  await expired(new Response(null, { status: 403 }));
  assert.ok(ui.button("Sign in as Mira"));
});

const confirmSession = { ...reviewSession, preferenceConfirm: true };
const confirmStyle = "Confirm response style";
const reconcileStyle = "Reconcile response style";
const createdStyle = { outcome: "created", id, revision: id, sequence: "1" };
const correctedStyle = { outcome: "corrected", id, revision: contextRecords[0].revision, sequence: "2" };
const styleError = (status, code) => Response.json({ error: { code, message: "Private", request_id: requestId } }, { status });

test("dashboard explains pending confirmation without recovering it from a new page", async t => {
  const ui = await mountDashboard(t, [], confirmSession);
  await ui.set("proposed-style", proposal, "assistant");
  const fallback = "Review unavailable. Check the response style and try again.";
  const pending = styleError(409, "preference_pending");
  const conflicts = [
    [pending, "An earlier confirmation is pending. Wait for it to finish. If needed, reconcile on the original page. If that page was closed or reloaded, consult the operator."],
    [styleError(409, "unchanged"), "This response style is already saved. Edit the proposal."],
    [styleError(409, "source_review_required"), "Before editing, check the creation source in Memory details and use Inspect evidence for evidence IDs. If you need help, consult the operator."],
    [styleError(409, "unknown"), fallback],
    [Response.json({ error: { code: "preference_pending" }, handle: id }, { status: 409 }), fallback],
    [new Response(await pending.clone().text(), { status: 409 }), fallback],
    [new Response(null, { status: 409 }), fallback],
    [new Response("invalid", { status: 409, headers: { "Content-Type": "application/json" } }), fallback],
  ];
  for (const [response, message] of conflicts) {
    const finish = ui.stage();
    await ui.press(prepareReview);
    await finish(response);
    assert.equal(ui.assistant().findByProps({ role: "alert" }).props.children, message);
    assert.equal(ui.field("proposed-style", "assistant").props.value, proposal);
    assert.equal(ui.button(confirmStyle), undefined);
    assert.equal(ui.button(reconcileStyle), undefined);
    assert.equal(ui.button(cancelReview), undefined);
  }
  assert.equal(ui.requests.length, conflicts.length);
  for (const call of ui.requests) {
    assert.ok(call.url.endsWith("/preference/prepare"));
    assert.deepEqual(call.body, { text: proposal });
  }
  const read = ui.stage();
  await ui.press(checkStyle);
  await read(styleError(409, "preference_pending"));
  assert.equal(ui.assistant().findByProps({ role: "alert" }).props.children, "Response style unavailable. Try again.");

  const late = ui.stage();
  await ui.press(prepareReview);
  const body = Promise.withResolvers();
  await late({ status: 409, headers: pending.headers, json: () => body.promise });
  const change = ui.stage();
  await ui.press("Switch to Riley");
  await change(Response.json({ session: { alias: "Riley", userId: "demo-riley", csrf, generation: "other", ...confirmSession } }));
  await act(async () => body.resolve(await styleError(409, "preference_pending").json()));
  assert.equal(ui.assistant().findAllByProps({ role: "alert" }).length, 0);
  assert.equal(ui.field("proposed-style", "assistant").props.value, "");
});

async function reviewStyle(ui, current = savedStyle) {
  await ui.set("proposed-style", proposal, "assistant");
  const finish = ui.stage();
  await ui.press(prepareReview);
  const review = { ...styleReview(), current };
  await finish(Response.json(review));
  return review;
}

test("dashboard confirms one response style by handle and locks competing writes and identity changes", async t => {
  const ui = await mountDashboard(t, [], confirmSession);
  const review = await reviewStyle(ui, { state: "absent" });
  const finish = ui.stage();
  const click = ui.button(confirmStyle).props.onClick;
  await act(async () => { click(); click(); });
  assert.equal(ui.button(confirmStyle), undefined);
  assert.equal(ui.button(cancelReview), undefined);
  assert.ok(ui.feedback("Saving response style…"));
  for (const label of ["Sign out", "Switch to Riley", "Save memory", prepareReview, checkStyle]) {
    assert.equal(ui.button(label).props.disabled, true);
  }
  await ui.press("Sign out");
  await ui.press(checkStyle);
  await ui.press("Refresh memories");
  assert.equal(ui.requests.length, 2);
  assert.deepEqual(ui.requests[1], {
    method: "POST", mode: "same-origin", credentials: "same-origin",
    url: "https://fixture.invalid/api/demo/assistant/preference/confirm", key: null, csrf, body: { handle: review.handle },
  });
  const call = ui.dispatches.find(r => r.url.endsWith("/confirm"));
  assert.equal(call.cache, "no-store");
  assert.equal(call.redirect, "error");
  assert.equal(new Headers(call.headers).get("Content-Type"), "application/json");
  assert.equal(call.signal.aborted, false);
  await finish(Response.json(createdStyle));
  assert.ok(ui.feedback("Response style created."));
  assert.equal(ui.button("Sign out").props.disabled, false);
  assert.equal(ui.field("proposed-style", "assistant").props.value, "");
  assert.deepEqual(ui.assistant().findAllByType("code").map(el => el.props.children), [id, id, "1"]);
  assert.equal(ui.button(reconcileStyle), undefined);
  assert.ok(ui.dispatches.at(-1).url.includes(memoryPath));
});

test("dashboard reconciles a lost response style after expiry and refresh without repeating confirmation", async t => {
  const ui = await mountDashboard(t, contextRecords, deletionSession);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const open = ui.stage();
  await ui.press(contextRecords[0].text);
  await open(Response.json({ ...contextRecords[0], revision: requestId }, { headers }));
  await act(async () => approvalControl(ui).props.onChange({ target: { checked: true } }));
  const review = await reviewStyle(ui);
  const finish = ui.stage();
  await ui.press(confirmStyle);
  await finish(unavailable());
  assert.equal(approvalControl(ui).props.checked, false);
  assert.ok(ui.button("Review latest"));
  assert.ok(ui.button(reconcileStyle));
  await act(async () => t.mock.timers.tick(310_000));
  await ui.press("Refresh memories");
  await ui.press(prepareReview);
  assert.equal(ui.requests.length, 3);
  assert.equal(ui.field("proposed-style", "assistant").props.disabled, true);
  const read = ui.stage();
  await ui.press(checkStyle);
  assert.equal(ui.button(reconcileStyle).props.disabled, true);
  await read(Response.json(savedStyle));
  assert.equal(ui.button(previewStyle), undefined);
  assert.equal(ui.button(prepareDeletion), undefined);
  for (const response of [
    styleError(409, "preference_pending"), styleError(403, "forbidden"), styleError(404, "other"),
    new Response(JSON.stringify(correctedStyle)), new Response(null), new Response("invalid", { headers: { "Content-Type": "application/json" } }),
    ...[createdStyle, { ...correctedStyle, revision: requestId }, { ...correctedStyle, id: requestId },
      { ...correctedStyle, extra: "Private" }, { ...correctedStyle, sequence: "0" }].map(value => Response.json(value)),
  ]) {
    const reply = ui.stage();
    await ui.press(reconcileStyle);
    assert.equal(ui.button(reconcileStyle), undefined);
    await reply(response);
    assert.ok(ui.button(reconcileStyle));
    assert.equal(ui.button(confirmStyle), undefined);
    assert.equal(ui.assistant().findAllByType("code").length, 0);
  }
  const saved = ui.stage();
  await ui.press(reconcileStyle);
  await saved(Response.json(correctedStyle));
  assert.ok(ui.feedback("Response style corrected."));
  assert.deepEqual(ui.assistant().findAllByType("code").map(el => el.props.children), [id, correctedStyle.revision, "2"]);
  assert.equal(ui.button(reconcileStyle), undefined);
  for (const call of ui.requests.slice(4)) {
    assert.ok(call.url.endsWith("/preference/reconcile"));
    assert.deepEqual(call.body, { handle: review.handle });
    assert.equal(call.csrf, csrf);
  }
});

test("dashboard distinguishes stale and missing reviews from session loss and uncertain replies", async t => {
  const ui = await mountDashboard(t, [], confirmSession);
  for (const [status, code, message] of [[409, "revision_conflict", /no longer matches/], [404, "not_found", /Review unavailable/]]) {
    await reviewStyle(ui);
    assert.equal(ui.assistant().findAllByProps({ role: "alert" }).length, 0);
    const finish = ui.stage();
    await ui.press(confirmStyle);
    await finish(styleError(status, code));
    assert.match(ui.assistant().findByProps({ role: "alert" }).children.join(""), message);
    assert.equal(ui.button(reconcileStyle), undefined);
    assert.equal(ui.button(confirmStyle), undefined);
  }
  await reviewStyle(ui, { state: "absent" });
  const wrong = ui.stage();
  await ui.press(confirmStyle);
  await wrong(Response.json(correctedStyle));
  assert.ok(ui.button(reconcileStyle));
  const change = ui.stage();
  await ui.press("Switch to Riley");
  await change(Response.json({ session: { alias: "Riley", userId: "demo-riley", csrf, generation: "other", ...confirmSession } }));
  assert.equal(ui.button(reconcileStyle), undefined);
  await reviewStyle(ui);
  const ended = ui.stage();
  await ui.press(confirmStyle);
  await ended(styleError(403, "csrf_rejected"));
  assert.ok(ui.button("Sign in as Mira"));
});

test("dashboard abandons response style recovery on session expiry", async t => {
  const ui = await mountDashboard(t, [], confirmSession);
  await reviewStyle(ui);
  const finish = ui.stage();
  await ui.press(confirmStyle);
  await finish(styleError(503, "outcome_unknown"));
  const lost = ui.stage();
  await ui.press(reconcileStyle);
  await lost(new Response(null, { status: 401 }));
  assert.ok(ui.button("Sign in as Mira"));
  assert.equal(ui.button(reconcileStyle), undefined);
});
