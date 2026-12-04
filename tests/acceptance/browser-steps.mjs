import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { once } from "node:events";
import { After, AfterAll, Before, BeforeAll, Given, Then, When, setDefaultTimeout } from "@cucumber/cucumber";
import { createBrowserFixture, createPreviousDraftJourney } from "../integration/browser-demo.mjs";
import { createServiceFixture, request, status } from "../integration/service-fixture.mjs";

const service = createServiceFixture();
let storage;
let child;
let browser;
let origin;

setDefaultTimeout(25_000);
BeforeAll({ timeout: 220_000 }, async () => {
  await access("demo/frontend/web-dist/index.html");
  storage = await service.initialize();
  await service.runCommand("migrate", 0, '"status":"ready"');
  child = await service.start();
  status(await request(storage.service, "/ready"), 200, "Status");
  browser = createBrowserFixture({
    origin: storage.service, key: storage.apiKey, secrets: [storage.dbPassword, storage.connectionString, storage.cursorSecret],
  });
  const version = await browser.initialize();
  ({ origin } = await browser.startDashboard());
  console.log(`Browser fixture Chromium ${version}.`);
});

Before(async function () {
  this.view = await browser.openPage(origin);
  this.editor = await browser.openPage(origin);
});

After(async function () {
  try {
    if (browser) await browser.assertRequests();
    if (this.journey) {
      await browser.cleanPage(this.view.page, this.view.context);
      await browser.cleanPage(this.editor.page, this.editor.context);
      const logs = [...browser.logs, ...storage.logs].join("");
      for (const value of [...browser.privateValues, ...this.journey.privateValues]) {
        assert.ok(!logs.includes(value), "fixture logs omit credentials and memory content");
      }
    }
  } finally {
    const results = await Promise.allSettled([this.view?.context.close(), this.editor?.context.close()]);
    assert.ok(results.every((result) => result.status === "fulfilled"), "browser contexts closed");
  }
});

AfterAll({ timeout: 110_000 }, async () => {
  try {
    await browser?.close();
  } finally {
    try {
      if (child?.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGTERM");
        assert.equal((await closed)[0], 0, "the owned standalone service stopped gracefully");
      }
    } finally {
      await service.close();
    }
  }
});

Given("a saved memory has a retained previous version", async function () {
  this.journey = await createPreviousDraftJourney(this.view.page, this.editor.page);
  this.entry = await this.journey.fixture("gherkin");
  await this.journey.inspectFixture(this.entry);
  await this.journey.reveal(this.entry);
  await this.journey.retain.check();
});

When("I use the previous text in my draft from the keyboard", async function () {
  this.beforePreparation = await this.journey.prepareDraft();
});

Then("the draft has focus and the saved memory is unchanged", async function () {
  await this.journey.assertDraftOnly(this.entry, this.beforePreparation);
});

When("I explicitly save the draft from the keyboard", async function () {
  this.writeIndex = await this.journey.saveDraft();
});

Then("the saved memory contains the previous text", async function () {
  await this.journey.assertDraftSaved(this.entry, this.entry.record, this.writeIndex);
});
