import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { MemoryProvider } from "@lucidnodes/memory-react";
import { Example } from "../examples/react/dist/app.js";

const sessionPath = "/api/demo/session";
const memoryPath = "/api/memory/v1/memories";
const fixtureBase = "https://example.invalid";
const requestId = "af07bdcc-cb21-4aa7-8eb8-22066afb103c";
const recordId = "c5535b31-0a1f-4c5d-abfd-e15e879ed5a7";
const timestamp = "2026-01-02T03:04:05.000Z";
const sample = "Keeps a synthetic notebook for planning.";
const sessions = {
  Mira: { alias: "Mira", userId: "demo-mira", csrf: "mira-csrf", generation: "mira-generation" },
  Riley: { alias: "Riley", userId: "demo-riley", csrf: "riley-csrf", generation: "riley-generation" },
};
const headers = { "X-Request-Id": requestId };
const session = (alias) => Response.json({ session: sessions[alias] });
const receipt = () => Response.json({ id: recordId, created_at: timestamp }, { status: 201, headers });
const unavailable = () => Response.json({ error: {
  code: "unavailable", message: "Synthetic service unavailable", request_id: requestId,
} }, { status: 503, headers });
const miraResult = () => Response.json({ items: [{
  id: recordId, user_id: sessions.Mira.userId, text: sample, metadata: {},
  created_at: timestamp, updated_at: timestamp,
}] }, { headers });

function text(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(text).join("");
  return text(node.children);
}

async function mountExample(t) {
  const requests = [];
  let renderer;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const pending = Promise.withResolvers();
    requests.push({
      url: new URL(input, fixtureBase),
      method: options.method,
      headers: new Headers(options.headers),
      body: options.body === undefined ? undefined : JSON.parse(options.body),
      signal: options.signal,
      pending,
    });
    return pending.promise;
  });
  const unmount = async () => {
    if (!renderer) return;
    await act(async () => renderer.unmount());
    renderer = undefined;
  };
  t.after(async () => {
    try {
      await unmount();
    } finally {
      await act(async () => {
        for (const request of requests) request.pending.resolve(unavailable());
      });
    }
    assert.ok(requests.every(({ url }) => url.origin === fixtureBase), "example requests must stay on the same origin");
  });
  await act(async () => { renderer = create(createElement(Example)); });
  const button = (label) => renderer.root.findByProps({ children: label });
  return {
    requests, unmount, button, browserClient: () => renderer.root.findByType(MemoryProvider).props.client,
    press: (label) => act(async () => { button(label).props.onClick(); }),
    rendered: () => text(renderer.toJSON()),
    reply: (request, response) => act(async () => request.pending.resolve(response)),
    search: async (query) => {
      await act(async () => renderer.root.findByProps({ id: "example-query" }).props.onChange({ target: { value: query } }));
      await act(async () => renderer.root.findByType("form").props.onSubmit({ preventDefault() {} }));
    },
  };
}

test("React example gates identity controls until the initial session and recovers from failure", async (t) => {
  const ui = await mountExample(t);
  const [initial] = ui.requests;
  assert.deepEqual([initial.method, initial.url.pathname, initial.body], ["GET", sessionPath, undefined]);
  assert.equal(ui.button("Select Mira").props.disabled, true, "identity choices remain disabled until the session resolves");
  assert.equal(ui.button("Select Riley").props.disabled, true);
  await ui.reply(initial, unavailable());
  assert.match(ui.rendered(), /The application session could not be loaded/);
  assert.equal(ui.button("Select Mira").props.disabled, false);
  await ui.press("Select Mira");
  const firstChange = ui.requests[1];
  assert.deepEqual([firstChange.method, firstChange.url.pathname, firstChange.body], ["POST", sessionPath, { alias: "Mira" }]);
  assert.equal(firstChange.headers.get("X-Memory-CSRF"), null);
  assert.equal(ui.button("Select Mira").props.disabled, true);
  await ui.reply(firstChange, unavailable());
  assert.match(ui.rendered(), /The application session could not be loaded/);
  await ui.press("Select Mira");
  await ui.reply(ui.requests[2], session("Mira"));
  assert.match(ui.rendered(), /Signed in as Mira/);
  assert.doesNotMatch(ui.rendered(), /The application session could not be loaded/);
  assert.equal(ui.requests.length, 3);
});

test("React example suppresses duplicate saves and reuses the exact key after an ambiguous result", async (t) => {
  const allocateKey = t.mock.method(crypto, "randomUUID");
  const ui = await mountExample(t);
  await ui.reply(ui.requests[0], session("Mira"));
  await act(async () => {
    const save = ui.button("Save sample notebook").props.onClick;
    save();
    save();
  });
  assert.equal(ui.requests.length, 2, "a pending example save must suppress duplicates");
  assert.equal(ui.button("Save sample notebook").props.disabled, true);
  assert.equal(ui.button("Select Riley").props.disabled, true);
  await ui.press("Select Riley");
  assert.equal(ui.requests.length, 2, "a pending example save must suppress identity changes");
  const first = ui.requests[1];
  const key = first.headers.get("Idempotency-Key");
  assert.match(key, /^[0-9a-f-]{36}$/);
  assert.deepEqual([first.method, first.url.pathname, first.body], [
    "POST", memoryPath, { user_id: sessions.Mira.userId, text: sample },
  ]);
  assert.equal(first.headers.get("X-Memory-CSRF"), sessions.Mira.csrf);
  assert.equal(first.headers.has("Authorization"), false);
  await ui.reply(first, unavailable());
  assert.match(ui.rendered(), new RegExp("Save unavailable\\. Request " + requestId));
  assert.doesNotMatch(ui.rendered(), /Saved record/);

  await ui.press("Save sample notebook");
  const retry = ui.requests[2];
  assert.equal(retry.headers.get("Idempotency-Key"), key, "the example must reuse its pending save key after a failed response");
  assert.deepEqual(retry.body, first.body);
  await act(async () => retry.pending.reject(new TypeError("Synthetic network failure")));
  assert.match(ui.rendered(), /Save unavailable\./);
  assert.doesNotMatch(ui.rendered(), /Save unavailable\. Request/);

  await ui.press("Save sample notebook");
  const recovered = ui.requests[3];
  assert.equal(recovered.headers.get("Idempotency-Key"), key);
  assert.equal(allocateKey.mock.callCount(), 1, "replay must never allocate another key");
  await ui.reply(recovered, receipt());
  assert.match(ui.rendered(), new RegExp("Saved record " + recordId));
  assert.doesNotMatch(ui.rendered(), /Save unavailable/);

  await ui.press("Save sample notebook");
  const newSave = ui.requests[4];
  assert.notEqual(newSave.headers.get("Idempotency-Key"), key);
  assert.equal(allocateKey.mock.callCount(), 2, "a new example save must allocate one new key");
  await ui.unmount();
  assert.equal(newSave.signal.aborted, true, "unmount must cancel an unfinished example save");
  await ui.reply(newSave, receipt());
});

test("React example recalls one scoped identity and drops a late search after switching users", async (t) => {
  const ui = await mountExample(t);
  await ui.reply(ui.requests[0], session("Mira"));
  await ui.search("notebook");
  const first = ui.requests[1];
  assert.deepEqual([first.method, first.url.pathname, first.body], [
    "POST", memoryPath + "/search", { user_id: sessions.Mira.userId, query: "notebook" },
  ]);
  assert.match(ui.rendered(), /Searching/);
  await ui.reply(first, miraResult());
  assert.match(ui.rendered(), new RegExp(recordId));

  await ui.search("planning");
  const stale = ui.requests[2];
  await ui.press("Select Riley");
  assert.equal(stale.signal.aborted, true);
  const switchRequest = ui.requests[3];
  assert.deepEqual([switchRequest.url.pathname, switchRequest.body], [sessionPath, { alias: "Riley" }]);
  assert.equal(switchRequest.headers.get("X-Memory-CSRF"), sessions.Mira.csrf);
  await ui.reply(switchRequest, session("Riley"));
  assert.match(ui.rendered(), /Signed in as Riley/);
  await ui.search("notebook");
  const current = ui.requests[4];
  assert.deepEqual(current.body, { user_id: sessions.Riley.userId, query: "notebook" });
  await ui.reply(current, Response.json({ items: [] }, { headers }));
  await ui.reply(stale, miraResult());
  assert.match(ui.rendered(), /No matching memories/);
  assert.doesNotMatch(ui.rendered(), new RegExp(recordId), "another identity must never see the stale result");

  await ui.search("retry search");
  await ui.reply(ui.requests[5], unavailable());
  assert.match(ui.rendered(), new RegExp("Recall unavailable\\. Request " + requestId));
  await ui.search("network failure");
  await act(async () => ui.requests[6].pending.reject(new TypeError("Synthetic network failure")));
  assert.match(ui.rendered(), /Recall unavailable\./);
  assert.doesNotMatch(ui.rendered(), /Recall unavailable\. Request/);
});

for (const [outcome, response] of [["success", () => session("Mira")], ["failure", unavailable]]) {
  test("React example cancels the initial identity read on unmount before a late " + outcome, async (t) => {
    const ui = await mountExample(t);
    const [initial] = ui.requests;
    await ui.unmount();
    assert.equal(initial.signal.aborted, true, "unmount must cancel the initial session request");
    await ui.reply(initial, response());
    assert.equal(ui.requests.length, 1);
  });
}

test("React example ignores a receipt that fulfills after a save is cancelled", async (t) => {
  const ui = await mountExample(t);
  await ui.reply(ui.requests[0], session("Mira"));
  const deferred = Promise.withResolvers();
  let signal;
  let consumed = 0;
  t.mock.method(ui.browserClient(), "add", (_input, options) => {
    signal = options.signal;
    return deferred.promise;
  });
  await ui.press("Save sample notebook");
  await ui.unmount();
  assert.equal(signal.aborted, true);
  const lateReceipt = {
    get id() {
      consumed += 1;
      return recordId;
    },
  };
  await act(async () => deferred.resolve(lateReceipt));
  assert.equal(consumed, 0, "the example must ignore a receipt returned after cancellation");
});
