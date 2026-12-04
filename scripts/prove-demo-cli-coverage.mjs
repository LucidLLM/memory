/** Prove the demo startup diagnostic arms lost when Node pools child coverage. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { SourceMap } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";

const sourcePath = "demo/server/src/cli.ts";
const emittedPath = "demo/server/dist/cli.js";
const mapPath = emittedPath + ".map";
const testFile = "tests/demo.test.mjs";
const owner = 30;
const cases = [
  { name: "compiled demo CLI emits the allowlisted configuration diagnostic", expected: [true, true, false] },
  { name: "compiled demo CLI redacts an unexpected Error startup failure", expected: [true, false, true] },
  { name: "compiled demo CLI redacts a non-Error startup failure", expected: [false, false, true] },
];
const expectedHashes = {
  emitted: "73aa097d7edcb2e0cceea8f343cbbe4dec764cb889b76a83ed0c72b8946dfc7b",
  map: "e440bbd4e3fe117b506d720f387adf46fd34a1b0d66f114245d9862ba249014a",
};
const hash = (data) => createHash("sha256").update(data).digest("hex");
const run = promisify(execFile);

function requireProof(condition, message) {
  if (!condition) throw new Error(message);
}

function checkedCase(report, manifest, name, focused = false) {
  const { summary, results } = report;
  requireProof(report.version === 1 && report.manifest_sha256 === manifest &&
    summary.success === true && Number.isSafeInteger(summary.tests) && summary.tests >= 1 &&
    summary.tests === summary.pass && summary.tests === results.length &&
    summary.fail === 0 && summary.cancelled === 0 && summary.skipped === 0 && summary.todo === 0,
  "Demo CLI proof requires passing Node identity totals on the exact manifest.");
  if (focused) requireProof(summary.tests === 1, "Demo CLI proof requires a sole focused ordinary test.");
  const selected = results.filter((test) => test.name === name);
  requireProof(selected.length === 1 && selected[0].file === testFile &&
    selected[0].nesting === 0 && selected[0].passed === true && selected[0].directed === false,
  "Demo CLI proof is missing the exact ordinary test identity.");
}

function diagnosticArmNodes(file) {
  const candidates = [];
  function visit(node) {
    if (ts.isConditionalExpression(node) && ts.isVariableDeclaration(node.parent) &&
      node.parent.name.getText(file) === "message") candidates.push(node);
    ts.forEachChild(node, visit);
  }
  visit(file);
  requireProof(candidates.length === 1, "Demo CLI diagnostic decision must be unique.");
  const [decision] = candidates;
  const condition = decision.condition;
  const callback = ts.findAncestor(decision, ts.isArrowFunction);
  requireProof(ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
    callback && ts.isCallExpression(callback.parent) &&
    ts.isPropertyAccessExpression(callback.parent.expression) && callback.parent.expression.name.text === "catch",
  "Demo CLI diagnostic proof requires the original paired decision in the startup catch.");
  return {
    decision, callback,
    arms: [
      [condition.operatorToken, condition.right],
      [decision.questionToken, decision.whenTrue],
      [decision.colonToken, decision.whenFalse],
    ],
  };
}

function mappedIntervals(source, emitted, mapping) {
  const original = diagnosticArmNodes(source);
  const compiled = diagnosticArmNodes(emitted);
  requireProof(source.getLineAndCharacterOfPosition(original.decision.getStart(source)).line + 1 === owner,
    "Demo CLI diagnostic proof has a different source owner.");
  const map = new SourceMap(JSON.parse(mapping));
  const mapUrl = pathToFileURL(resolve(mapPath));
  function verifyOffset(from, to) {
    const { line, character } = emitted.getLineAndCharacterOfPosition(from);
    const entry = map.findEntry(line, character);
    const target = source.getLineAndCharacterOfPosition(to);
    const offset = character - entry.generatedColumn;
    requireProof(entry.originalSource && new URL(entry.originalSource, mapUrl).href === pathToFileURL(resolve(sourcePath)).href &&
      entry.generatedLine === line && offset >= 0 && offset <= 1 &&
      entry.originalLine === target.line && entry.originalColumn + offset === target.character,
    "Demo CLI diagnostic arm does not map to its exact source token.");
  }
  return {
    callback: [compiled.callback.getStart(emitted), compiled.callback.end],
    arms: compiled.arms.map(([operator, arm], index) => {
      const [sourceOperator, sourceArm] = original.arms[index];
      verifyOffset(operator.getStart(emitted), sourceOperator.getStart(source));
      verifyOffset(arm.getStart(emitted), sourceArm.getStart(source));
      const last = arm.getLastToken(emitted) ?? arm;
      const sourceLast = sourceArm.getLastToken(source) ?? sourceArm;
      verifyOffset(last.getStart(emitted), sourceLast.getStart(source));
      return [operator.getStart(emitted), arm.end];
    }),
  };
}

function covers(range, [start, end]) {
  return range.startOffset <= start && range.endOffset >= end;
}

export function armCounts(functions, intervals, expected) {
  const callbacks = functions.filter(({ isBlockCoverage, ranges: [root] }) => isBlockCoverage &&
    root?.startOffset === intervals.callback[0] && root.endOffset === intervals.callback[1]);
  requireProof(callbacks.length === 1, "Demo CLI proof is missing the exact covered callback.");
  const [{ ranges }] = callbacks;
  const [callbackStart, callbackEnd] = intervals.callback;
  requireProof(ranges.every(({ startOffset, endOffset, count }) =>
    Number.isSafeInteger(startOffset) && Number.isSafeInteger(endOffset) &&
    callbackStart <= startOffset && startOffset < endOffset && endOffset <= callbackEnd &&
    Number.isSafeInteger(count) && count >= 0) && ranges[0].count > 0,
  "Demo CLI proof requires native coverage in the startup catch.");
  requireProof(new Set(ranges.map(({ startOffset, endOffset }) => `${startOffset}:${endOffset}`)).size === ranges.length,
    "Demo CLI proof contains duplicate native ranges.");
  return intervals.arms.map(([start, end], index) => {
    if (!expected[index]) {
      requireProof(ranges.some((range) => range.startOffset === start && range.endOffset === end && range.count === 0) &&
        !ranges.some((range) => start <= range.startOffset && range.endOffset <= end && range.count > 0),
      "Demo CLI proof is missing the opposite scenario's explicit zero arm.");
      return 0;
    }
    const enclosing = ranges.filter((range) => covers(range, [start, end]));
    const narrowest = enclosing.sort((a, b) =>
      (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset))[0];
    requireProof(narrowest?.count > 0 && !ranges.some((range) =>
      range.count === 0 && range.startOffset < end && range.endOffset > start &&
      !covers(range, [narrowest.startOffset, narrowest.endOffset])),
    "Demo CLI proof is missing positive native execution of the expected arm.");
    return narrowest.count;
  });
}

async function collectCase(manifestPath, manifest, test, intervals) {
  const folder = await mkdtemp(join(tmpdir(), "lucid-demo-cli-coverage-"));
  try {
    const identities = join(folder, "test.json");
    const { stdout } = await run(process.execPath, [
      "--enable-source-maps", "--test", `--test-name-pattern=^${RegExp.escape(test.name)}$`,
      "--test-reporter=tap", "--test-reporter-destination=stdout",
      "--test-reporter=./scripts/node-test-identities.mjs", `--test-reporter-destination=${identities}`, testFile,
    ], {
      timeout: 25_000,
      env: { ...process.env, NODE_OPTIONS: "", NODE_V8_COVERAGE: "",
        LUCID_CHANGED_SOURCE_MANIFEST: manifestPath, LUCID_DEMO_CLI_COVERAGE: folder },
    });
    checkedCase(JSON.parse(await readFile(identities)), manifest, test.name, true);
    const markers = [...stdout.matchAll(/^\s*# Demo startup coverage child: ([1-9]\d*)$/gm)];
    requireProof(markers.length === 1, "Demo CLI proof lacks the single observed startup child PID.");
    const [[, pid]] = markers;
    const filenames = (await readdir(folder)).filter((file) => file !== "test.json");
    requireProof(filenames.length === 1 && new RegExp(`^coverage-${pid}-[0-9]+-0[.]json$`).test(filenames[0]),
      "Demo CLI proof must come from the single observed startup child.");
    const profile = await readFile(join(folder, filenames[0]));
    const url = pathToFileURL(resolve(emittedPath)).href;
    const scripts = JSON.parse(profile).result.filter((script) => script.url === url);
    requireProof(scripts.length === 1, "Demo CLI proof lacks its exact compiled module URL.");
    return { name: test.name, pid: Number(pid), rawSha256: hash(profile), counts: armCounts(scripts[0].functions, intervals, test.expected) };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function prove(manifestPath, reportPath) {
  const [manifestBytes, reportBytes, sourceBytes, emittedBytes, mapBytes] = await Promise.all(
    [manifestPath, reportPath, sourcePath, emittedPath, mapPath].map((path) => readFile(path)),
  );
  const manifest = JSON.parse(manifestBytes);
  const source = manifest.typescript[sourcePath];
  requireProof(source?.added === true && source.sha256 === hash(sourceBytes),
    "Demo CLI proof source must match the exact whole-file manifest.");
  requireProof(hash(emittedBytes) === expectedHashes.emitted && hash(mapBytes) === expectedHashes.map,
    "Demo CLI proof requires the reviewed compiled JavaScript and source map bytes.");
  const manifestSha256 = hash(manifestBytes);
  const combined = JSON.parse(reportBytes);
  for (const test of cases) checkedCase(combined, manifestSha256, test.name);
  const intervals = mappedIntervals(
    ts.createSourceFile(sourcePath, sourceBytes.toString("utf8"), ts.ScriptTarget.Latest, true),
    ts.createSourceFile(emittedPath, emittedBytes.toString("utf8"), ts.ScriptTarget.Latest, true),
    mapBytes.toString("utf8"),
  );
  const outcomes = [];
  for (const test of cases) outcomes.push(await collectCase(resolve(manifestPath), manifestSha256, test, intervals));
  requireProof((await readFile(sourcePath)).equals(sourceBytes) && (await readFile(emittedPath)).equals(emittedBytes) &&
    (await readFile(mapPath)).equals(mapBytes), "Demo CLI proof inputs changed during collection.");
  return { source: sourcePath, owner, manifestSha256, git: { candidate: manifest.candidate, tree: manifest.tree },
    sourceSha256: source.sha256, ...expectedHashes, intervals, outcomes };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const proof = await prove(process.argv[2], process.argv[3]);
    console.log(JSON.stringify(proof));
  } catch (error) {
    const message = error.message.startsWith("Demo CLI ") ? error.message : "Demo CLI proof execution or inputs failed.";
    console.error(message);
    process.exitCode = 1;
  }
}
