import { pathToFileURL } from "node:url";
import { createMemoryClient, MemoryApiError } from "@lucidnodes/memory";

export async function main(args: string[], env: NodeJS.ProcessEnv) {
  const [command, argument, ...rest] = args;
  const baseUrl = env.MEMORY_BASE_URL;
  const apiKey = env.MEMORY_API_KEY;
  const userId = env.MEMORY_USER_ID;
  if (!baseUrl || !apiKey || !userId) throw new Error("Set MEMORY_BASE_URL, MEMORY_API_KEY and MEMORY_USER_ID.");
  const client = createMemoryClient({ baseUrl, apiKey });

  switch (command) {
    case "status":
      return { health: (await client.health()).status, readiness: (await client.ready()).status };
    case "add":
      if (argument && rest.length === 0) {
        return client.add({ userId, text: argument },
          env.MEMORY_IDEMPOTENCY_KEY ? { idempotencyKey: env.MEMORY_IDEMPOTENCY_KEY } : {});
      }
      break;
    case "search":
      if (argument && rest.length === 0) return { ids: (await client.search({ userId, query: argument })).items.map((item) => item.id) };
      break;
    case "list":
      return { ids: (await client.list({ userId })).items.map((item) => item.id) };
    case "get":
    case "show":
      if (argument && rest.length === 0) {
        const record = await client.get({ userId, id: argument });
        return command === "show" ? record : { id: record.id };
      }
      break;
    case "update":
      if (argument && rest.length === 1 && rest[0]) return { id: (await client.update({ userId, id: argument, patch: { text: rest[0] } })).id };
      break;
    case "delete":
      if (argument && rest.length === 0) {
        await client.delete({ userId, id: argument });
        return { id: argument, deleted: true };
      }
      break;
  }
  throw new Error("Use status, add TEXT, search QUERY, list, get ID, show ID, update ID TEXT, or delete ID.");
}

export function formatFailure(error: unknown) {
  if (error instanceof MemoryApiError) {
    return { error: error.code ?? error.kind, request_id: error.requestId };
  }
  if (error instanceof Error && /^(?:Set MEMORY_|Use status)/.test(error.message)) {
    return { error: error.message };
  }
  return { error: "Example failed." };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2), process.env).then((result) => {
    process.stdout.write(JSON.stringify(result) + "\n");
  }).catch((error: unknown) => {
    process.stderr.write(JSON.stringify(formatFailure(error)) + "\n");
    process.exitCode = 1;
  });
}
