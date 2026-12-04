import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { browserClientState, MemoryApiError, type HostMemoryClient, type Memory, type SearchInput } from "@lucidnodes/memory/browser";

export const reactState = browserClientState;

type Scope = { client: HostMemoryClient; sessionKey?: string | undefined };
const MemoryContext = createContext<Scope | undefined>(undefined);

export function MemoryProvider({ client, sessionKey, children }: Scope & { children?: ReactNode }) {
  const value = useMemo(() => ({ client, sessionKey }), [client, sessionKey]);
  return createElement(MemoryContext.Provider, { value }, children);
}

function useScope(): Scope {
  const scope = useContext(MemoryContext);
  if (!scope) throw new Error("Wrap this component in a MemoryProvider.");
  return scope;
}

export function useMemoryClient(): HostMemoryClient {
  return useScope().client;
}

type SearchState =
  | { status: "idle" | "loading" | "cancelled" }
  | { status: "success" | "empty"; items: Memory[] }
  | { status: "error"; error: MemoryApiError };

export function useMemorySearch(input: SearchInput, { enabled = true }: { enabled?: boolean } = {}): SearchState & { cancel: () => void } {
  const scope = useScope();
  const { userId, query, limit } = input;
  const key = useMemo(() => ({ scope, userId, query, limit, enabled: enabled && query.trim().length > 0 }),
    [scope, userId, query, limit, enabled]);
  const [snapshot, setSnapshot] = useState<{ key: typeof key; view: SearchState }>();
  const pending = useRef<{ key: typeof key; controller: AbortController }>();

  useEffect(() => {
    if (!key.enabled) return;
    const controller = new AbortController();
    const request = { key, controller };
    pending.current = request;
    async function search() {
      try {
        const result = await key.scope.client.search({
          userId: key.userId, query: key.query, ...(key.limit === undefined ? {} : { limit: key.limit }),
        }, { signal: controller.signal });
        if (pending.current === request) {
          pending.current = undefined;
          setSnapshot({ key, view: { status: result.items.length ? "success" : "empty", items: result.items } });
        }
      } catch (error) {
        if (pending.current === request) {
          pending.current = undefined;
          const failure = error instanceof MemoryApiError ? error : new MemoryApiError("network");
          setSnapshot({ key, view: failure.kind === "cancelled" ? { status: "cancelled" } : { status: "error", error: failure } });
        }
      }
    }
    void search();
    return () => {
      if (pending.current === request) pending.current = undefined;
      controller.abort();
    };
  }, [key]);

  const cancel = useCallback(() => {
    const request = pending.current;
    if (!request || request.key !== key) return;
    pending.current = undefined;
    request.controller.abort();
    setSnapshot({ key, view: { status: "cancelled" } });
  }, [key]);

  const state = !key.enabled ? { status: "idle" as const } :
    snapshot?.key === key ? snapshot.view : { status: "loading" as const };
  return { ...state, cancel };
}
