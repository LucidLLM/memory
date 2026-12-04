import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

export default async function* testIdentities(events) {
  const manifest = readFileSync(process.env.LUCID_CHANGED_SOURCE_MANIFEST);
  const manifestSha256 = createHash("sha256").update(manifest).digest("hex");
  const results = [];
  let summary;
  for await (const { type, data } of events) {
    if (type === "test:summary" && data.file === undefined && data.entryFile === undefined) {
      if (summary !== undefined) throw new Error("Repeated native Node test totals.");
      const { tests, passed, failed, cancelled, skipped, todo } = data.counts;
      summary = { success: data.success, tests, pass: passed, fail: failed, cancelled, skipped, todo };
    }
    if (!["test:pass", "test:fail"].includes(type) || data.details?.type !== "test") continue;
    const path = relative(process.cwd(), data.file);
    if (isAbsolute(path) || path.split(sep).includes("..")) throw new Error("Test path is outside the source checkout.");
    const file = path.split(sep).join("/");
    const { name, nesting } = data;
    const wrapper = name === data.file || name === file || name === "./" + file;
    const directed = data.skip !== undefined || data.todo !== undefined || data.expectFailure !== undefined;
    const passed = type === "test:pass" && data.details.error === undefined;
    results.push({ file, name: wrapper ? null : name, nesting, passed, directed });
  }
  if (summary === undefined) throw new Error("Missing native Node test totals.");
  yield JSON.stringify({ version: 1, manifest_sha256: manifestSha256, summary, results }) + "\n";
}
