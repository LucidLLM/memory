import type { JsonObject } from "@lucidnodes/memory-contracts";

export type { Json, JsonObject } from "@lucidnodes/memory-contracts";

export type RequestOptions = { timeoutMs?: number; signal?: AbortSignal };
export type AddOptions = RequestOptions & { idempotencyKey?: string };
export type Status = { status: "ok" };
export type Receipt = { id: string; createdAt: string };
export type Memory = Receipt & { userId: string; text: string; metadata: JsonObject; updatedAt: string };
export type Page = { items: Memory[]; nextCursor: string | null };
export type SearchResult = { items: Memory[] };
export type UserScope = { userId: string };
export type MemoryId = UserScope & { id: string };
export type AddInput = UserScope & { text: string; metadata?: JsonObject };
export type ListInput = UserScope & { limit?: number; cursor?: string };
export type SearchInput = UserScope & { query: string; limit?: number };
export type Patch = { text?: string; metadata?: JsonObject };

export interface MemoryClient {
  health(options?: RequestOptions): Promise<Status>;
  ready(options?: RequestOptions): Promise<Status>;
  add(input: AddInput, options?: AddOptions): Promise<Receipt>;
  list(input: ListInput, options?: RequestOptions): Promise<Page>;
  search(input: SearchInput, options?: RequestOptions): Promise<SearchResult>;
  get(input: MemoryId, options?: RequestOptions): Promise<Memory>;
  update(input: MemoryId & { patch: Patch }, options?: RequestOptions): Promise<Memory>;
  delete(input: MemoryId, options?: RequestOptions): Promise<void>;
}

export type FailureKind = "http" | "network" | "timeout" | "cancelled" | "response" | "validation" | "redirect";
const messages: Record<FailureKind, string> = {
  http: "The Memory request was rejected.",
  network: "The Memory service could not be reached.",
  timeout: "The Memory request deadline expired.",
  cancelled: "The Memory request was cancelled.",
  response: "The Memory service returned an invalid response.",
  validation: "Check the Memory request settings and fields.",
  redirect: "The Memory request encountered a redirect.",
};

type FailureDetails = { status?: number; code?: string; requestId?: string; retryable?: boolean };
export class MemoryApiError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly requestId: string | undefined;
  readonly retryable: boolean;

  constructor(readonly kind: FailureKind, details: FailureDetails = {}) {
    super(messages[kind]);
    this.name = "MemoryApiError";
    this.status = details.status;
    this.code = details.code;
    this.requestId = details.requestId;
    this.retryable = details.retryable ?? false;
  }
}
