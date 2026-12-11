import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createMemoryClient, MemoryApiError } from "@lucidllm/memory";
import { formatFailure } from "./cli.js";

const syntheticMemories = [
  "Synthetic notebook reminder: bring spare pencils.",
  "Synthetic notebook reminder: check the room booking.",
] as const;

type ModelInput = { id: string; revision: string; text: string };
type InvokeModel = (invocation: {
  id: string;
  memories: readonly Readonly<ModelInput>[];
}) => void | Promise<void>;
type Correlation = { user_id: string; request_id: string };
type WalkthroughEvent = Correlation & (
  | { event: "service_response"; revision_ids: string[] }
  | { event: "model_invocation"; invocation_id: string; revision_ids: string[] }
  | { event: "revision_availability"; id: string; revision: string; status: "unavailable" }
);

const simulateModel: InvokeModel = ({ memories }) => {
  assert.ok(memories.every(({ text }) => syntheticMemories.some((synthetic) => synthetic === text)));
};

export async function verifyRecallReceipts(
  env: NodeJS.ProcessEnv,
  emit: (event: WalkthroughEvent) => void,
  invokeModel: InvokeModel,
) {
  const { MEMORY_BASE_URL: baseUrl, MEMORY_API_KEY: apiKey, MEMORY_ERASE_API_KEY: eraseKey } = env;
  if (!baseUrl || !apiKey || !eraseKey || apiKey === eraseKey) {
    throw new Error("Set MEMORY_BASE_URL and distinct MEMORY_API_KEY and MEMORY_ERASE_API_KEY values.");
  }

  const caller = createMemoryClient({ baseUrl, apiKey });
  const operator = createMemoryClient({ baseUrl, apiKey: eraseKey });
  const userId = `recall-receipts-demo-${randomUUID()}`;
  const [firstText, secondText] = syntheticMemories;
  const first = await caller.add({ userId, text: firstText });
  const second = await caller.add({ userId, text: secondText });
  const fixtures = new Map<string, string>([[first.id, firstText], [second.id, secondText]]);

  let requestId: string | null = null;
  const searchClient = createMemoryClient({
    baseUrl,
    apiKey,
    async fetch(resource, options) {
      const response = await globalThis.fetch(resource, options);
      requestId = response.headers.get("x-request-id");
      return response;
    },
  });
  const { items } = await searchClient.search({ userId, query: "notebook", mode: "lexical", limit: syntheticMemories.length });
  assert.ok(requestId);
  assert.equal(items.length, syntheticMemories.length);
  assert.equal(new Set(items.map(({ id }) => id)).size, syntheticMemories.length);
  const returned = items.map(({ id, userId: owner, revision, text }) => {
    assert.equal(owner, userId);
    assert.equal(text, fixtures.get(id));
    assert.ok(revision);
    return { id, revision, text };
  });
  const correlation = { user_id: userId, request_id: requestId };
  emit({ event: "service_response", ...correlation, revision_ids: returned.map(({ revision }) => revision) });

  const selected = returned.find(({ id }) => id === first.id)!;
  // The second create started after the first committed, on the same database clock.
  const historicalRead = { userId, id: selected.id, asOf: second.createdAt };
  const beforeErase = await caller.get(historicalRead);
  assert.equal(beforeErase.id, selected.id);
  assert.equal(beforeErase.userId, userId);
  assert.equal(beforeErase.revision, selected.revision);
  assert.equal(beforeErase.text, selected.text);

  const invocationId = randomUUID();
  const modelInput = [selected];
  const modelRevisions = modelInput.map(({ revision }) => revision);
  await invokeModel({ id: invocationId, memories: modelInput });
  emit({ event: "model_invocation", ...correlation, invocation_id: invocationId, revision_ids: modelRevisions });

  await operator.eraseMemory({
    userId,
    id: selected.id,
    ifRevision: selected.revision,
    idempotencyKey: randomUUID(),
  });
  await assert.rejects(caller.get(historicalRead), (error: unknown) =>
    error instanceof MemoryApiError && error.status === 404 && error.code === "not_found");
  emit({
    event: "revision_availability",
    ...correlation,
    id: selected.id,
    revision: selected.revision,
    status: "unavailable",
  });
}

export function formatRecallFailure(error: unknown) {
  if (error instanceof MemoryApiError) {
    return { error: error.kind, status: error.status, request_id: error.requestId };
  }
  return formatFailure(error);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void verifyRecallReceipts(process.env, (event) => {
    process.stdout.write(JSON.stringify(event) + "\n");
  }, simulateModel).catch((error: unknown) => {
    process.stderr.write(JSON.stringify(formatRecallFailure(error)) + "\n");
    process.exitCode = 1;
  });
}
