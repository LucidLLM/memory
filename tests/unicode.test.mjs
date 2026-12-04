import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { createMemoryClient, MemoryApiError } from "@lucidnodes/memory";
import { schemas } from "@lucidnodes/memory-contracts";
import { unicodeCases } from "./fixtures/contracts/unicode-cases.mjs";

const user = "unicode-fixture";
const requestId = "af07bdcc-cb21-4aa7-8eb8-22066afb103c";
const receipt = { id: requestId, created_at: "2026-01-02T03:04:05.678Z" };
const emptyPage = { items: [], next_cursor: null };

function reply(payload, status = 200) {
  return Response.json(payload, { status, headers: { "x-request-id": requestId } });
}

function client(fetch) {
  return createMemoryClient({ baseUrl: "https://example.test", apiKey: "synthetic-unicode-key", fetch });
}

function requestCase(field, value) {
  if (field === "user_id") {
    return { call: "list", schema: "ListQuery", args: { userId: value }, wire: { user_id: value }, reply: emptyPage };
  }
  if (field === "cursor") {
    return { call: "list", schema: "ListQuery", args: { userId: user, cursor: value },
      wire: { user_id: user, cursor: value }, reply: emptyPage };
  }
  if (field === "query" || field.startsWith("filter_")) {
    const query = field === "query" ? value : "fixture";
    const filter = field === "query" ? {} : {
      metadata_equals: { key: field === "filter_key" ? value : "literal.key", value: field === "filter_value" ? value : "" },
    };
    return { call: "search", schema: "Search",
      args: { userId: user, query, ...(filter.metadata_equals ? { metadataEquals: filter.metadata_equals } : {}) },
      wire: { user_id: user, query, ...filter }, reply: { items: [] } };
  }
  const text = field === "text" ? value : "fixture";
  const metadata = field === "text" ? {} : { metadata: field === "metadata_key" ? { [value]: "value" } : { key: value } };
  return { call: "add", schema: "Add", args: { userId: user, text, ...metadata },
    wire: { user_id: user, text, ...metadata }, reply: receipt };
}

async function outcome(operation) {
  try {
    return { value: await operation() };
  } catch (error) {
    return { error };
  }
}

test("Unicode request cases agree with the runtime contract and preserve transport values", async () => {
  const failures = [];
  for (const { id, field, value, valid } of unicodeCases.filter(({ field }) => !field.startsWith("error_"))) {
    const vector = requestCase(field, value);
    const parsed = schemas[vector.schema].safeParse(vector.wire);
    if (parsed.success !== valid || (parsed.success && !isDeepStrictEqual(parsed.data, vector.wire))) {
      failures.push(id + ": runtime contract result");
    }
    const dispatches = [];
    const sdk = client(async (url, options) => {
      dispatches.push(vector.call === "list" ? Object.fromEntries(new URL(url).searchParams) : JSON.parse(options.body));
      return reply(vector.reply, vector.call === "add" ? 201 : 200);
    });
    const result = await outcome(() => sdk[vector.call](vector.args, { idempotencyKey: "unicode-case" }));
    const correct = valid
      ? !result.error && dispatches.length === 1 && isDeepStrictEqual(dispatches[0], vector.wire)
      : result.error instanceof MemoryApiError && result.error.kind === "validation" && dispatches.length === 0;
    if (!correct) failures.push(id + (dispatches.length ? ": unexpected dispatch or value" : ": validation outcome"));
  }
  assert.deepEqual(failures, []);
});

test("Unicode cursor responses validate and preserve exact opaque values", async () => {
  const failures = [];
  for (const { id, value, valid } of unicodeCases.filter(({ field }) => field === "cursor")) {
    const sdk = client(async () => reply({ ...emptyPage, next_cursor: value }));
    const result = await outcome(() => sdk.list({ userId: user }));
    const correct = valid
      ? result.value?.nextCursor === value
      : result.error instanceof MemoryApiError && result.error.kind === "response" && result.error.requestId === requestId;
    if (!correct) failures.push(id);
  }
  assert.deepEqual(failures, []);
});

test("Unicode error responses enforce code and message boundaries without echoing messages", async () => {
  for (const { id, field, value, valid } of unicodeCases.filter(({ field }) => field.startsWith("error_"))) {
    const code = field === "error_code" ? value : "fixture_unknown";
    const message = field === "error_message" ? value : "Fixture detail";
    const sdk = client(async () => reply({ error: { code, message, request_id: requestId } }, 400));
    const { error } = await outcome(() => sdk.list({ userId: user }));
    assert.ok(error instanceof MemoryApiError && error.kind === (valid ? "http" : "response") &&
      error.requestId === requestId && error.code === (valid ? code : undefined) &&
      (message === "" || !error.message.includes(message)), id);
  }
});
