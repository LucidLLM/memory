import { createHash } from "node:crypto";
import type { Add, Json } from "@lucidllm/memory-contracts";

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
  const original = { user_id: input.user_id, text: input.text, metadata: input.metadata ?? {} };
  const source = input.source_ref;
  const evidence = input.evidence_refs;
  const payload = source === undefined ? original : { ...original, source_ref: source };
  const canonical = canonicalJson(evidence === undefined ? payload : { ...payload, evidence_refs: evidence });
  const domain = evidence !== undefined ? "lucid-memory:add:v3\0"
    : source === undefined ? "lucid-memory:add:v1\0" : "lucid-memory:add:v2\0";
  return createHash("sha256").update(domain).update(canonical, "utf8").digest("hex");
}
