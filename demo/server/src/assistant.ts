import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createMemoryClient } from "@lucidllm/memory";
import { schemas } from "@lucidllm/memory-contracts";

const run = promisify(execFile);
const graph = fileURLToPath(new URL("../../../examples/mcp/assistant_graph.py", import.meta.url));
const match = schemas.Memory.pick({ id: true, text: true }).strict().extend({
  revision: schemas.Memory.shape.revision.unwrap().nullable(),
  source_ref: schemas.Memory.shape.source_ref.unwrap().nullable(),
});
const result = schemas.SearchResult.pick({ items: true }).strict().extend({
  items: match.array().max(5),
  request_id: schemas.RequestId.refine((id) => id[14] === "4" && id === id.toLowerCase()).optional(),
});

export function assistantConfig(env: NodeJS.ProcessEnv, baseUrl: string) {
  const python = env.DEMO_ASSISTANT_PYTHON;
  const apiKey = env.DEMO_ASSISTANT_API_KEY;
  if (python === undefined && apiKey === undefined) return {};
  if (!python || !isAbsolute(python) || !apiKey?.trim()) {
    throw new Error("Set DEMO_ASSISTANT_PYTHON to an absolute path and DEMO_ASSISTANT_API_KEY to a read credential.");
  }

  let pending = 0;
  async function assistant(userId: string, query: string) {
    if (pending >= 2) throw new Error("Assistant busy");
    pending++;
    try {
      // Start one isolated graph per read. Never mutate the host's environment between sessions.
      const task = run(python!, ["-I", graph, "--stdio"], {
        env: { MEMORY_BASE_URL: baseUrl, MEMORY_API_KEY: apiKey, MEMORY_USER_ID: userId },
        timeout: 25_000, killSignal: "SIGKILL", maxBuffer: 1_048_576, encoding: "buffer",
      });
      // An early interpreter exit may close stdin before the write. The task observes its exit.
      task.child.stdin!.on("error", () => {}).end(JSON.stringify({ query }));
      const { stdout } = await task;
      return result.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout)));
    } finally {
      pending--;
    }
  }
  return { assistant, assistantReader: createMemoryClient({ baseUrl, apiKey, timeoutMs: 3_000 }) };
}
