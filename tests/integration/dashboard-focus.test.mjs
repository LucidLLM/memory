import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { App } from "../../demo/frontend/dist/app.js";

const listPath = "/api/memory/v1/memories";
const scope = "demo-mira";
const requestId = "af07bdcc-cb21-4aa7-8eb8-22066afb103c";
const revision = "132b9b9e-9e02-42a1-b595-b24c69f019a8";
const previousRevision = "c37c0d24-1b11-4c8f-af56-25a57e4b6e72";
const timestamp = "2026-01-02T03:04:05.000Z";
const records = [
  { id: "c5535b31-0a1f-4c5d-abfd-e15e879ed5a7", text: "Synthetic focus record A", revision },
  { id: "9f41f32e-fbd4-4cf9-9bc7-7c667ce73087", text: "Synthetic focus record B", revision },
  { id: "0256948a-447c-45d5-a698-ef456c5ad966", text: "Synthetic legacy focus record" },
].map((record) => ({ ...record, user_id: scope, created_at: timestamp, updated_at: timestamp, metadata: {} }));
const headers = { "X-Request-Id": requestId };
const unavailable = () => Response.json({ error: {
  code: "service_unavailable", message: "Fixture unavailable", request_id: requestId,
} }, { status: 503, headers });

test("dashboard handlers keep or transfer focus across read, retry and delete", async (t) => {
  const remaining = new Map(records.map((record) => [record.id, record]));
  const calls = [];
  const ownerDocument = { activeElement: undefined };
  const outside = { label: "outside" };
  let listUnavailable = true;
  let holdPrevious;
  let holdDelete;
  let renderer;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input, "http://fixture.invalid");
    calls.push({ origin: url.origin, path: url.pathname, user: url.searchParams.get("user_id"), method: options.method });
    if (url.pathname === "/api/demo/session") {
      return Response.json({
        session: { alias: "Mira", userId: scope, csrf: "0".repeat(64), generation: "focus-test" },
      });
    }
    if (url.pathname === listPath) {
      return listUnavailable ? unavailable() : Response.json({ items: [...remaining.values()], next_cursor: null }, { headers });
    }
    const [id, operation] = url.pathname.slice(listPath.length + 1).split("/");
    if (operation === "previous") {
      const currentRevision = await holdPrevious.promise;
      return Response.json({ current_revision: currentRevision, previous: {
        revision: previousRevision, text: "Synthetic older text", updated_at: timestamp, metadata: {},
      } }, { headers });
    }
    if (options.method === "DELETE") {
      if (!await holdDelete.promise) return unavailable();
      remaining.delete(id);
      return new Response(null, { status: 204, headers });
    }
    return Response.json(remaining.get(id), { headers });
  });

  const button = (label) => renderer.root.findAllByType("button").find((item) => item.props.children === label);
  const press = (label) => act(async () => { button(label).props.onClick(); });
  const focus = (label) => { ownerDocument.activeElement = { label }; };
  const expectFocus = (label) => assert.equal(ownerDocument.activeElement?.label, label);
  await act(async () => {
    renderer = create(createElement(App), {
      createNodeMock({ type, props }) {
        if (type === "section") {
          return { ownerDocument, contains: (element) => element !== outside };
        }
        return { focus: () => focus(props.id === "edit-text" ? "Edit memory text" : props.children) };
      },
    });
  });
  t.after(async () => { await act(async () => renderer.unmount()); });

  listUnavailable = false;
  await press("Retry reading memories");
  expectFocus("Refresh memories");
  assert.equal(button("Retry reading memories"), undefined);
  assert.ok(button(records[0].text));

  await press(records[2].text);
  assert.equal(button("Show previous version").props.disabled, true);
  await press("Show previous version");
  assert.equal(calls.filter(({ path }) => path.endsWith("/previous")).length, 0);

  await press(records[0].text);
  holdPrevious = Promise.withResolvers();
  await press("Show previous version");
  assert.equal(button("Show previous version").props["aria-disabled"], true);
  await press("Show previous version");
  assert.equal(calls.filter(({ path }) => path.endsWith("/previous")).length, 1);
  await act(async () => holdPrevious.resolve(revision));
  assert.equal(button("Show previous version").props["aria-disabled"], false);
  assert.ok(button("Use previous text in draft"));
  holdPrevious = Promise.withResolvers();
  await press("Use previous text in draft");
  await act(async () => holdPrevious.resolve(revision));
  expectFocus("Edit memory text");
  assert.equal(renderer.root.findByProps({ id: "edit-text" }).props.value, "Synthetic older text");
  assert.equal(calls.some(({ method }) => method === "PATCH"), false);

  holdPrevious = Promise.withResolvers();
  await press("Show previous version");
  await act(async () => holdPrevious.resolve(previousRevision));
  assert.equal(button("Show previous version").props["aria-disabled"], true);
  await press("Show previous version");
  assert.equal(calls.filter(({ path }) => path.endsWith("/previous")).length, 3);

  await press("Delete memory");
  expectFocus("Keep memory");
  await press("Keep memory");
  expectFocus("Delete memory");
  assert.equal(button("Keep memory"), undefined);
  assert.equal(calls.some(({ method }) => method === "DELETE"), false);

  await press("Delete memory");
  focus("Confirm deletion");
  holdDelete = Promise.withResolvers();
  await press("Confirm deletion");
  assert.equal(button("Confirm deletion").props["aria-disabled"], true);
  await press("Keep memory");
  assert.ok(button("Keep memory"), "a pending delete cannot be dismissed");
  await press("Confirm deletion");
  assert.equal(calls.filter(({ method }) => method === "DELETE").length, 1);
  await act(async () => holdDelete.resolve(false));
  expectFocus("Confirm deletion");
  assert.equal(button("Confirm deletion").props["aria-disabled"], false);
  assert.ok(remaining.has(records[0].id));

  for (const [record, leaveDetail] of [[records[0], false], [records[1], true]]) {
    if (leaveDetail) {
      await press(record.text);
      await press("Delete memory");
    }
    holdDelete = Promise.withResolvers();
    focus("Confirm deletion");
    await press("Confirm deletion");
    if (leaveDetail) ownerDocument.activeElement = outside;
    await act(async () => holdDelete.resolve(true));
    expectFocus(leaveDetail ? "outside" : "Refresh memories");
    assert.equal(button("Confirm deletion"), undefined);
    assert.equal(remaining.has(record.id), false);
  }

  assert.ok(calls.every(({ origin, user, path }) => origin === "http://fixture.invalid" &&
    (path === "/api/demo/session" || user === scope)));
});
