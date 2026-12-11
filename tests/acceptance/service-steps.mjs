import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { AfterAll, Before, BeforeAll, Given, Then, When, setDefaultTimeout } from "@cucumber/cucumber";
import { prepareGuardedDelete } from "../integration/guarded-delete.mjs";
import {
  add, byId, createServiceFixture, error, historyOf, listing, request, search, status, until,
} from "../integration/service-fixture.mjs";

const fixture = createServiceFixture();
let shared;
let child;
let scoped;

setDefaultTimeout(15_000);
BeforeAll({ timeout: 180_000 }, async () => {
  shared = await fixture.initialize();
  await fixture.runCommand("migrate", 0, '"status":"ready"');
  child = await fixture.start();
  status(await request(shared.service, "/ready"), 200, "Status");
  scoped = await fixture.startScoped();
});
AfterAll({ timeout: 100_000 }, async () => {
  try {
    if (child?.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill("SIGTERM");
      assert.equal((await closed)[0], 0, "the owned standalone service stopped gracefully");
    }
  } finally {
    await fixture.close();
  }
});

Before(function () {
  this.owner = "gherkin-" + randomUUID();
  this.key = randomUUID();
});

const phrase = "notebook";
const memory = { text: "Synthetic notebook reminder", metadata: { fixture: true }, source: "Gherkin.Notebook" };

function submit(base, principal, owner, key) {
  return add(base, principal, owner, key, memory.text, memory.metadata, memory.source);
}

Given("my workspace has saved a memory", async function () {
  this.receipt = status(await submit(shared.service, shared.apiKey, this.owner, this.key), 201, "Receipt");
  assert.ok(Object.keys(this.receipt).sort().join(",") === "created_at,id", "the create receipt contains no memory content");
});

Given("a different user and another workspace each save the same searchable phrase", async function () {
  this.callers = [
    { key: shared.apiKey, user: this.owner, id: this.receipt.id },
    { key: shared.apiKey, user: this.owner + "-other" },
    { key: shared.workspaceBKey, user: this.owner },
  ];
  for (const caller of this.callers.slice(1)) {
    caller.id = status(await submit(scoped, caller.key, caller.user, this.key), 201, "Receipt").id;
  }
  assert.equal(new Set(this.callers.map(({ id }) => id)).size, this.callers.length, "separate scopes receive separate records");
});

When("each caller recalls that phrase", async function () {
  this.replies = await Promise.all(this.callers.map(({ key, user }) => search(scoped, key, user, phrase)));
  const fault = this.parameters.scopeFault;
  if (fault === "user" || fault === "workspace") {
    const sourceIndex = fault === "user" ? 1 : 2;
    const own = status(this.replies[0], 200, "SearchResult").items;
    const foreign = status(this.replies[sourceIndex], 200, "SearchResult").items;
    assert.ok(own.length === 1 && own[0].id === this.callers[0].id &&
      foreign.length === 1 && foreign[0].id === this.callers[sourceIndex].id,
      "The scope control requires independently authorized single-record results");
    // The control replaces only the observation passed to the assertion.
    this.replies[0] = this.replies[sourceIndex];
    console.log(`Scope observation control applied: ${fault}.`);
  }
});

Then("each caller sees only their own memory", function () {
  for (const [index, reply] of this.replies.entries()) {
    const { items } = status(reply, 200, "SearchResult");
    assert.ok(items.length === 1 && items[0].id === this.callers[index].id, "search returns one record in the caller's scope");
  }
});

Then("the other callers cannot open my memory", async function () {
  const missing = error(await byId(scoped, shared.apiKey, this.owner, randomUUID()), 404, "not_found");
  for (const { key, user } of this.callers.slice(1)) {
    const reply = await byId(scoped, key, user, this.receipt.id);
    const message = error(reply, 404, "not_found");
    assert.ok(message === missing && Object.keys(reply.body).join(",") === "error" &&
      Object.keys(reply.body.error).sort().join(",") === "code,message,request_id", "another scope sees the generic missing response");
  }
});

When("the Memory service restarts", { timeout: 45_000 }, async function () {
  const previous = child;
  const closed = once(previous, "close");
  previous.kill("SIGTERM");
  assert.equal((await closed)[0], 0);
  child = await fixture.start();
  assert.notEqual(child.pid, previous.pid, "restart uses a new standalone service process");
  await until(async () => (await request(shared.service, "/ready")).status === 200, "standalone service readiness after restart");
});

When("I submit the same create again", async function () {
  this.replay = await submit(shared.service, shared.apiKey, this.owner, this.key);
});

Then("I receive the original receipt", function () {
  const receipt = status(this.replay, 201, "Receipt");
  assert.ok(Object.keys(receipt).sort().join(",") === "created_at,id" &&
    receipt.id === this.receipt.id && receipt.created_at === this.receipt.created_at, "replay returns the original content-free receipt");
});

Then("I can still read the same saved memory", async function () {
  const record = status(await byId(shared.service, shared.apiKey, this.owner, this.receipt.id), 200, "Memory");
  assert.ok(record.id === this.receipt.id && record.text === memory.text &&
    record.created_at === this.receipt.created_at, "restart preserves the original record");
  const { items } = status(await listing(shared.service, shared.apiKey, this.owner), 200, "ListResult");
  assert.equal(items.length, 1, "replay does not create a duplicate");
});

Given("I have saved an edit and retained the previous version", async function () {
  const record = status(await byId(shared.service, shared.apiKey, this.owner, this.receipt.id), 200, "Memory");
  status(await byId(shared.service, shared.apiKey, this.owner, this.receipt.id, "PATCH", {
    text: "Synthetic notebook edit", if_revision: record.revision, retain_previous: true,
  }), 200, "Memory");
  const history = status(await historyOf(shared.service, shared.apiKey, this.owner, this.receipt.id), 200, "PreviousResult");
  assert.ok(history.previous?.revision === record.revision && history.previous?.text === memory.text, "a predecessor exists before deletion");
});

When("I delete the memory", async function () {
  status(await byId(shared.service, shared.apiKey, this.owner, this.receipt.id, "DELETE"), 204);
});

Then("the deleted memory is unavailable to read or recall", async function () {
  error(await byId(shared.service, shared.apiKey, this.owner, this.receipt.id), 404, "not_found");
  error(await historyOf(shared.service, shared.apiKey, this.owner, this.receipt.id), 404, "not_found");
  const { items } = status(await listing(shared.service, shared.apiKey, this.owner), 200, "ListResult");
  assert.equal(items.length, 0, "the deleted record is gone from the list");
  const recalled = status(await search(shared.service, shared.apiKey, this.owner, phrase), 200, "SearchResult");
  assert.equal(recalled.items.length, 0, "the deleted record is gone from search");
});

Then("its stored tombstone contains no memory content", async function () {
  const { rows: [row], rowCount } = await shared.database.query(`
    SELECT
      m.deleted_at IS NOT NULL AND m.text IS NULL AND m.metadata IS NULL AND m.source_ref IS NULL
        AND m.search_vector IS NULL AND m.edit_revision IS NULL AND NOT EXISTS (
          SELECT 1 FROM lucid_memory.memory_revisions AS retained
          WHERE retained.workspace_id=m.workspace_id AND retained.user_id=m.user_id AND retained.memory_id=m.id
        ) AS scrubbed,
      EXISTS (SELECT 1 FROM lucid_memory.add_receipts r WHERE
        r.workspace_id=m.workspace_id AND r.user_id=m.user_id AND r.memory_id=m.id
        AND r.idempotency_key=$4 AND r.created_at=$5) AS linked
    FROM lucid_memory.memories m WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.id=$3
  `, [shared.workspace, this.owner, this.receipt.id, this.key, this.receipt.created_at]);
  assert.ok(rowCount === 1 && row.scrubbed && row.linked, "one scrubbed tombstone keeps only its original receipt linkage");
});

Given("a saved memory has a previous version", async function () {
  this.race = await prepareGuardedDelete({
    database: shared.database, workspace: shared.workspace, base: scoped, key: shared.apiKey, owner: this.owner,
  });
});

When("a guarded edit and a delete overlap with the {word} holding the record first", async function (first) {
  this.first = first;
  this.responses = await this.race.overlap(first);
});

Then("the edit is {word} and the delete succeeds", function (outcome) {
  assert.equal(this.responses.edit.status, { saved: 200, unavailable: 404 }[outcome]);
  this.lastWrite = this.race.assertResponses(this.first, this.responses);
});

Then("the deleted memory stays gone and its original receipt still replays", async function () {
  await this.race.assertDeleted(this.lastWrite);
});
