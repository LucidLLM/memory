import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { changedTypeScriptSyntax } from "../scripts/changed-typescript-syntax.mjs";
import { armCounts } from "../scripts/prove-demo-cli-coverage.mjs";

test("changed TypeScript inside an arm retains the unchanged decision owner", () => {
  const source = [
    "export function choose(value: number) {",
    "  if (value > 0",
    "      && value < 3) {",
    "    const result = value + 1;",
    "    return result;",
    "  }",
    "  return 0;",
    "}",
  ].join("\n");
  assert.deepEqual(changedTypeScriptSyntax("fixture.ts", source, [3, 5]), {
    lines: [3, 5], owners: [2], ownerSpans: { 2: 6 },
  });
  assert.deepEqual(changedTypeScriptSyntax("fixture.ts", source, [7]), {
    lines: [7], owners: [], ownerSpans: {},
  });
});

test("changed TypeScript ignores erased declarations and comments", () => {
  const source = [
    "import type { Fixture } from './fixture.js';",
    "interface Choice {",
    "  key: Fixture;",
    "}",
    "export type Options = Choice;",
    "// no emitted bytes",
    "export function pick(value: number) {",
    "  const result = value ?? 3;",
    "  return result;",
    "}",
  ].join("\n");
  assert.deepEqual(changedTypeScriptSyntax("fixture.ts", source, [1, 2, 3, 4, 5, 6, 8, 10]), {
    lines: [8], owners: [8], ownerSpans: { 8: 8 },
  });
  const overloads = [
    "export function find(input: string): string;",
    "export function find(input: number): number;",
    "export function find(input: string | number) {",
    "  return input;",
    "}",
  ].join("\n");
  assert.deepEqual(changedTypeScriptSyntax("fixture.ts", overloads, [1, 2, 3, 4]), {
    lines: [3, 4], owners: [], ownerSpans: {},
  });
});

test("runtime heritage and optional-chain tails keep source and decision evidence", () => {
  const heritage = "class Example extends\n  (flag ? Primary : Secondary) {}\n";
  assert.deepEqual(changedTypeScriptSyntax("fixture.ts", heritage, [2]), {
    lines: [2], owners: [2], ownerSpans: { 2: 2 },
  });
  const chain = "function pick(input) {\n  return input\n    ?.profile\n    .name;\n}\n";
  assert.deepEqual(changedTypeScriptSyntax("fixture.ts", chain, [4]), {
    lines: [4], owners: [2], ownerSpans: { 2: 4 },
  });
});

test("destructuring defaults and structural edits keep their decisions", () => {
  const source = "let key;\n({key = 1} = input);\n[key = 2] = input;\nif (key) {\n  use(key);\n}\n";
  assert.deepEqual(changedTypeScriptSyntax("fixture.ts", source, [2, 3, 6]), {
    lines: [2, 3], owners: [2, 3, 4], ownerSpans: { 2: 2, 3: 3, 4: 6 },
  });
});

test("switch arms, loops, exception recovery, and parameter defaults retain owners", () => {
  const source = [
    "function scan(input: number[] = []) {",
    "  for (const value of input) {",
    "    switch (value) {",
    "      case 1: continue;",
    "    }",
    "  }",
    "  try {",
    "    run(input);",
    "  } catch {",
    "    recover();",
    "  }",
    "}",
  ].join("\n");
  assert.deepEqual(changedTypeScriptSyntax("fixture.ts", source, [1, 4, 10]), {
    lines: [1, 4, 10], owners: [1, 2, 3, 7, 9],
    ownerSpans: { 1: 1, 2: 6, 3: 5, 7: 11, 9: 11 },
  });
});

test("syntax reporter processes a candidate manifest through its command entry", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "lucid-syntax-report-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const modulePath = fileURLToPath(new URL("../scripts/changed-typescript-syntax.mjs", import.meta.url));
  writeFileSync(join(directory, "fixture.ts"), "interface Option {}\nexport const value = 1;\n");
  writeFileSync(join(directory, "source.json"), JSON.stringify({ typescript: { "fixture.ts": { lines: [1, 2] } } }));
  execFileSync(process.execPath, [modulePath, "source.json", "syntax.json"], { cwd: directory });
  assert.deepEqual(JSON.parse(readFileSync(join(directory, "syntax.json"), "utf8")), {
    "fixture.ts": { lines: [2], owners: [], ownerSpans: {} },
  });
});


test("demo CLI ownership proof requires exact native arm contrasts", () => {
  const intervals = { callback: [1, 20], arms: [[4, 8], [9, 11], [12, 16]] };
  const expected = [true, true, false];
  const range = (startOffset, endOffset, count) => ({ startOffset, endOffset, count });
  const inspect = (...ranges) => armCounts([{ isBlockCoverage: true, ranges }], intervals, expected);
  const callback = range(1, 20, 1);
  const opposite = range(12, 16, 0);
  assert.deepEqual(inspect(callback, opposite), [1, 1, 0]);
  assert.throws(() => inspect(callback), /explicit zero arm/);
  assert.throws(() => inspect(callback, range(13, 16, 0)), /explicit zero arm/);
  assert.throws(() => inspect(callback, opposite, range(14, 15, 1)), /explicit zero arm/);
  assert.throws(() => inspect(callback, range(5, 6, 0), opposite), /positive native execution/);
  assert.throws(() => inspect(range(1, 20, 0), opposite), /native coverage in the startup catch/);
  assert.throws(() => inspect(callback, opposite, opposite), /duplicate native ranges/);
});
