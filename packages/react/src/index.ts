import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { browserClientState, MemoryApiError, type HostMemoryClient, type SearchInput, type SearchResult } from "@lucidnodes/memory/browser";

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
  | ({ status: "success" | "empty" } & SearchResult)
  | { status: "error"; error: MemoryApiError };

export function useMemorySearch(input: SearchInput, { enabled = true }: { enabled?: boolean } = {}): SearchState & { cancel: () => void } {
  const scope = useScope();
  const { userId, query, limit, sourceRef, createdFrom, explain, metadataEquals } = input;
  const metadataKey = metadataEquals?.key;
  const metadataValue = metadataEquals?.value;
  const malformedMetadata = metadataEquals !== undefined &&
    (metadataEquals === null || typeof metadataEquals !== "object" || Array.isArray(metadataEquals) || Object.keys(metadataEquals).length !== 2 ||
      !Object.hasOwn(metadataEquals, "key") || !Object.hasOwn(metadataEquals, "value") ||
      typeof metadataKey !== "string" || typeof metadataValue !== "string");
  const key = useMemo(() => ({
    scope, userId, query, limit, sourceRef, createdFrom, metadataKey, metadataValue, malformedMetadata, explain,
    enabled: enabled && query.trim().length > 0,
  }), [scope, userId, query, limit, sourceRef, createdFrom, metadataKey, metadataValue, malformedMetadata, explain, enabled]);
  const [snapshot, setSnapshot] = useState<{ key: typeof key; view: SearchState }>();
  const pending = useRef<{ key: typeof key; controller: AbortController }>();

  useEffect(() => {
    if (!key.enabled) return;
    const controller = new AbortController();
    const request = { key, controller };
    pending.current = request;
    async function search() {
      try {
        if (key.malformedMetadata) throw new MemoryApiError("validation");
        const metadataEquals = key.metadataKey === undefined || key.metadataValue === undefined ?
          undefined : { key: key.metadataKey, value: key.metadataValue };
        const result = await key.scope.client.search({
          userId: key.userId, query: key.query, ...(key.limit === undefined ? {} : { limit: key.limit }),
          ...(key.sourceRef === undefined ? {} : { sourceRef: key.sourceRef }),
          ...(key.createdFrom === undefined ? {} : { createdFrom: key.createdFrom }),
          ...(metadataEquals === undefined ? {} : { metadataEquals }),
          ...(key.explain === true ? { explain: true } : {}),
        }, { signal: controller.signal });
        if (pending.current === request) {
          const explanation = key.explain === true ? result.explanation : undefined;
          if (key.explain === true && (explanation?.mode !== "lexical" || explanation.matchedOn !== "live_text" ||
            explanation.sourceFilterApplied !== (key.sourceRef !== undefined))) {
            throw new MemoryApiError("response");
          }
          pending.current = undefined;
          setSnapshot({ key, view: {
            status: result.items.length ? "success" : "empty",
            items: result.items,
            ...(explanation ? { explanation: {
              mode: explanation.mode, matchedOn: explanation.matchedOn, sourceFilterApplied: explanation.sourceFilterApplied,
            } } : {}),
          } });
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
