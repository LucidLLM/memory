import assert from "node:assert/strict";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { createMemoryClient, MemoryApiError } from "@lucidllm/memory";
import { formatFailure } from "./cli.js";
import { evaluateFixture, extractFixture, fixtureProvenance, meetingSource as source } from "./extraction-fixture.js";
import { evaluateOllama, extractWithOllama, restoreOllamaFact } from "./ollama-extraction.js";

const userPrefix = "reviewed-extraction-demo-";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{64}$/u;
const maxCheckpointBytes = 4096;

type ModelFact = NonNullable<Awaited<ReturnType<typeof extractWithOllama>>>;

function propose(userId: string, proposalId: string, modelFact?: ModelFact) {
  const extracted = modelFact ?? extractFixture(source);
  assert.ok(extracted);
  return {
    userId,
    source,
    text: extracted.text,
    evidenceRefs: [source.id],
    metadata: {
      extraction: { proposal_id: proposalId, ...(modelFact?.provenance ?? fixtureProvenance) },
    },
  };
}

function newProposal(modelFact?: ModelFact) {
  return propose(`${userPrefix}${randomUUID()}`, randomUUID(), modelFact);
}

type Proposal = ReturnType<typeof propose>;
type CheckpointScope = { baseUrl: string; apiKey: string; sealKey: Buffer };
type CheckpointVersion = 1 | 2;

function proposalSeal(version: CheckpointVersion, proposal: Proposal, { baseUrl, apiKey, sealKey }: CheckpointScope) {
  return createHmac("sha256", sealKey)
    .update(JSON.stringify([`lucidllm:reviewed-extraction:v${version}`, baseUrl, apiKey, proposal]))
    .digest();
}

async function writeCheckpoint(path: string, version: CheckpointVersion, proposal: Proposal, scope: CheckpointScope) {
  const checkpoint = { version, proposal, seal: proposalSeal(version, proposal, scope).toString("hex") };
  const staging = await mkdtemp(join(dirname(path), ".reviewed-extraction-"));
  const stagedFile = join(staging, "proposal.json");
  await writeFile(stagedFile, JSON.stringify(checkpoint) + "\n", { flag: "wx", mode: 0o600 })
    .then(() => link(stagedFile, path))
    .finally(() => rm(staging, { recursive: true }));
}

async function readCheckpoint(path: string, scope: CheckpointScope): Promise<Proposal> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    assert.ok(stat.isFile() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.());
    const bytes = Buffer.alloc(maxCheckpointBytes + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    assert.ok(bytesRead <= maxCheckpointBytes);
    const checkpoint = JSON.parse(bytes.toString("utf8", 0, bytesRead)) as {
      version: unknown; proposal: Proposal; seal: string;
    } | null;
    assert.ok((checkpoint?.version === 1 || checkpoint?.version === 2) &&
      Object.keys(checkpoint).length === 3 && checkpoint.proposal &&
      typeof checkpoint.seal === "string" && hex.test(checkpoint.seal) && checkpoint.seal.length === 64);
    const { version, proposal } = checkpoint;
    assert.ok(timingSafeEqual(Buffer.from(checkpoint.seal, "hex"), proposalSeal(version, proposal, scope)));
    const { proposal_id: proposalId, ...provenance } = proposal.metadata.extraction;
    assert.ok(typeof proposal.userId === "string" && proposal.userId.startsWith(userPrefix) &&
      uuid.test(proposal.userId.slice(userPrefix.length)) && typeof proposalId === "string" && uuid.test(proposalId));
    const modelFact = version === 2 ? restoreOllamaFact(proposal.text, provenance) : undefined;
    assert.deepEqual(proposal, propose(proposal.userId, proposalId, modelFact));
    return proposal;
  } finally {
    await handle.close();
  }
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
  const [command, path] = args;
  if (args.length === 1 && command === "--evaluate") return evaluateFixture();
  if (args.length === 1 && command === "--evaluate-ollama") return evaluateOllama(env);
  const withModelWithdrawal = args.length === 2 && args.includes("--ollama") &&
    args.includes("--withdraw-before-approval");
  const ollama = (args.length === 1 && command === "--ollama") || withModelWithdrawal;
  const withdrawBeforeApproval = (args.length === 1 && command === "--withdraw-before-approval") ||
    withModelWithdrawal;
  const checkpointPath = args.length === 2 && path !== "--ollama" &&
    (command === "--prepare" || command === "--prepare-ollama" || command === "--resume") ? path : undefined;
  if (args.length > 0 && !withdrawBeforeApproval && !checkpointPath && !ollama) throw new Error("Invalid example argument.");
  const baseUrl = env.MEMORY_BASE_URL;
  const apiKey = env.MEMORY_API_KEY;
  if (!baseUrl || !apiKey) throw new Error("Set MEMORY_BASE_URL and MEMORY_API_KEY for the disposable service.");

  let proposal: Proposal;
  if (checkpointPath) {
    const key = env.MEMORY_EXTRACTION_SCOPE_KEY;
    if (!key || key.length !== 64 || !hex.test(key)) throw new Error("Set MEMORY_EXTRACTION_SCOPE_KEY to 64 lowercase hex characters.");
    const scope = { baseUrl, apiKey, sealKey: Buffer.from(key, "hex") };
    if (command !== "--resume") {
      const modelFact = command === "--prepare-ollama" ? await extractWithOllama(env) : undefined;
      if (modelFact === null) return { event: "no_proposal" };
      const proposal = newProposal(modelFact);
      await writeCheckpoint(checkpointPath, modelFact ? 2 : 1, proposal, scope);
      return { event: "prepared", proposal_id: proposal.metadata.extraction.proposal_id };
    }
    proposal = await readCheckpoint(checkpointPath, scope);
  } else if (ollama) {
    const modelFact = await extractWithOllama(env);
    if (!modelFact) return { event: "no_proposal" };
    proposal = newProposal(modelFact);
  } else {
    proposal = newProposal();
  }

  const { userId, source: reviewedSource, ...payload } = proposal;
  const { proposal_id: proposalId } = payload.metadata.extraction;
  output.write(JSON.stringify({ event: "proposal", user_id: userId, source: reviewedSource, ...payload }) + "\n");
  if (!await review(withdrawBeforeApproval, input, output)) {
    return { event: "cancelled", proposal_id: proposalId };
  }

  const client = createMemoryClient({ baseUrl, apiKey });
  const save = () => client.add({ userId, ...payload }, { idempotencyKey: proposalId });
  if (command === "--resume") {
    try {
      const receipt = await save();
      return { event: "saved", proposal_id: proposalId, memory_id: receipt.id, created_at: receipt.createdAt };
    } catch (error) {
      if (error instanceof MemoryApiError && error.status === 409 && error.code === "evidence_revoked") {
        return { event: "blocked", proposal_id: proposalId, reason: "evidence_revoked" };
      }
      throw error;
    }
  }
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
