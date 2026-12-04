import assert from "node:assert/strict";
import test from "node:test";
import { createElement, StrictMode } from "react";
import { act, create } from "react-test-renderer";
import { MemoryProvider, useMemoryClient, useMemorySearch } from "@lucidnodes/memory-react";
import { MemoryApiError } from "@lucidnodes/memory/browser";

test("React suppresses stale query and session results, including transports that ignore abort", async () => {
  const pending = [];
  const history = [];
  let current;
  const client = { search: (input, options) => new Promise((resolve, reject) => pending.push({ input, options, resolve, reject })) };
  function Search({ query, enabled }) {
    assert.equal(useMemoryClient(), client);
    current = useMemorySearch({ userId: "fixture", query }, { enabled });
    history.push([current.status, current.items?.[0]?.id]);
    return null;
  }
  const tree = (sessionKey, query, enabled = true) => createElement(StrictMode, null,
    createElement(MemoryProvider, { client, sessionKey }, createElement(Search, { query, enabled })));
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
  await act(async () => renderer.update(tree("b", "unmount")));
  await act(async () => renderer.unmount());
  assert.ok(pending[5].options.signal.aborted);
  const afterUnmount = history.length;
  await act(async () => pending[5].resolve({ items: [{ id: "unmounted" }] }));
  assert.equal(history.length, afterUnmount);
  assert.ok(history.every(([, id]) => id !== "old" && id !== "cancelled old result"));
});
