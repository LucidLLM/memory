import { contractState } from "@lucidllm/memory-contracts";
import { memoryMethods, serverMethods } from "./client.js";
import { requester, safePrefix } from "./transport.js";
import { MemoryApiError, type MemoryAssistantWriteClient } from "./types.js";

export const clientState = contractState;
export { MemoryApiError } from "./types.js";
export type * from "./types.js";

export type MemoryClientOptions = { baseUrl: string; apiKey: string; fetch?: typeof globalThis.fetch; timeoutMs?: number };

export function createMemoryClient(options: MemoryClientOptions): MemoryAssistantWriteClient {
  const { baseUrl, apiKey } = options;
  const raw = typeof baseUrl === "string" && /^https?:\/\/[^/]+(\/.*)?$/.exec(baseUrl);
  if (!raw || /[\\\s?#]/.test(baseUrl) || typeof apiKey !== "string" || !/^[A-Za-z0-9._~-]{1,512}$/.test(apiKey)) {
    throw new MemoryApiError("validation");
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new MemoryApiError("validation");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.port === "0" || (url.protocol !== "https:" && !loopback) || raw[0].split("/")[2]?.includes("@")) {
    throw new MemoryApiError("validation");
  }

  const send = requester({
    base: url.origin + safePrefix(raw[1] ?? ""), fetch: options.fetch, timeoutMs: options.timeoutMs,
    credentials: "omit",
    headers(operation, headers) {
      if (operation.protected) headers.set("Authorization", `Bearer ${apiKey}`);
    },
  });
  return { ...memoryMethods(send), ...serverMethods(send) };
}
