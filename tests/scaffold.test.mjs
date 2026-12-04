import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { entries } from "./scaffold-entries.mjs";

for (const [specifier, exportNames, runtime = {}] of entries) {
  test(`${specifier} exposes its public surface`, async () => {
    const entry = await import(specifier);
    assert.deepEqual(Object.keys(entry).sort(), [...exportNames, ...Object.keys(runtime)].sort());
    for (const name of exportNames) assert.equal(entry[name], "scaffold");
    for (const [name, kind] of Object.entries(runtime)) assert.equal(typeof entry[name], kind);
  });
}

test("TypeScript public declarations resolve from the workspace", () => {
  execFileSync(process.execPath, [
    "node_modules/typescript/bin/tsc", "--strict", "--module", "NodeNext",
    "--moduleResolution", "NodeNext", "--noEmit", "tests/scaffold-consumer.mts",
  ], { stdio: "inherit" });
});
