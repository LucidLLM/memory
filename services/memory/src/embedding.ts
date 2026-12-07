import { createHash } from "node:crypto";
import type { MemoryEmbeddingProvider } from "@lucidllm/memory-server";

const maxResponseBytes = 256 * 1024;
const deadlineMs = 8_000;
const invalidSettings = "Set a loopback MEMORY_OLLAMA_URL, local MEMORY_OLLAMA_MODEL and MEMORY_OLLAMA_DIMENSIONS.";

async function readVector(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("The embedding request failed.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let json = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > maxResponseBytes) throw new Error("The embedding response exceeded its limit.");
      json += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  const body: unknown = JSON.parse(json + decoder.decode());
  if (typeof body === "object" && body !== null && "embeddings" in body &&
      Array.isArray(body.embeddings) && body.embeddings.length === 1) return body.embeddings[0];
  throw new Error("The embedding response was invalid.");
}

export function ollamaEmbedding(environment: NodeJS.ProcessEnv): MemoryEmbeddingProvider | undefined {
  const origin = environment.MEMORY_OLLAMA_URL;
  const model = environment.MEMORY_OLLAMA_MODEL;
  const width = environment.MEMORY_OLLAMA_DIMENSIONS;
  const generation = environment.MEMORY_OLLAMA_GENERATION;
  if (origin === undefined && model === undefined && width === undefined && generation === undefined) return undefined;
  const dimensions = Number(width);
  if (!origin || !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[1-9][0-9]{0,4})?\/?$/.test(origin) ||
      !model || !/^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/.test(model) || /(?:[:\-]cloud)$/i.test(model) ||
      !width || !/^[0-9]{1,4}$/.test(width) || dimensions < 2 || dimensions > 4096 ||
      (generation !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(generation))) throw new Error(invalidSettings);
  let endpoint: URL;
  try {
    endpoint = new URL("/api/embed", origin);
  } catch {
    throw new Error(invalidSettings);
  }
  const identity = createHash("sha256")
    .update(JSON.stringify([endpoint.href, model, dimensions, generation ?? "1"])).digest("hex");

  return {
    identity, dimensions,
    async embed(text) {
      const response = await fetch(endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(deadlineMs),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, input: text, truncate: false }),
      });
      return readVector(response);
    },
  };
}
