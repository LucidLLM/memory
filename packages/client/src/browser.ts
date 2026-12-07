import { contractState } from "@lucidllm/memory-contracts";
import { memoryMethods } from "./client.js";
import { requester, safePrefix } from "./transport.js";
import { MemoryApiError, type MemoryClient, type MemoryFilteredSemanticCoverageClient, type SearchMode } from "./types.js";

export const browserClientState = contractState;
export { MemoryApiError } from "./types.js";
export type * from "./types.js";

export type HostMemoryClientOptions = {
  basePath: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  csrfToken?: () => string | undefined;
};
export type HostMemoryClient<Mode extends SearchMode = "lexical"> = MemoryClient<Mode>;

export function createHostMemoryClient(options: HostMemoryClientOptions): MemoryFilteredSemanticCoverageClient {
  const base = typeof options.basePath === "string" && safePrefix(options.basePath);
  if (!base) throw new MemoryApiError("validation");
  return memoryMethods(requester({
    base, fetch: options.fetch, timeoutMs: options.timeoutMs, credentials: "same-origin", mode: "same-origin",
    headers(operation, headers) {
      if (operation.method === "get") return;
      let token: string | undefined;
      try {
        token = options.csrfToken?.();
      } catch {
        throw new MemoryApiError("validation");
      }
      if (token === undefined) return;
      if (typeof token !== "string" || !/^[A-Za-z0-9._~+/=-]{1,512}$/.test(token)) throw new MemoryApiError("validation");
      headers.set("X-Memory-CSRF", token);
    },
  }));
}
