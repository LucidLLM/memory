import { assistantConfig } from "./assistant.js";
import { createMemoryClient, MemoryApiError } from "@lucidllm/memory";

export function demoConfig(env: NodeJS.ProcessEnv) {
  const baseUrl = env.DEMO_MEMORY_BASE_URL;
  const apiKey = env.DEMO_MEMORY_API_KEY;
  if (!baseUrl || !apiKey) throw new Error("Set DEMO_MEMORY_BASE_URL and DEMO_MEMORY_API_KEY.");
  let client;
  try {
    client = createMemoryClient({ baseUrl, apiKey, timeoutMs: 3_000 });
  } catch (error) {
    if (error instanceof MemoryApiError) throw new Error("Check DEMO_MEMORY_BASE_URL and DEMO_MEMORY_API_KEY.");
    throw error;
  }
  const origin = env.DEMO_FRONTEND_ORIGIN ?? "http://127.0.0.1:5173";
  let url: URL | undefined;
  try { url = new URL(origin); } catch {}
  if (url?.origin !== origin || !["http:", "https:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("Set DEMO_FRONTEND_ORIGIN to an exact loopback HTTP or HTTPS origin.");
  }
  const port = env.DEMO_PORT ?? "3001";
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535) throw new Error("Set DEMO_PORT from 1 to 65535.");
  return { client, origin, port: Number(port), ...assistantConfig(env, baseUrl) };
}
