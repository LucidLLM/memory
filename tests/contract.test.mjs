import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { limits, operations, schemas } from "@lucidnodes/memory-contracts";
import { addFingerprint, canonicalJson } from "@lucidnodes/memory-core";
import { readSettings } from "../services/memory/dist/config.js";
import { main } from "../services/memory/dist/cli.js";
import { listCursors } from "../packages/server/dist/cursor.js";

const load = async (path) => JSON.parse(await readFile(path, "utf8"));
const fixtures = await load("tests/fixtures/contracts/phase-1a.json");
const reference = await load("docs/schemas/memory.schema.json");
const api = await load("docs/schemas/openapi.json");

test("generated OpenAPI validates and describes every runtime operation", async () => {
  await SwaggerParser.validate(structuredClone(api));
  assert.equal(Object.values(api.paths).reduce((total, path) => total + Object.keys(path).length, 0), 9);
  for (const op of operations) {
    const route = api.paths[op.path][op.method];
    assert.equal(route.operationId, op.id);
    assert.deepEqual(route.security, op.protected ? [{ bearer: [] }] : []);
    assert.ok(route.responses[op.success].headers["X-Request-Id"]);
    assert.equal(Boolean(route.responses[op.success].content), Boolean(op.response));
    assert.deepEqual(Object.keys(route.responses).map(Number).sort(), [op.success, ...op.errors].sort());
  }
  for (const schema of ["Add", "Search", "ListQuery", "UserQuery"]) {
    assert.equal(reference.$defs[schema].properties.user_id["x-maxUtf8Bytes"], limits.user);
  }
});

test("shared vectors agree with runtime and generated JSON schemas", () => {
  const ajv = new Ajv2020({ strictSchema: false });
  addFormats(ajv);
  const utf8 = new TextEncoder();
  ajv.addKeyword({
    keyword: "x-maxUtf8Bytes", type: "string", schemaType: "number",
    validate: (maximum, value) => utf8.encode(value).length <= maximum,
  });
  for (const vector of fixtures.schemas) {
    assert.equal(schemas[vector.schema].safeParse(vector.input).success, vector.valid, JSON.stringify(vector));
    if (!vector.runtimeOnly) {
      const validate = ajv.compile({ $defs: reference.$defs, $ref: `#/$defs/${vector.schema}` });
      assert.equal(validate(vector.input), vector.valid, JSON.stringify(vector));
    }
  }
});

test("validation counts bytes, bounds depth and preserves metadata keys as data", () => {
  assert.equal(schemas.Add.safeParse({ user_id: "é".repeat(limits.user / 2), text: "valid" }).success, true);
  assert.equal(schemas.Add.safeParse({ user_id: "é".repeat(limits.user / 2 + 1), text: "valid" }).success, false);
  assert.equal(schemas.Add.safeParse({ user_id: "Fixture\u0085A", text: "valid" }).success, false);
  assert.equal(schemas.Add.safeParse({ user_id: "Fixture", text: "é".repeat(limits.text / 2 + 1) }).success, false);
  const special = JSON.parse('{"user_id":"Fixture","text":"valid","metadata":{"__proto__":{"value":1},"constructor":true}}');
  const result = schemas.Add.parse(special);
  assert.equal(Object.hasOwn(result.metadata, "__proto__"), true);
  assert.equal(result.metadata.__proto__.value, 1);
  assert.equal(schemas.Add.safeParse({ ...special, metadata: { value: "a".repeat(limits.metadata) } }).success, false);
  let deep = true;
  for (let level = 0; level < limits.metadataDepth; level += 1) deep = [deep];
  assert.equal(schemas.Add.safeParse({ ...special, metadata: { value: deep } }).success, false);
});

test("canonical fingerprint applies defaults, sorts objects and keeps array order", () => {
  const base = { user_id: "Fixture", text: "fact" };
  assert.equal(addFingerprint(base), addFingerprint({ ...base, metadata: {} }));
  assert.equal(addFingerprint(base), "fbb12e0e633420f2503f783631eab7b1bdbbc50f94c769a48d89582849319107");
  assert.equal(canonicalJson({ b: [2, 1], a: { z: null, a: true } }), '{"a":{"a":true,"z":null},"b":[2,1]}');
  assert.notEqual(addFingerprint({ ...base, metadata: { tags: [1, 2] } }),
    addFingerprint({ ...base, metadata: { tags: [2, 1] } }));
  assert.throws(() => canonicalJson({ invalid: undefined }), /Expected a JSON value/);
});

test("cursor authenticates the exact position and scope", () => {
  const scope = { workspace: "synthetic-ws", user: "synthetic-user" };
  const position = { id: "f5d16d2b-b99e-4871-ba0f-74885843ddcf", created_at: "2026-01-02T03:04:05.678Z" };
  const cursors = listCursors("cursor-test-secret");
  const token = cursors.encode(scope, position);
  assert.deepEqual(cursors.decode(scope, token), position);
  assert.equal(cursors.decode(scope, "bad"), undefined);
  assert.equal(cursors.decode(scope, "a".repeat(53) + "." + "a".repeat(43)), undefined);
  assert.equal(cursors.decode({ ...scope, user: "other" }, token), undefined);
  assert.equal(listCursors("rotated").decode(scope, token), undefined);
  assert.ok(!Buffer.from(token.split(".")[0], "base64url").toString().includes(scope.user));
});

test("standalone configuration is explicit, bounded and import-safe", async () => {
  await assert.rejects(main(undefined), /Supply start, migrate or status/);
  const baseline = {
    MEMORY_DATABASE_URL: "postgresql://127.0.0.1/disposable",
    MEMORY_WORKSPACE_ID: "fixture",
    MEMORY_API_KEY: "A".repeat(32),
    MEMORY_CURSOR_SECRET: "B".repeat(32),
  };
  const settings = readSettings(baseline);
  assert.equal(settings.host, "127.0.0.1");
  assert.equal(settings.port, 8787);
  for (const [field, invalid] of [
    ["MEMORY_DATABASE_URL", "https://bad"],
    ["MEMORY_WORKSPACE_ID", "has space"],
    ["MEMORY_API_KEY", "short"],
    ["MEMORY_CURSOR_SECRET", baseline.MEMORY_API_KEY],
    ["MEMORY_PORT", "65536"],
    ["MEMORY_HOST", "hostname with space"],
  ]) {
    assert.throws(() => readSettings({ ...baseline, [field]: invalid }), new RegExp(field));
  }
});
