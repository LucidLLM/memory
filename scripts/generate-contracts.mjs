import { readFileSync, writeFileSync } from "node:fs";
import { operations, schemas } from "@lucidllm/memory-contracts";
import { z } from "zod";

const schemaFormat = "https://json-schema.org/draft/2020-12/schema";
const components = {};
for (const [name, validator] of Object.entries(schemas)) {
  const { $schema, ...definition } = z.toJSONSchema(validator, {
    target: "draft-2020-12", io: "input", unrepresentable: "any",
  });
  if ($schema !== schemaFormat || Object.keys(definition).length === 0) {
    throw new Error(`Missing generated schema for ${name}.`);
  }
  components[name] = definition;
}

const reference = (name) => ({ $ref: `#/components/schemas/${name}` });
const json = (name) => ({ "application/json": { schema: reference(name) } });
const statuses = {
  200: "OK", 201: "Issued receipt", 204: "Content removed",
  400: "Invalid request or pagination cursor", 401: "Bearer authentication required",
  403: "The credential lacks permission for this operation",
  404: "Resource missing", 409: "Idempotency conflict", 413: "Body too large",
  415: "Media type unsupported", 500: "Internal error", 503: "Service unavailable",
};

function parameters(name, location) {
  if (!name) return [];
  const schema = components[name];
  return Object.entries(schema.properties).map(([field, definition]) => ({
    name: field, in: location, required: schema.required?.includes(field) ?? false, schema: definition,
  }));
}

const conflictDescriptions = {
  applyAssistantWrite: "Review expired, key allocated, stale revision, source review required, unchanged text, history hold or idempotency conflict",
  applyEvidenceWithdrawal: "Withdrawal review conflict, scope too large or active history hold",
  applyRetention: "Retention review conflict or active history hold",
  decideConsolidation: "Consolidation review conflict or active history hold",
  deleteMemory: "Active history hold",
  eraseMemory: "Memory revision conflict, idempotency key conflict or active history hold",
  pruneHistory: "Active history hold",
  patchMemory: "Memory revision conflict",
  indexMemory: "Memory revision conflict",
  searchMemories: "Semantic candidate scope exceeds the limit",
};

const paths = {};
for (const operation of operations) {
  const params = [...parameters(operation.params, "path"), ...parameters(operation.query, "query")];
  if (operation.idempotency) {
    params.push({ name: "Idempotency-Key", in: "header", required: true, schema: reference("IdempotencyKey") });
  }
  const responses = {};
  for (const status of [operation.success, ...operation.errors]) {
    const body = status === operation.success ? operation.response : "Error";
    responses[status] = {
      description: status === 409 ? (conflictDescriptions[operation.id] ?? statuses[status]) : statuses[status],
      headers: { "X-Request-Id": { required: true, schema: reference("RequestId") } },
      ...(body ? { content: json(body) } : {}),
    };
  }
  (paths[operation.path] ??= {})[operation.method] = {
    operationId: operation.id, security: operation.protected ? [{ bearer: [] }] : [],
    ...(operation.protected ? {
      description: operation.permission === "auditor"
        ? "Requires the auditor credential role for the requested user scope."
        : operation.permission === "assistant_writer"
          ? "Requires the assistant_writer credential role for the requested user and namespace."
          : `Minimum Memory credential role: ${operation.permission}.`,
    } : {}),
    ...(params.length ? { parameters: params } : {}),
    ...(operation.body ? { requestBody: { required: true, content: json(operation.body) } } : {}),
    responses,
  };
}

const documents = {
  "docs/schemas/openapi.json": {
    openapi: "3.1.0", info: { title: "LucidLLM Memory", version: "1.0.0" },
    jsonSchemaDialect: schemaFormat, paths,
    components: { schemas: components, securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
  },
  "docs/schemas/memory.schema.json": {
    $schema: schemaFormat, $id: "urn:lucidnodes:memory:v1:schema", title: "LucidLLM Memory v1 schema definitions", $defs: components,
  },
};

for (const [path, document] of Object.entries(documents)) {
  const text = JSON.stringify(document, null, 2) + "\n";
  if (process.argv.includes("--check")) {
    if (readFileSync(path, "utf8") !== text) {
      console.error(`Generated contract differs: ${path}. Run npm run build and npm run generate:contracts.`);
      process.exitCode = 1;
    } else {
      console.log(`Generated contract matches ${path}.`);
    }
  } else {
    writeFileSync(path, text);
    console.log(`Generated ${path}.`);
  }
}
