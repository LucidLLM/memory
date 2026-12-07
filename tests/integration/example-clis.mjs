import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function exerciseExamples(artifacts, upstream, key) {
  const plain = join(artifacts, "npm-plain-consumer");
  const wheel = join(artifacts, "python-consumer");
  const user = "fixture-cli-examples";
  async function call(language, args, { expected = 0, scopedUser = user } = {}) {
    const node = language === "TypeScript";
    const dir = node ? plain : wheel;
    const env = { PATH: process.env.PATH, LANG: "C.UTF-8", MEMORY_BASE_URL: upstream, MEMORY_API_KEY: key,
      MEMORY_USER_ID: scopedUser };
    let result;
    try {
      result = await run(node ? process.execPath : join(dir, "bin/python"),
        [...(node ? ["example-plain.mjs"] : ["-IB", "memory_example.py"]), ...args],
        { cwd: dir, env, timeout: 12_000, maxBuffer: 16_384 });
    } catch (fault) {
      if (expected === 1 && fault.code === 1) {
        const safe = JSON.parse(fault.stderr);
        assert.deepEqual(Object.keys(safe).sort(), ["error", "request_id"]);
        assert.match(safe.request_id, uuid);
        return safe;
      }
      throw new Error(`${language} example failed the ${args[0]} operation.`);
    }
    assert.equal(expected, 0);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  }
  const ok = { health: "ok", readiness: "ok" };
  assert.deepEqual(await call("TypeScript", ["status"]), ok);
  assert.deepEqual(await call("Python", ["status"]), ok);
  const nodeRecord = await call("TypeScript", ["add", "Synthetic agendas before meetings."]);
  assert.match(nodeRecord.id, uuid);
  assert.deepEqual(await call("Python", ["search", "agendas"]), { ids: [nodeRecord.id] });
  assert.equal((await call("Python", ["get", nodeRecord.id], { expected: 1, scopedUser: "fixture-other" })).error, "not_found");
  const pyRecord = await call("Python", ["add", "Synthetic calendar overview."]);
  assert.match(pyRecord.id, uuid);
  assert.deepEqual(new Set((await call("TypeScript", ["list"])).ids), new Set([nodeRecord.id, pyRecord.id]));
  assert.deepEqual(await call("TypeScript", ["get", pyRecord.id]), { id: pyRecord.id });
  assert.deepEqual(await call("Python", ["update", nodeRecord.id, "Synthetic outlines before meetings."]), { id: nodeRecord.id });
  assert.deepEqual(await call("TypeScript", ["search", "outlines"]), { ids: [nodeRecord.id] });
  assert.deepEqual(await call("TypeScript", ["delete", pyRecord.id]), { id: pyRecord.id, deleted: true });
  assert.deepEqual(await call("Python", ["delete", nodeRecord.id]), { id: nodeRecord.id, deleted: true });
  assert.deepEqual(await call("TypeScript", ["list"]), { ids: [] });
  assert.deepEqual(await call("Python", ["search", "outlines"]), { ids: [] });
  console.log("Phase 1C verified: shipped TypeScript and Python example processes performed scoped CRUD and cross-language recall using clean installed packages.");

  const docs = await readFile("examples/plain/README.md", "utf8");
  async function runSnippet(heading, scopedUser, timeout = 12_000) {
    const section = docs.split(`## ${heading}\n`, 2)[1]?.split("\n## ", 1)[0];
    const snippet = section?.split("node --input-type=module <<'JS'\n", 2)[1]?.split("\nJS\n", 1)[0];
    assert.ok(snippet, `Documented Node example is missing for ${heading}.`);
    const command = run(process.execPath, ["--input-type=module"], { cwd: plain, timeout, maxBuffer: 16_384,
      env: { PATH: process.env.PATH, LANG: "C.UTF-8", MEMORY_BASE_URL: upstream, MEMORY_API_KEY: key, MEMORY_USER_ID: scopedUser },
    });
    command.child.stdin.on("error", () => {});
    command.child.stdin.end(snippet);
    let executed;
    try {
      executed = await command;
    } catch (fault) {
      const outcome = fault.killed ? "exceeded the test deadline" : "exited unsuccessfully";
      throw new Error(`Documented Node example ${heading} ${outcome}.`);
    }
    assert.equal(executed.stderr, "");
    assert.deepEqual(await call("TypeScript", ["list"], { scopedUser }), { ids: [] });
    return JSON.parse(executed.stdout);
  }
  assert.deepEqual(await runSnippet("Inspect an opt-in revision history", "fixture-documentation-recovery"), { recovered: true });
  console.log("Revision recovery verified: the exact documented Node example restored reviewed values and checked conflicts and deletion.");
  assert.deepEqual(await runSnippet("Verify a correction after a lost response", "fixture-documentation-interrupted-correction"),
    { verified: true, lastConfirmationAfter: 4, evidenceEvictedAfter: 5 });
  console.log("Correction reconciliation verified: history identified the result through four later edits. The fifth evicted the correlation, and the app kept its previously confirmed result.");
  assert.deepEqual(await runSnippet("Discover and preview exact duplicates", "fixture-documentation-compact-discovery"),
    { candidates: 2, reviewed: true });
  assert.deepEqual(await runSnippet("Review duplicates that exceed the evidence limit",
    "fixture-documentation-consolidation-capacity"), { groupEvidenceCount: 11, liveAfterApproval: 2, replayed: true });
  console.log("Consolidation evidence limit verified: all pairs initially fit, the reviewed survivor changed, and the excluded duplicate kept its evidence.");
  assert.deepEqual(await runSnippet("Find exact duplicates across pages", "fixture-documentation-discovery"),
    { candidates: 1, reviewed: true });
  console.log("Consolidation discovery verified: the exact documented Node example found and previewed a duplicate across pages.");
  assert.deepEqual(await runSnippet("Preview exact duplicates", "fixture-documentation-consolidation"),
    { attributed: true, replayed: true, purged: true });
  console.log("Consolidation attribution verified: the exact documented Node example recovered an unread approval, inspected both inputs after correction, and removed its review file.");
  assert.deepEqual(await runSnippet("Preview scoped retention", "fixture-documentation-recurring-retention"),
    { replayed: 2, reviewedAgain: 3, deferred: 1 });
  console.log("Recurring retention verified: the exact documented Node example recovered an unread receipt, rejected overlapping and stale batches, and progressed past a deferred record.");
  const { previewBytes, pagedBytes, listBytes, ...retention } = await runSnippet(
    "Review retention past a full batch of deferred records", "fixture-documentation-deferred-retention");
  assert.deepEqual(retention, { deferred: 100, pages: 2, deleted: 1 });
  assert.ok(Number.isInteger(previewBytes) && previewBytes > 0);
  assert.ok(Number.isInteger(pagedBytes) && pagedBytes > previewBytes);
  assert.ok(Number.isInteger(listBytes) && listBytes > pagedBytes);
  console.log(`Deferred retention verified: one compact preview used ${previewBytes} JSON bytes, two compact pages used ${pagedBytes}, and the two list pages used ${listBytes}. Stale and ineligible batches left both records live.`);
  const holds = await runSnippet("Keep application-held records out of retention",
    "fixture-documentation-retention-holds", 25_000);
  assert.equal(holds.initiallyHeld, 100);
  assert.equal(holds.heldAfterReview, 1);
  assert.equal(holds.released, 1);
  const { classPreview, list: holdList, eligiblePreview } = holds.transfer;
  assert.equal(classPreview.requests, 2);
  assert.equal(holdList.requests, 2);
  assert.equal(eligiblePreview.requests, 1);
  assert.ok(eligiblePreview.bytes > 0 && eligiblePreview.bytes < classPreview.bytes);
  assert.ok(classPreview.bytes < holdList.bytes);
  console.log("Retention holds verified: " + JSON.stringify(holds));
  const audit = await runSnippet("Audit a revoked evidence ID", "fixture-documentation-evidence-lookup", 25_000);
  assert.equal(audit.affectedRecords, 2);
  assert.equal(audit.staleGuardRejected, true);
  const { lookup, list, history } = audit.transfer;
  assert.equal(lookup.requests, 2);
  assert.equal(list.requests + history.requests, 130);
  assert.ok(lookup.bytes < list.bytes + history.bytes);
  console.log(`Revoked evidence lookup verified: ${lookup.requests} reads used ${lookup.bytes} JSON bytes, and the list and history fallback used ${list.bytes + history.bytes} bytes across ${list.requests + history.requests} reads.`);
  assert.deepEqual(await runSnippet("Recheck revoked evidence after consolidation",
    "fixture-documentation-evidence-consolidation"), { continued: 0, restarted: 1, verified: 0 });
  assert.deepEqual(await call("TypeScript", ["list"], {
    scopedUser: "fixture-documentation-evidence-consolidation-other",
  }), { ids: [] });
  console.log("Consolidation evidence audit verified: the old cursor missed the moved reference, a fresh sweep found it, and guarded cleanup cleared both placements.");
  assert.deepEqual(await runSnippet("Refresh a derived profile", "fixture-documentation-profile"), { verified: true });
  console.log("Profile refresh verified: the exact documented Node example detected changed and deleted evidence, verified fallback and replaced an empty session projection.");
  const withdrawal = await runSnippet("Withdraw one field from personalization",
    "fixture-documentation-profile-withdrawal", 25_000);
  assert.deepEqual(withdrawal, {
    reviewPages: 4, contributorsEdited: 3, staleGuardRejected: true, hiddenDuringReview: true,
  });
  console.log("Profile withdrawal verified: " + JSON.stringify(withdrawal));
}
