import assert from "node:assert/strict";
import test from "node:test";
import { createElement, StrictMode } from "react";
import { act, create } from "react-test-renderer";
import { MemoryProvider, useMemoryClient, useMemorySearch } from "@lucidllm/memory-react";
import { MemoryApiError } from "@lucidllm/memory/browser";

test("React suppresses stale query, filters and session results when transports ignore abort", async () => {
  const pending = [];
  const history = [];
  let current;
  const client = { search: (input, options) => new Promise((resolve, reject) => pending.push({ input, options, resolve, reject })) };
  function Search({ query, enabled, sourceRef, explain, createdFrom, metadataEquals }) {
    assert.equal(useMemoryClient(), client);
    current = useMemorySearch({ userId: "fixture", query, sourceRef, explain, createdFrom, metadataEquals }, { enabled });
    history.push([current.status, current.items?.[0]?.id]);
    return null;
  }
  const tree = (sessionKey, query, enabled = true, sourceRef, explain, createdFrom, metadataEquals) => createElement(StrictMode, null,
    createElement(MemoryProvider, { client, sessionKey }, createElement(Search, { query, enabled, sourceRef, explain, createdFrom, metadataEquals })));
  let renderer;
  await act(async () => { renderer = create(tree("a", "old"), { unstable_strictMode: true }); });
  assert.equal(current.status, "loading");
  await act(async () => renderer.update(tree("a", "new")));
  assert.ok(pending[0].options.signal.aborted);
  await act(async () => pending[0].resolve({ items: [{ id: "old" }] }));
  assert.equal(current.status, "loading");
  await act(async () => pending[1].resolve({ items: [{ id: "new" }] }));
  assert.deepEqual(history.at(-1), ["success", "new"]);
  await act(async () => current.cancel());
  assert.equal(current.status, "success");

  const beforeSession = history.length;
  await act(async () => renderer.update(tree("b", "new")));
  assert.deepEqual(history.slice(beforeSession)[0], ["loading", undefined]);
  await act(async () => pending[2].resolve({ items: [] }));
  assert.equal(current.status, "empty");

  await act(async () => renderer.update(tree("b", "cancel")));
  await act(async () => current.cancel());
  assert.ok(pending[3].options.signal.aborted);
  await act(async () => pending[3].resolve({ items: [{ id: "cancelled old result" }] }));
  assert.equal(current.status, "cancelled");

  await act(async () => renderer.update(tree("b", "error")));
  await act(async () => pending[4].reject(new MemoryApiError("http", { status: 503 })));
  assert.equal(current.status, "error");
  assert.equal(current.error.status, 503);

  await act(async () => renderer.update(tree("b", "disabled", false)));
  assert.equal(current.status, "idle");
  assert.equal(pending.length, 5);

  await act(async () => renderer.update(tree("b", "same query", true, "Ref.First")));
  const firstFilter = pending.at(-1);
  assert.deepEqual(firstFilter.input, { userId: "fixture", query: "same query", sourceRef: "Ref.First" });
  await act(async () => renderer.update(tree("b", "same query", true, "Ref.Second")));
  const secondFilter = pending.at(-1);
  assert.deepEqual(secondFilter.input, { userId: "fixture", query: "same query", sourceRef: "Ref.Second" });
  assert.equal(firstFilter.options.signal.aborted, true);
  await act(async () => secondFilter.resolve({ items: [{ id: "second filter result" }] }));
  await act(async () => firstFilter.resolve({ items: [{ id: "stale filter result" }] }));
  assert.deepEqual(history.at(-1), ["success", "second filter result"]);
  assert.ok(history.every(([, id]) => id !== "stale filter result"));

  const explanation = { mode: "lexical", matchedOn: "live_text", sourceFilterApplied: true };
  await act(async () => renderer.update(tree("b", "same query", true, "Ref.Second", true)));
  const explained = pending.at(-1);
  assert.deepEqual(explained.input, { userId: "fixture", query: "same query", sourceRef: "Ref.Second", explain: true });
  await act(async () => explained.resolve({ items: [], explanation: { ...explanation, query: "private synthetic data" } }));
  assert.equal(current.status, "empty");
  assert.deepEqual(current.explanation, explanation);
  await act(async () => renderer.update(tree("b", "same query", true, "Ref.Second", false)));
  const plain = pending.at(-1);
  await act(async () => renderer.update(tree("b", "same query", true, "Ref.Second", true)));
  const replacement = pending.at(-1);
  assert.equal(plain.options.signal.aborted, true);
  await act(async () => replacement.resolve({ items: [{ id: "explained" }], explanation }));
  await act(async () => plain.resolve({ items: [{ id: "unexplained stale" }] }));
  assert.equal(current.status, "success");
  assert.deepEqual(current.explanation, explanation);
  assert.ok(history.every(([, id]) => id !== "unexplained stale"));

  for (const [term, descriptor] of [["missing", undefined], ["mismatch", { ...explanation, sourceFilterApplied: false }]]) {
    await act(async () => renderer.update(tree("b", term, true, "Ref.Second", true)));
    const invalid = pending.at(-1);
    await act(async () => invalid.resolve({ items: [], explanation: descriptor }));
    assert.equal(current.status, "error");
    assert.equal(current.error.kind, "response");
  }

  const cutoff = "2026-01-02T03:04:05.678Z";
  await act(async () => renderer.update(tree("b", "same query", true, "Ref.Second", true, cutoff)));
  const dated = pending.at(-1);
  assert.deepEqual(dated.input, { userId: "fixture", query: "same query", sourceRef: "Ref.Second", explain: true, createdFrom: cutoff });
  await act(async () => renderer.update(tree("b", "same query", true, "Ref.Second", true)));
  const cleared = pending.at(-1);
  assert.equal(Object.hasOwn(cleared.input, "createdFrom"), false);
  assert.equal(dated.options.signal.aborted, true);
  assert.equal(current.status, "loading");
  await act(async () => cleared.resolve({ items: [{ id: "cleared date" }], explanation }));
  await act(async () => dated.resolve({ items: [{ id: "stale dated result" }], explanation }));
  assert.deepEqual(history.at(-1), ["success", "cleared date"]);
  assert.ok(history.every(([, id]) => id !== "stale dated result"));

  await act(async () => renderer.update(tree("b", "same query", true, undefined, false, undefined,
    { key: "Tag.Label", value: "" })));
  const firstMetadata = pending.at(-1);
  const stableCount = pending.length;
  assert.deepEqual(firstMetadata.input.metadataEquals, { key: "Tag.Label", value: "" });
  await act(async () => renderer.update(tree("b", "same query", true, undefined, false, undefined,
    { key: "Tag.Label", value: "" })));
  assert.equal(pending.length, stableCount);
  await act(async () => renderer.update(tree("b", "same query", true, undefined, false, undefined,
    { key: "Tag.Label", value: "next" })));
  const secondMetadata = pending.at(-1);
  assert.equal(firstMetadata.options.signal.aborted, true);
  assert.deepEqual(secondMetadata.input.metadataEquals, { key: "Tag.Label", value: "next" });
  await act(async () => secondMetadata.resolve({ items: [{ id: "latest metadata" }] }));
  await act(async () => firstMetadata.resolve({ items: [{ id: "stale metadata" }] }));
  assert.deepEqual(history.at(-1), ["success", "latest metadata"]);
  assert.ok(history.every(([, id]) => id !== "stale metadata"));

  const beforeInvalid = pending.length;
  for (const invalid of [null, Object.assign([], { key: "Tag.Label", value: "" })]) {
    await act(async () => renderer.update(tree("b", "same query", true, undefined, false, undefined, invalid)));
    assert.equal(current.status, "error");
    assert.equal(current.error.kind, "validation");
    assert.equal(pending.length, beforeInvalid);
  }

  await act(async () => renderer.update(tree("b", "unmount")));
  const unmounted = pending.at(-1);
  await act(async () => renderer.unmount());
  assert.ok(unmounted.options.signal.aborted);
  const afterUnmount = history.length;
  await act(async () => unmounted.resolve({ items: [{ id: "unmounted" }] }));
  assert.equal(history.length, afterUnmount);
  assert.ok(history.every(([, id]) => id !== "old" && id !== "cancelled old result"));
});

test("React public hooks report the missing MemoryProvider", (t) => {
  const originalError = console.error;
  t.mock.method(console, "error", (...args) => {
    if (typeof args[0] === "string" && args[0].includes("The above error occurred in the <UnprovidedHook> component")) return;
    originalError(...args);
  });

  for (const ComponentHook of [
    useMemoryClient,
    () => useMemorySearch({ userId: "fixture", query: "fixture" }),
  ]) {
    function UnprovidedHook() {
      ComponentHook();
      return null;
    }
    assert.throws(() => act(() => create(createElement(UnprovidedHook))), {
      name: "Error",
      message: "Wrap this component in a MemoryProvider.",
    });
  }
});

function mountControlledSearch(t) {
  const requests = [];
  const visibleIds = [];
  const client = {
    search: (input, { signal }) => new Promise((resolve, reject) => {
      requests.push({ input, signal, resolve, reject });
    }),
  };
  let view;
  let renderer;
  function Search({ limit, enabled }) {
    view = useMemorySearch({ userId: "fixture", query: "fixture", limit }, { enabled });
    if (view.items) visibleIds.push(...view.items.map(({ id }) => id));
    return null;
  }
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
  });
  return {
    requests,
    visibleIds,
    get view() { return view; },
    async render({ limit, enabled = true } = {}) {
      const tree = createElement(MemoryProvider, { client, sessionKey: "fixture-session" },
        createElement(Search, { limit, enabled }));
      await act(async () => {
        if (renderer) renderer.update(tree);
        else renderer = create(tree);
      });
    },
    async unmount() {
      await act(async () => renderer.unmount());
      renderer = undefined;
    },
  };
}

test("React search replaces the request when only the limit changes", async (t) => {
  const search = mountControlledSearch(t);
  await search.render({ limit: 7 });
  assert.equal(search.view.status, "loading");
  assert.equal(search.requests.length, 1);
  const original = search.requests[0];
  assert.deepEqual(original.input, { userId: "fixture", query: "fixture", limit: 7 }, "The initial limit reaches the scoped request.");
  assert.equal(original.signal.aborted, false);

  await search.render({ limit: 3 });
  assert.equal(search.requests.length, 2, "A limit-only change replaces the request.");
  const replacement = search.requests[1];
  assert.deepEqual(replacement.input, { userId: "fixture", query: "fixture", limit: 3 });
  assert.equal(original.signal.aborted, true);
  assert.equal(replacement.signal.aborted, false);
  const items = [{ id: "replacement" }];
  await act(async () => replacement.resolve({ items }));
  await act(async () => original.resolve({ items: [{ id: "superseded" }] }));
  assert.equal(search.view.status, "success");
  assert.deepEqual(search.view.items, items);
  assert.equal(search.visibleIds.includes("superseded"), false);
  assert.equal(search.requests.length, 2);
});

test("React search safely reports current failures and typed cancellation before explicit recovery", async (t) => {
  const search = mountControlledSearch(t);
  await search.render();
  assert.equal(search.view.status, "loading");
  assert.equal(search.requests.length, 1);
  const rawRequest = search.requests[0];
  assert.equal(rawRequest.signal.aborted, false);
  const rawError = new Error("synthetic-private-transport-detail");
  await act(async () => rawRequest.reject(rawError));
  assert.equal(search.view.status, "error");
  const failure = search.view.error;
  assert.ok(
    failure instanceof MemoryApiError && failure.kind === "network" &&
      failure.message === "The Memory service could not be reached." && failure !== rawError &&
      !Object.hasOwn(failure, "cause") && !String(failure.stack).includes(rawError.message),
    "The current raw rejection becomes a generic MemoryApiError.",
  );
  assert.equal(Object.hasOwn(search.view, "items"), false);
  assert.equal(search.requests.length, 1);

  await search.render({ enabled: false });
  assert.equal(search.view.status, "idle");
  assert.equal(search.requests.length, 1);
  await search.render();
  assert.equal(search.view.status, "loading");
  assert.equal(search.requests.length, 2);
  const typedRequest = search.requests[1];
  assert.deepEqual(typedRequest.input, rawRequest.input);
  assert.equal(typedRequest.signal.aborted, false);
  await act(async () => typedRequest.reject(new MemoryApiError("cancelled")));
  assert.equal(search.view.status, "cancelled", "The current transport cancellation renders cancelled.");
  assert.equal(Object.hasOwn(search.view, "error"), false);
  assert.equal(Object.hasOwn(search.view, "items"), false);
  assert.equal(search.requests.length, 2);

  await search.render({ enabled: false });
  assert.equal(search.view.status, "idle");
  assert.equal(search.requests.length, 2);
  await search.render();
  assert.equal(search.view.status, "loading");
  assert.equal(search.requests.length, 3);
  const retried = search.requests[2];
  assert.deepEqual(retried.input, { userId: "fixture", query: "fixture" });
  assert.equal(retried.signal.aborted, false);
  const items = [{ id: "recovered" }];
  await act(async () => retried.resolve({ items }));
  assert.equal(search.view.status, "success");
  assert.deepEqual(search.view.items, items);
  assert.equal(Object.hasOwn(search.view, "error"), false);
  await search.unmount();
  assert.equal(retried.signal.aborted, true);
  assert.equal(search.requests.length, 3);
});

test("React search switches mode, rejects a mismatched explanation and ignores the superseded request", async () => {
  const requests = [];
  let state;
  const client = { search: (input, options) => new Promise((resolve) => requests.push({ input, options, resolve })) };
  function Search({ mode, query }) {
    state = useMemorySearch({ userId: "fixture", query, mode, explain: true });
    return null;
  }
  const tree = (mode, query = "icy paths") => createElement(MemoryProvider, { client },
    createElement(Search, { mode, query }));
  let renderer;
  await act(async () => { renderer = create(tree(undefined)); });
  try {
    const [lexical] = requests;
    assert.equal(Object.hasOwn(lexical.input, "mode"), false);
    await act(async () => renderer.update(tree("semantic")));
    const semantic = requests.at(-1);
    assert.equal(semantic.input.mode, "semantic");
    assert.equal(lexical.options.signal.aborted, true);
    await act(async () => lexical.resolve({ items: [], explanation: {
      mode: "lexical", matchedOn: "live_text", sourceFilterApplied: false,
    } }));
    assert.equal(state.status, "loading");
    await act(async () => semantic.resolve({ items: [{ id: "fixture-paraphrase" }], explanation: {
      mode: "semantic", matchedOn: "live_embedding", sourceFilterApplied: false,
    } }));
    assert.equal(state.status, "success");
    assert.equal(state.explanation.matchedOn, "live_embedding");
    await act(async () => renderer.update(tree("semantic", "snow-covered routes")));
    await act(async () => requests.at(-1).resolve({ items: [], explanation: {
      mode: "semantic", matchedOn: "live_text", sourceFilterApplied: false,
    } }));
    assert.equal(state.status, "error");
    assert.equal(state.error.kind, "response");
  } finally {
    await act(async () => renderer.unmount());
  }
});
