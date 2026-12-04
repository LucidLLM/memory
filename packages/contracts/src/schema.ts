import { z } from "zod";

export const limits = {
  body: 65_536,
  user: 256,
  text: 32_768,
  query: 1_024,
  metadata: 16_384,
  metadataDepth: 16,
  defaultPage: 20,
  maxPage: 100,
} as const;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

const encoder = new TextEncoder();
const storageString = (value: string) => !value.includes("\0") && value.isWellFormed();

function boundedString(max: number) {
  return z.string().min(1).max(max).refine(
    (value) => storageString(value) && value.trim().length > 0 && encoder.encode(value).length <= max,
  ).meta({ "x-maxUtf8Bytes": max });
}

function validJson(value: unknown, depth: number): value is Json {
  if (depth > limits.metadataDepth) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return storageString(value);
  if (typeof value === "number") {
    return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  }
  if (Array.isArray(value)) return value.every((entry) => validJson(entry, depth + 1));
  if (typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.entries(value).every(([key, entry]) => storageString(key) && validJson(entry, depth + 1));
}

const userId = boundedString(limits.user).refine((value) => value === value.trim() && !/[\p{Cc}]/u.test(value)).meta({ "x-maxUtf8Bytes": limits.user });
const text = boundedString(limits.text);
const sourceReference = z.string().min(1).max(128).regex(/^[A-Za-z0-9._~-]+(?![\s\S])/);
const uuid = z.uuid();
const timestamp = z.iso.datetime({ precision: 3 });
const searchCreationCutoff = timestamp.length(24).refine((value) => !value.startsWith("0000")).meta({
  not: { pattern: "^0000" },
  description: "Inclusive creation-time lower bound in UTC, with exactly three fractional digits and a year from 0001 to 9999.",
});
const metadataString = z.string().regex(/^[^\u0000\uD800-\uDFFF]*(?![\s\S])/u);
const metadataEquals = z.strictObject({
  key: metadataString.min(1).max(128).refine((value) => encoder.encode(value).length <= 128)
    .meta({ "x-maxUtf8Bytes": 128, description: "Literal top-level metadata key." }),
  value: metadataString.max(256).refine((value) => encoder.encode(value).length <= 256)
    .meta({ "x-maxUtf8Bytes": 256, description: "Exact metadata string, including an empty string." }),
});
const cursor = z.string().min(1).max(1_024).refine(storageString);
const page = z.number().int().min(1).max(limits.maxPage).meta({ default: limits.defaultPage });
const metadata = z.custom<JsonObject>(
  (value) => value !== null && typeof value === "object" && !Array.isArray(value) && validJson(value, 0) &&
    encoder.encode(JSON.stringify(value)).length <= limits.metadata,
).meta({ type: "object", additionalProperties: true, "x-maxCanonicalUtf8Bytes": limits.metadata, "x-maxDepth": limits.metadataDepth });

export const errorCodes = [
  "validation_error", "invalid_cursor", "unauthenticated", "not_found", "idempotency_conflict", "revision_conflict",
  "payload_too_large", "unsupported_media_type", "internal_error", "unavailable",
] as const;
export type ErrorCode = typeof errorCodes[number];

const receiptFields = { id: uuid, created_at: timestamp };
const memory = z.looseObject({
  ...receiptFields, user_id: userId, text, metadata, source_ref: sourceReference.optional(), revision: uuid.optional(), updated_at: timestamp,
});

const previousVersion = z.looseObject({ revision: uuid, text, metadata, updated_at: timestamp });
const searchExplanation = z.strictObject({
  mode: z.literal("lexical"), matched_on: z.literal("live_text"), source_filter_applied: z.boolean(),
});

export const schemas = {
  Add: z.strictObject({ user_id: userId, text, metadata: metadata.optional(), source_ref: sourceReference.optional() }),
  Search: z.strictObject({
    user_id: userId, query: boundedString(limits.query), limit: page.optional(), source_ref: sourceReference.optional(),
    created_from: searchCreationCutoff.optional(), metadata_equals: metadataEquals.optional(), explain: z.boolean().optional(),
  }),
  Patch: z.strictObject({
    text: text.optional(), metadata: metadata.optional(), if_revision: uuid.optional(), retain_previous: z.boolean().optional(),
  }).refine((value) => (value.text !== undefined || value.metadata !== undefined) &&
    (value.retain_previous !== true || value.if_revision !== undefined)).meta({
    minProperties: 1, anyOf: [{ required: ["text"] }, { required: ["metadata"] }],
    if: { properties: { retain_previous: { const: true } }, required: ["retain_previous"] },
    then: { required: ["if_revision"] },
  }),
  ListQuery: z.strictObject({ user_id: userId, limit: page.optional(), cursor: cursor.optional() }),
  UserQuery: z.strictObject({ user_id: userId }),
  IdPath: z.strictObject({ id: uuid }),
  IdempotencyKey: z.string().min(1).max(128).regex(/^[A-Za-z0-9._~-]+$/),
  RequestId: uuid,
  Status: z.looseObject({ status: z.literal("ok") }),
  Receipt: z.looseObject(receiptFields),
  Memory: memory,
  PreviousResult: z.looseObject({ current_revision: uuid, previous: previousVersion.nullable() }),
  ListResult: z.looseObject({ items: z.array(memory).max(limits.maxPage), next_cursor: cursor.nullable() }),
  SearchExplanation: searchExplanation,
  SearchResult: z.looseObject({ items: z.array(memory).max(limits.maxPage), explanation: searchExplanation.optional() }),
  Error: z.looseObject({
    error: z.looseObject({
      code: z.string().min(1).max(80).meta({ "x-knownCodes": errorCodes }),
      message: z.string().min(1).max(256),
      request_id: uuid,
    }),
  }),
} as const;

export type MetadataEquals = z.infer<typeof metadataEquals>;
export type Add = z.infer<typeof schemas.Add>;
export type Patch = z.infer<typeof schemas.Patch>;
export type SearchExplanation = z.infer<typeof searchExplanation>;
export type Receipt = Pick<z.infer<typeof schemas.Receipt>, "id" | "created_at">;
export type Memory = Pick<z.infer<typeof schemas.Memory>, "id" | "created_at" | "updated_at" | "user_id" | "text" | "metadata" | "source_ref" | "revision">;
export type PreviousVersion = Pick<z.infer<typeof previousVersion>, "revision" | "text" | "metadata" | "updated_at">;
export type PreviousResult = { current_revision: string; previous: PreviousVersion | null };
