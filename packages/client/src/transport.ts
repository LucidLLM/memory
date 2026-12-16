import { operations, schemas } from "@lucidllm/memory-contracts";
import { MemoryApiError, type RequestOptions } from "./types.js";

type Operation = typeof operations[number];
type OperationId = Operation["id"];
type Decoder<T> = (body: unknown) => T;
type Call<T> = { body?: object; query?: object; id?: string; sequence?: string; key?: string; decode: Decoder<T> };
type Transport = {
  base: string;
  fetch?: typeof globalThis.fetch | undefined;
  timeoutMs?: number | undefined;
  credentials: RequestCredentials;
  mode?: RequestMode;
  headers: (operation: Operation, headers: Headers) => void;
};

const routes = Object.fromEntries(operations.map((route) => [route.id, route])) as Record<OperationId, Operation>;
const defaultTimeout = 10_000;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const mediaType = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

export function validatedTimeout(value: number | undefined, fallback = defaultTimeout): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > 120_000) throw new MemoryApiError("validation");
  return value;
}

export function safePrefix(path: string): string {
  if (path === "" || path === "/") return "";
  const prefix = path.endsWith("/") ? path.slice(0, -1) : path;
  if (!prefix.startsWith("/") || prefix.slice(1).split("/").some((segment) =>
    segment === "." || segment === ".." || !/^[A-Za-z0-9._~-]+$/.test(segment))) {
    throw new MemoryApiError("validation");
  }
  return prefix;
}

export function requester(transport: Transport) {
  const implementation = transport.fetch ?? globalThis.fetch;
  const fallbackTimeout = validatedTimeout(transport.timeoutMs);
  if (typeof implementation !== "function") throw new MemoryApiError("validation");

  const dispatch: typeof globalThis.fetch = transport.fetch ?? implementation.bind(globalThis);

  return async function send<T>(id: OperationId, call: Call<T>, options: RequestOptions = {}): Promise<T> {
    const operation = routes[id];
    const read = operation.method === "get" || id === "searchMemories" || id === "lookupEvidence" ||
      id === "filteredSemanticIndexCoverage" || id === "previewEvidenceWithdrawal" || id === "resolveAssistantKey";
    const timeout = validatedTimeout(options.timeoutMs, fallbackTimeout);
    const external = options.signal;
    if (external?.aborted) throw new MemoryApiError("cancelled");
    const controller = new AbortController();
    let interruption: MemoryApiError | undefined;
    let cancelDispatch: ((error: MemoryApiError) => void) | undefined;
    const stopped = new Promise<never>((_resolve, reject) => { cancelDispatch = reject; });
    const end = (kind: "timeout" | "cancelled") => {
      if (interruption) return;
      interruption = new MemoryApiError(kind, { retryable: kind === "timeout" && read });
      controller.abort();
      cancelDispatch?.(interruption);
    };
    const onAbort = () => end("cancelled");
    external?.addEventListener("abort", onAbort, { once: true });
    const deadline = performance.now() + timeout;
    const timer = setTimeout(() => end("timeout"), timeout);

    async function run(): Promise<T> {
      let path: string = operation.path;
      if (call.id) path = path.replace("{id}", encodeURIComponent(call.id));
      if (call.sequence) path = path.replace("{sequence}", encodeURIComponent(call.sequence));
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(call.query ?? {})) {
        if (value !== undefined) query.set(key, String(value));
      }
      const suffix = query.size ? `?${query}` : "";
      const headers = new Headers({ Accept: "application/json" });
      if (call.body) headers.set("Content-Type", "application/json");
      if (call.key) headers.set("Idempotency-Key", call.key);
      transport.headers(operation, headers);
      let response: Response;
      try {
        response = await dispatch(transport.base + path + suffix, {
          method: operation.method.toUpperCase(), credentials: transport.credentials,
          redirect: "manual", signal: controller.signal, headers,
          ...(transport.mode ? { mode: transport.mode } : {}),
          ...(call.body ? { body: JSON.stringify(call.body) } : {}),
        });
      } catch {
        throw interruption ?? new MemoryApiError("network", { retryable: read });
      }

      const status = response.status;
      const header = schemas.RequestId.safeParse(response.headers.get("x-request-id"));
      const details = { status, ...(header.success ? { requestId: header.data } : {}) };
      if ((status >= 300 && status < 400) || response.type === "opaqueredirect") {
        throw new MemoryApiError("redirect", details);
      }
      const expected = operation.success;
      if (!header.success || (status !== expected && (status < 400 || status > 599))) {
        throw new MemoryApiError("response", details);
      }
      if (expected !== 204 || status !== 204) {
        if (!mediaType.test(response.headers.get("content-type") ?? "")) {
          throw new MemoryApiError("response", details);
        }
      }
      let raw: ArrayBuffer;
      try {
        raw = await response.arrayBuffer();
      } catch {
        throw interruption ?? new MemoryApiError("network", { ...details, retryable: read });
      }
      if (status === 204) {
        if (raw.byteLength !== 0) throw new MemoryApiError("response", details);
        return call.decode(undefined);
      }
      let data: unknown;
      try {
        data = JSON.parse(utf8.decode(raw)) as unknown;
      } catch {
        throw new MemoryApiError("response", details);
      }
      if (status !== expected) {
        const error = schemas.Error.safeParse(data);
        if (!error.success || error.data.error.request_id !== header.data) throw new MemoryApiError("response", details);
        throw new MemoryApiError("http", {
          ...details, code: error.data.error.code, retryable: read && status === 503 && error.data.error.code === "unavailable",
        });
      }
      try {
        return call.decode(data);
      } catch {
        throw new MemoryApiError("response", details);
      }
    }

    try {
      const result = await Promise.race([stopped, run()]);
      if (interruption) throw interruption;
      if (performance.now() >= deadline) throw new MemoryApiError("timeout", { retryable: read });
      return result;
    } finally {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
      controller.abort();
    }
  };
}
