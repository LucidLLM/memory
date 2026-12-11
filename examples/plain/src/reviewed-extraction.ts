import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { createMemoryClient } from "@lucidllm/memory";
import { formatFailure } from "./cli.js";

const source = { id: "Fixture.Extraction-Meeting", text: "Decision: Send a written agenda before each meeting." };
const prompt = "Return the meeting decision without the Decision: prefix. Preserve its wording.";

function propose(message: typeof source) {
  return {
    text: message.text.slice("Decision: ".length),
    evidenceRefs: [message.id],
    metadata: {
      extraction: {
        proposal_id: randomUUID(), model: "synthetic-meeting-extractor", model_version: "1",
        prompt_version: "1", prompt_sha256: createHash("sha256").update(prompt, "utf8").digest("hex"),
      },
    },
  };
}

async function review(withdrawBeforeApproval: boolean, input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const lines = createInterface({ input });
  try {
    output.write(withdrawBeforeApproval
      ? "Type APPROVE to withdraw this synthetic source and then try to save the displayed proposal.\n"
      : "Type APPROVE to save the displayed proposal.\n");
    const { value } = await lines[Symbol.asyncIterator]().next();
    return value === "APPROVE";
  } finally {
    lines.close();
  }
}

export async function runReviewedExtraction(args: string[], env: NodeJS.ProcessEnv,
  input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const withdrawBeforeApproval = args.length === 1 && args[0] === "--withdraw-before-approval";
  if (args.length > 0 && !withdrawBeforeApproval) throw new Error("Invalid example argument.");
  const baseUrl = env.MEMORY_BASE_URL;
  const apiKey = env.MEMORY_API_KEY;
  if (!baseUrl || !apiKey) throw new Error("Set MEMORY_BASE_URL and MEMORY_API_KEY for the disposable service.");

  const userId = `reviewed-extraction-demo-${randomUUID()}`;
  const proposal = propose(source);
  const { proposal_id: proposalId } = proposal.metadata.extraction;
  output.write(JSON.stringify({ event: "proposal", user_id: userId, source, ...proposal }) + "\n");
  if (!await review(withdrawBeforeApproval, input, output)) {
    return { event: "cancelled", proposal_id: proposalId };
  }

  const client = createMemoryClient({ baseUrl, apiKey });
  const save = () => client.add({ userId, ...proposal }, { idempotencyKey: proposalId });
  if (withdrawBeforeApproval) {
    const selection = { userId, evidenceRef: source.id };
    const preview = await client.previewEvidenceWithdrawal(selection);
    assert.deepEqual(preview.items, []);
    const withdrawal = await client.applyEvidenceWithdrawal({ ...selection, items: [], reviewToken: preview.reviewToken });
    assert.deepEqual(withdrawal, { deletedIds: [], keptIds: [] });
    await assert.rejects(save, { name: "MemoryApiError", status: 409, code: "evidence_revoked" });
    const page = await client.list({ userId });
    assert.deepEqual(page.items, []);
    assert.equal(page.nextCursor, null);
    return { event: "blocked", proposal_id: proposalId, reason: "evidence_revoked" };
  }

  const receipt = await save();
  assert.deepEqual(await save(), receipt);
  const record = await client.get({ userId, id: receipt.id });
  assert.equal(record.text, proposal.text);
  assert.deepEqual(record.evidenceRefs, proposal.evidenceRefs);
  assert.deepEqual(record.metadata, proposal.metadata);
  return { event: "saved", proposal_id: proposalId, memory_id: receipt.id };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runReviewedExtraction(process.argv.slice(2), process.env, stdin, stdout).then((result) => {
    stdout.write(JSON.stringify(result) + "\n");
  }).catch((error: unknown) => {
    process.stderr.write(JSON.stringify(formatFailure(error)) + "\n");
    process.exitCode = 1;
  });
}
