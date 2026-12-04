import {
  createMemoryClient, MemoryApiError, type AddOptions, type JsonObject, type Memory, type MetadataEquals, type Page,
} from "@lucidnodes/memory";

const client = createMemoryClient({ baseUrl: "http://127.0.0.1:8787", apiKey: "synthetic" });
export async function consume(userId: string, metadata: JsonObject, options: AddOptions): Promise<Page> {
  const receipt = await client.add({ userId, text: "synthetic", metadata }, options);
  const result: Memory = await client.get({ userId, id: receipt.id });
  if (!result.userId) throw new MemoryApiError("validation");
  if (result.revision) {
    await client.update({ userId, id: result.id, patch: { metadata, ifRevision: result.revision, retainPrevious: true } });
  }
  const previous = await client.previous({ userId, id: receipt.id });
  if (previous.previous?.text === "") throw new MemoryApiError("response");
  const metadataEquals: MetadataEquals = { key: "Notebook.Tag", value: "" };
  const resultWithExplanation = await client.search({
    userId, query: "synthetic", sourceRef: "Notebook.Page-12", metadataEquals, explain: true,
  });
  const mode: "lexical" | undefined = resultWithExplanation.explanation?.mode;
  if (mode === undefined) throw new MemoryApiError("response");
  return client.list({ userId });
}
