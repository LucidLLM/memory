import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";

const [workspace = ".", projectedLock = "ops/pnpm-lock.yaml"] = process.argv.slice(2);
const root = resolve(workspace);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const canonical = readJson(join(root, "package-lock.json")).packages;
const projected = parse(readFileSync(resolve(root, projectedLock), "utf8"));

const registry = "https://registry.npmjs.org/";
const artifacts = new Map();
const links = new Map();
for (const [path, entry] of Object.entries(canonical)) {
  if (entry.link) links.set(path.replace(/^node_modules\//, ""), entry.resolved);
  if (!entry.integrity) continue;
  const name = path.split("node_modules/").at(-1);
  const key = name + "@" + entry.version;
  const identity = [entry.resolved, entry.integrity];
  assert.equal(new URL(entry.resolved).origin, new URL(registry).origin, key);
  assert.match(entry.integrity, /^sha512-[a-zA-Z0-9+/]+==$/, key);
  assert.equal(Buffer.from(entry.integrity.slice(7), "base64").length, 64, key);
  if (artifacts.has(key)) assert.deepEqual(identity, artifacts.get(key), key);
  else artifacts.set(key, identity);
}
assert.deepEqual(Object.keys(projected.packages).sort(), [...artifacts.keys()].sort(), "Different registry package identities");
for (const [key, { resolution }] of Object.entries(projected.packages)) {
  const separator = key.lastIndexOf("@");
  const name = key.slice(0, separator);
  const version = key.slice(separator + 1);
  const tarball = registry + name + "/-/" + name.split("/").at(-1) + "-" + version + ".tgz";
  assert.deepEqual([resolution.tarball ?? tarball, resolution.integrity], artifacts.get(key), key);
}

const projects = ["", ...new Set(links.values())];
assert.deepEqual(Object.keys(projected.importers).sort(), projects.map((name) => name || ".").sort(), "Different workspace importers");
let verifiedLinks = 0;
for (const project of projects) {
  const importer = projected.importers[project || "."];
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const canonicalLinks = Object.keys(canonical[project][field] ?? {}).filter((name) => links.has(name));
    const projectedLinks = Object.keys(importer[field] ?? {}).filter((name) => links.has(name));
    assert.deepEqual(projectedLinks.sort(), canonicalLinks.sort(), project + "/" + field);
    for (const name of canonicalLinks) {
      const { specifier, version: selector } = importer[field][name];
      assert.equal(specifier, canonical[project][field][name],
        `Workspace specifier mismatch for ${project || "."}/${field}/${name}`);
      assert.match(selector, /^link:/, name);
      const target = resolve(root, project, selector.slice(5));
      assert.equal(target, resolve(root, links.get(name)), name);
      assert.equal(readJson(join(target, "package.json")).name, name);
      verifiedLinks += 1;
    }
  }
}
console.log("Verified " + artifacts.size + " compressed registry identities and " + verifiedLinks + " linked workspace references.");
