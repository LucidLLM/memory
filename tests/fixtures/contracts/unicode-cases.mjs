import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const matrix = JSON.parse(await readFile(new URL("./unicode-v1.json", import.meta.url), "utf8"));
assert.equal(matrix.format, 1);

function boundaries(limits, units, sizeOf) {
  return Object.entries(limits).flatMap(([field, limit]) => units.flatMap(({ id, value, width }) =>
    matrix.deltas.map((delta) => {
      const size = limit + delta;
      const input = value.repeat(Math.floor(size / width)) + "x".repeat(size % width);
      const labelled = `${field}-${id}-${size}`;
      assert.equal(sizeOf(input), size, labelled);
      return { id: labelled, field, value: input, valid: delta <= 0 };
    })));
}

export const unicodeCases = [
  ...boundaries(matrix.byte_limits, matrix.byte_units, (value) => Buffer.byteLength(value, "utf8")),
  ...boundaries(matrix.wire_limits, matrix.wire_units, (value) => Array.from(value).length),
  ...matrix.literal,
];
