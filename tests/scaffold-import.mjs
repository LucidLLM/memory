import assert from "node:assert/strict";
import net from "node:net";
import { entries } from "./scaffold-entries.mjs";

let attempts = 0;
function forbidSideEffect() {
  attempts += 1;
  throw new Error("Public import attempted to start networking or a timer.");
}
globalThis.fetch = forbidSideEffect;
globalThis.setTimeout = forbidSideEffect;
globalThis.setInterval = forbidSideEffect;
net.Socket.prototype.connect = forbidSideEffect;
net.Server.prototype.listen = forbidSideEffect;

for (const [specifier, names, runtime = {}] of entries.filter(([specifier]) => specifier.startsWith("@lucidnodes/"))) {
  assert.match(import.meta.resolve(specifier), /\/node_modules\/@lucidnodes\/[^/]+\/dist\/[^/]+\.js$/);
  const entry = await import(specifier);
  assert.deepEqual(Object.keys(entry).sort(), [...names, ...Object.keys(runtime)].sort());
  for (const name of names) assert.equal(entry[name], "scaffold");
  for (const [name, kind] of Object.entries(runtime)) assert.equal(typeof entry[name], kind);
}
assert.equal(attempts, 0);
