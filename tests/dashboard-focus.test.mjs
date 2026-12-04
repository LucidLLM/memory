import assert from "node:assert/strict";
import test from "node:test";
import { focusControl } from "../demo/frontend/dist/focus.js";

test("dashboard focus transfers only within the requested scope", () => {
  const child = {};
  const outside = {};
  const ownerDocument = { activeElement: child };
  const panel = { ownerDocument, contains: (element) => element === child };
  const refresh = { focus: () => { ownerDocument.activeElement = refresh; } };

  focusControl(refresh, panel);
  assert.equal(ownerDocument.activeElement, refresh, "An inside owner transfers focus");
  ownerDocument.activeElement = outside;
  focusControl(refresh, panel);
  assert.equal(ownerDocument.activeElement, outside, "An outside owner keeps focus");
  focusControl(refresh, null);
  assert.equal(ownerDocument.activeElement, outside, "A missing owner keeps focus");
  assert.doesNotThrow(() => focusControl(null), "A missing destination is a safe no-op");
  focusControl(refresh);
  assert.equal(ownerDocument.activeElement, refresh, "An unscoped call transfers focus");
});
