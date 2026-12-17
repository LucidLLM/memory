import { schemas } from "@lucidllm/memory-contracts";
import { preferenceKey } from "./preference-keys.js";
import { assistantConfig } from "./assistant.js";
import { createMemoryClient, MemoryApiError, type AssistantApplyInput } from "@lucidllm/memory";

function preferenceConfig(env: NodeJS.ProcessEnv, baseUrl: string) {
  const directory = env.DEMO_PREFERENCE_DIRECTORY;
  const workspace = env.DEMO_PREFERENCE_WORKSPACE;
  const pin = env.DEMO_PREFERENCE_PIN;
  const mira = env.DEMO_PREFERENCE_MIRA_API_KEY;
  const riley = env.DEMO_PREFERENCE_RILEY_API_KEY;
  const miraId = env.DEMO_PREFERENCE_MIRA_PRINCIPAL_ID;
  const rileyId = env.DEMO_PREFERENCE_RILEY_PRINCIPAL_ID;
  const confirm = env.DEMO_PREFERENCE_CONFIRM;
  const confirmDelete = env.DEMO_PREFERENCE_DELETE_CONFIRM;
  if ([directory, workspace, pin, mira, riley, miraId, rileyId, confirm, confirmDelete].every((value) => value === undefined)) return {};

  const invalid = new Error("Check the demo preference mapping, assistant settings and separate credentials.");
  if (!directory || !workspace || !pin || !mira || !riley || !env.DEMO_ASSISTANT_API_KEY ||
      new Set([mira, riley, env.DEMO_ASSISTANT_API_KEY, env.DEMO_MEMORY_API_KEY]).size !== 4) throw invalid;
  try {
    // Reading either key checks both entries and the independently configured digest.
    preferenceKey(directory, workspace, pin, "demo-mira");
    const miraClient = createMemoryClient({ baseUrl, apiKey: mira, timeoutMs: 3_000 });
    const rileyClient = createMemoryClient({ baseUrl, apiKey: riley, timeoutMs: 3_000 });
    const writer = (userId: string) => userId === "demo-mira" ? miraClient : rileyClient;
    const review = miraId !== undefined || rileyId !== undefined;
    const apply = (input: AssistantApplyInput) => writer(input.userId).applyAssistantWrite(input);
    for (const setting of [confirm, confirmDelete]) {
      if (setting !== undefined && (setting !== "true" || !review)) throw invalid;
    }
    if (review) {
      schemas.AuditEventHeader.shape.principal_id.parse(miraId);
      schemas.AuditEventHeader.shape.principal_id.parse(rileyId);
    }
    return {
      ...(review ? {
        preferenceScope(userId: string) {
          const key = preferenceKey(directory, workspace, pin, userId);
          const principal = userId === "demo-mira" ? miraId! : rileyId!;
          return { workspace, principal, key };
        },
      } : {}),
      ...(confirm ? { applyPreference: apply } : {}),
      ...(confirmDelete ? { applyPreferenceDelete: apply } : {}),
      resolvePreference(userId: string) {
        const key = preferenceKey(directory, workspace, pin, userId);
        return writer(userId).resolveAssistantKey({ userId, namespace: "preferences", key });
      },
    };
  } catch {
    throw invalid;
  }
}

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
  return { client, origin, port: Number(port), ...assistantConfig(env, baseUrl), ...preferenceConfig(env, baseUrl) };
}
