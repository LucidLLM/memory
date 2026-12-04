import {
  createMemoryClient, MemoryApiError, type AddOptions, type JsonObject, type Memory, type Page,
} from "@lucidnodes/memory";

const client = createMemoryClient({ baseUrl: "http://127.0.0.1:8787", apiKey: "synthetic" });
export async function consume(userId: string, metadata: JsonObject, options: AddOptions): Promise<Page> {
  const receipt = await client.add({ userId, text: "synthetic", metadata }, options);
  const result: Memory = await client.get({ userId, id: receipt.id });
  if (!result.userId) throw new MemoryApiError("validation");
  return client.list({ userId });
}
