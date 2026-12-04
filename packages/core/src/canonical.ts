import { createHash } from "node:crypto";
import type { Add, Json } from "@lucidnodes/memory-contracts";

export function canonicalJson(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => {
    const entry = value[key];
    if (entry === undefined) throw new Error("Expected a JSON value.");
    return `${JSON.stringify(key)}:${canonicalJson(entry)}`;
  }).join(",")}}`;
}

export function addFingerprint(input: Add): string {
  const canonical = canonicalJson({ user_id: input.user_id, text: input.text, metadata: input.metadata ?? {} });
  return createHash("sha256").update("lucid-memory:add:v1\0").update(canonical, "utf8").digest("hex");
}
