import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseDocument } from "yaml";

const run = promisify(execFile);
const workspace = fileURLToPath(new URL("../", import.meta.url));
const checker = join(workspace, "ops/check-pnpm-lock.mjs");
const projection = join(workspace, "ops/pnpm-lock.yaml");

test("the checked-in pnpm lock matches the npm lock", async () => {
  await run(process.execPath, [checker, workspace, projection]);
});

test("the pnpm lock check rejects a stale workspace specifier with the same link target", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "memory-pnpm-lock-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const projectedLock = join(scratch, "pnpm-lock.yaml");
  const document = parseDocument(readFileSync(projection, "utf8"));
  const specifier = ["importers", "packages/client", "dependencies", "@lucidllm/memory-contracts", "specifier"];
  assert.ok(document.hasIn(specifier));
  assert.notEqual(document.getIn(specifier), "0.0.0-lock-test.1");
  document.setIn(specifier, "0.0.0-lock-test.1");
  writeFileSync(projectedLock, document.toString());

  await assert.rejects(run(process.execPath, [checker, workspace, projectedLock]), {
    code: 1,
    stderr: /Workspace specifier mismatch for packages\/client\/dependencies\/@lucidllm\/memory-contracts/,
  });
});
