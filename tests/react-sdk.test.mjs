import assert from "node:assert/strict";
import test from "node:test";
import { createElement, StrictMode } from "react";
import { act, create } from "react-test-renderer";
import { MemoryProvider, useMemoryClient, useMemorySearch } from "@lucidnodes/memory-react";
import { MemoryApiError } from "@lucidnodes/memory/browser";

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
