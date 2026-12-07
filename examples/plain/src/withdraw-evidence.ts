import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import { createMemoryClient } from "@lucidllm/memory";
import { formatFailure } from "./cli.js";

export async function withdrawEvidence(env: NodeJS.ProcessEnv) {
  const baseUrl = env.MEMORY_BASE_URL;
  const apiKey = env.MEMORY_API_KEY;
  if (!baseUrl || !apiKey) throw new Error("Set MEMORY_BASE_URL and MEMORY_API_KEY for the disposable service.");

  const client = createMemoryClient({ baseUrl, apiKey });
  const userId = `source-withdrawal-demo-${randomUUID()}`;
  const evidenceRef = "Synthetic.Ticket-24";
  const independentRef = "Synthetic.Approved-Policy";
  const selection = { userId, evidenceRef };
  const profile = { userId, keys: ["invoice_route", "update_summary"] };
  const invoice = "Route invoices to the temporary red queue.";
  const summary = "Customer updates require a one-page summary.";
  const fixtureIds: string[] = [];

  try {
    const removed = await client.add({
      userId,
      text: invoice,
      metadata: { profile: { invoice_route: "temporary red queue" } },
      evidenceRefs: [evidenceRef],
    });
    fixtureIds.push(removed.id);
    const kept = await client.add({
      userId,
      text: summary,
      metadata: { profile: { update_summary: "one page" } },
      evidenceRefs: [evidenceRef, independentRef],
    });
    fixtureIds.push(kept.id);

    const preview = await client.previewEvidenceWithdrawal(selection);
    assert.equal(preview.items.length, 2);
    const removedItem = preview.items.find(({ id }) => id === removed.id);
    const keptItem = preview.items.find(({ id }) => id === kept.id);
    assert.ok(removedItem);
    assert.equal(removedItem.action, "delete");
    assert.ok(keptItem);
    assert.equal(keptItem.action, "keep");
    assert.deepEqual(keptItem.remainingEvidenceRefs, [independentRef]);
    assert.deepEqual((await client.search({ userId, query: "invoices" })).items.map(({ id }) => id), [removed.id]);
    assert.deepEqual((await client.search({ userId, query: "summary" })).items.map(({ id }) => id), [kept.id]);
    assert.deepEqual((await client.refreshProfile(profile)).attributes.map(({ key }) => key), profile.keys);
    console.log("Proposed changes to synthetic memories");
    console.table([
      { fact: invoice, change: "Delete", remainingEvidence: "None" },
      { fact: summary, change: "Keep", remainingEvidence: keptItem.remainingEvidenceRefs.join(", ") },
    ]);

    const input = createInterface({ input: stdin, output: stdout });
    const approval = await input.question("Type WITHDRAW to apply this preview, or press Enter to stop. ")
      .finally(() => input.close());
    if (approval === "WITHDRAW") {
      const items = preview.items.map(({ id, revision }) => ({ id, revision }));
      const receipt = await client.applyEvidenceWithdrawal({ ...selection, items, reviewToken: preview.reviewToken });
      assert.deepEqual(receipt.deletedIds, [removed.id]);
      assert.deepEqual(receipt.keptIds, [kept.id]);

      assert.deepEqual((await client.search({ userId, query: "invoices" })).items, []);
      const recall = await client.search({ userId, query: "summary" });
      assert.deepEqual(recall.items.map(({ id, text, evidenceRefs }) => ({ id, text, evidenceRefs })), [
        { id: kept.id, text: summary, evidenceRefs: [independentRef] },
      ]);
      const { attributes } = await client.refreshProfile(profile);
      assert.deepEqual(attributes.map(({ key, value }) => ({ key, value })), [
        { key: "update_summary", value: "one page" },
      ]);
      const remaining = await client.lookupEvidence(selection);
      assert.deepEqual(remaining.items, []);
      assert.equal(remaining.nextCursor, null);
      console.log("Verified withdrawn-only fact is absent from recall and profile.");
      console.log("Verified independently supported fact is still recalled with its remaining evidence.");
    } else {
      console.log("Withdrawal cancelled.");
    }
  } finally {
    await Promise.all(fixtureIds.map((id) => client.delete({ userId, id })));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void withdrawEvidence(process.env).catch((error: unknown) => {
    process.stderr.write(JSON.stringify(formatFailure(error)) + "\n");
    process.exitCode = 1;
  });
}
