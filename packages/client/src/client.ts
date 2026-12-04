import { schemas, type Memory as WireMemory } from "@lucidnodes/memory-contracts";
import { requester } from "./transport.js";
import { MemoryApiError, type Memory, type MemoryHistoryClient } from "./types.js";

function fields(input: object, allowed: readonly string[]): void {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !allowed.includes(key))) throw new MemoryApiError("validation");
}

function validate<T>(schema: { safeParse: (data: unknown) => { success: true; data: T } | { success: false } }, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new MemoryApiError("validation");
  return result.data;
}

function memory(item: WireMemory): Memory {
  return {
    id: item.id, userId: item.user_id, text: item.text, metadata: item.metadata,
    createdAt: item.created_at, updatedAt: item.updated_at,
    ...(item.source_ref === undefined ? {} : { sourceRef: item.source_ref }),
    ...(item.revision === undefined ? {} : { revision: item.revision }),
  };
}

function status(body: unknown) {
  return { status: schemas.Status.parse(body).status };
}

function createIdempotencyKey(): string {
  try {
    return globalThis.crypto.randomUUID();
  } catch {
    throw new MemoryApiError("validation");
  }
}

export function memoryMethods(send: ReturnType<typeof requester>): MemoryHistoryClient {
  return {
    health: (options) => send("health", { decode: status }, options),
    ready: (options) => send("ready", { decode: status }, options),
    async add(input, options) {
      fields(input, ["userId", "text", "metadata", "sourceRef"]);
      const body = validate(schemas.Add, {
        user_id: input.userId, text: input.text, metadata: input.metadata, source_ref: input.sourceRef,
      });
      const supplied = options?.idempotencyKey;
      const key = supplied === undefined ? createIdempotencyKey() : validate(schemas.IdempotencyKey, supplied);
      return send("addMemory", { key, body, decode(value) {
        const receipt = schemas.Receipt.parse(value);
        return { id: receipt.id, createdAt: receipt.created_at };
      } }, options);
    },
    async list(input, options) {
      fields(input, ["userId", "limit", "cursor"]);
      const query = validate(schemas.ListQuery, { user_id: input.userId, limit: input.limit, cursor: input.cursor });
      return send("listMemories", { query, decode(value) {
        const result = schemas.ListResult.parse(value);
        return { items: result.items.map(memory), nextCursor: result.next_cursor };
      } }, options);
    },
    async search(input, options) {
      fields(input, ["userId", "query", "limit", "sourceRef", "createdFrom", "metadataEquals", "explain"]);
      const { explain, ...search } = validate(schemas.Search, {
        user_id: input.userId, query: input.query, limit: input.limit, source_ref: input.sourceRef,
        created_from: input.createdFrom, metadata_equals: input.metadataEquals, explain: input.explain,
      });
      const body = explain === true ? { ...search, explain } : search;
      return send("searchMemories", { body, decode(value) {
        const { items, explanation } = schemas.SearchResult.parse(value);
        const records = items.map(memory);
        if (explain !== true) {
          if (explanation) throw new MemoryApiError("response");
          return { items: records };
        }
        if (explanation?.source_filter_applied !== (search.source_ref !== undefined)) throw new MemoryApiError("response");
        return { items: records, explanation: {
          mode: explanation.mode, matchedOn: explanation.matched_on, sourceFilterApplied: explanation.source_filter_applied,
        } };
      } }, options);
    },
    async get(input, options) {
      fields(input, ["userId", "id"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      return send("getMemory", { id, query, decode: (value) => memory(schemas.Memory.parse(value)) }, options);
    },
    async previous(input, options) {
      fields(input, ["userId", "id"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      return send("getPreviousMemory", { id, query, decode(value) {
        const { current_revision, previous } = schemas.PreviousResult.parse(value);
        return { currentRevision: current_revision, previous: previous === null ? null : {
          revision: previous.revision, text: previous.text, metadata: previous.metadata, updatedAt: previous.updated_at,
        } };
      } }, options);
    },
    async update(input, options) {
      fields(input, ["userId", "id", "patch"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      fields(input.patch, ["text", "metadata", "ifRevision", "retainPrevious"]);
      const { text, metadata, ifRevision, retainPrevious } = input.patch;
      const body = validate(schemas.Patch, {
        ...(text === undefined ? {} : { text }),
        ...(metadata === undefined ? {} : { metadata }),
        ...(ifRevision === undefined ? {} : { if_revision: ifRevision }),
        ...(retainPrevious === undefined ? {} : { retain_previous: retainPrevious }),
      });
      return send("patchMemory", { id, query, body, decode: (value) => memory(schemas.Memory.parse(value)) }, options);
    },
    async delete(input, options) {
      fields(input, ["userId", "id"]);
      const { id } = validate(schemas.IdPath, { id: input.id });
      const query = validate(schemas.UserQuery, { user_id: input.userId });
      return send("deleteMemory", { id, query, decode: () => undefined }, options);
    },
  };
}
