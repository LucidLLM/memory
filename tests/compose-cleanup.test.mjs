import assert from "node:assert/strict";
import test from "node:test";
import { cleanupComposeFixture } from "./integration/compose-cleanup.mjs";

test("Compose cleanup stops every owned container before removing its last image tag", () => {
  const attached = new Set(["original", "restored"]);
  const tags = new Set(attached);
  let scratch = true;
  cleanupComposeFixture(attached, {
    down: (project) => attached.delete(project),
    untag: (project) => {
      assert.equal(attached.size, 0, "A stopped original container can still hold the retained image.");
      tags.delete(project);
    },
    verifyEmpty: (project) => {
      assert.ok(!attached.has(project) && !tags.has(project));
    },
    discardScratch: () => { scratch = false; },
  });
  assert.equal(tags.size, 0);
  assert.equal(scratch, false);
});

test("Compose cleanup preserves the primary error and checks the other owned resources", () => {
  const primary = new Error("fixed failure after retag");
  const teardown = new Error("fixed container cleanup failure");
  const operations = [];
  assert.throws(() => cleanupComposeFixture(new Set(["original", "restored"]), {
    down: (project) => {
      operations.push(`down ${project}`);
      if (project === "restored") throw teardown;
    },
    untag: (project) => operations.push(`untag ${project}`),
    verifyEmpty: (project) => operations.push(`verify ${project}`),
    discardScratch: () => operations.push("discard"),
  }, primary), (error) => {
    assert.deepEqual(error.errors, [primary, teardown]);
    return true;
  });
  assert.deepEqual(operations, [
    "down restored", "down original", "untag restored", "untag original", "verify restored", "verify original", "discard",
  ]);
});

test("scratch cleanup failure is reported without a primary error", () => {
  const failure = new Error("fixed scratch delete failure");
  assert.throws(() => cleanupComposeFixture(new Set(), {
    down: () => assert.fail("No project is owned."),
    untag: () => assert.fail("No project is owned."),
    verifyEmpty: () => assert.fail("No project is owned."),
    discardScratch: () => { throw failure; },
  }), (error) => {
    assert.deepEqual(error.errors, [failure]);
    return true;
  });
});
