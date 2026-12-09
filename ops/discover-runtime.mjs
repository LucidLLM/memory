import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";

const [reportPath, outputPath] = process.argv.slice(2);
const root = realpathSync(".");
const modules = join(root, "node_modules");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const projects = new Map([
  ["@lucidllm/memory-contracts", "packages/contracts"],
  ["@lucidllm/memory-core", "packages/core"],
  ["@lucidllm/memory-server", "packages/server"],
  ["@lucidllm/memory-service", "services/memory"],
]);
const packages = readJson("package-lock.json").packages;
const positions = readJson("notices/memory-service-npm.json");
const identities = new Map();
const sourceBodies = new Map();

function inside(parent, path) {
  const suffix = relative(parent, path);
  return suffix !== "" && suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

function indexIdentity(identity, candidate) {
  const recorded = identities.get(identity);
  if (recorded) assert.deepEqual(candidate, recorded, "Conflicting lock identity " + identity);
  else identities.set(identity, candidate);
}

for (const [position, entry] of Object.entries(packages)) {
  if (!entry.integrity) continue;
  const name = position.split("node_modules/").at(-1);
  indexIdentity(name + "@" + entry.version, [entry.resolved, entry.integrity]);
}

function bodyFingerprint(directory) {
  const hash = createHash("sha256");
  function collect(folder) {
    for (const name of readdirSync(folder).sort()) {
      if (name === "node_modules") continue;
      const path = join(folder, name);
      const info = lstatSync(path);
      const record = [relative(directory, path), info.mode & 0o7777];
      if (info.isDirectory()) collect(path);
      else if (info.isSymbolicLink()) hash.update(JSON.stringify([...record, "link", readlinkSync(path)]));
      else {
        assert(info.isFile(), "Unsupported installed package entry");
        hash.update(JSON.stringify([...record, "file", createHash("sha256").update(readFileSync(path)).digest("hex")]));
      }
    }
  }
  collect(directory);
  return hash.digest("hex");
}

let external = 0;
function observe(record) {
  for (const [name, row] of Object.entries(record.dependencies ?? {})) {
    assert.equal(row.from, name, "Unexpected alias in production dependency listing");
    assert.equal(normalize(row.path), row.path, "Noncanonical dependency path");
    assert(inside(root, row.path), "Dependency path escapes workspace");
    const folder = realpathSync(row.path);
    assert(inside(root, folder) && lstatSync(folder).isDirectory(), "Invalid actual dependency directory");
    const manifestPath = join(folder, "package.json");
    assert(lstatSync(manifestPath).isFile(), "Installed manifest is not a regular file");
    const manifest = readJson(manifestPath);
    if (row.version.startsWith("link:")) {
      assert(projects.has(name) && folder === join(root, projects.get(name)), "Incorrect linked workspace " + name);
      assert.equal(manifest.name, name, "Incorrect local workspace identity");
    } else {
      external += 1;
      const identity = name + "@" + row.version;
      assert(manifest.name === name && manifest.version === row.version, "Installed package identity mismatch " + identity);
      assert(inside(modules, folder), "External package escapes node_modules");
      assert.equal(identities.get(identity)?.[0], row.resolved, "Registry identity differs from canonical npm lock " + identity);
      const prior = sourceBodies.get(identity);
      if (prior && prior !== folder) {
        assert.equal(bodyFingerprint(folder), bodyFingerprint(prior), "Conflicting package bodies " + identity);
      } else sourceBodies.set(identity, folder);
    }
    observe(row);
  }
}

const report = readJson(reportPath);
assert.equal(report.length, projects.size, "Unexpected number of production workspaces");
const observedProjects = new Map(report.map(({name, path}) => [name, path]));
for (const [name, directory] of projects) {
  assert.equal(observedProjects.get(name), join(root, directory), "Unexpected production project " + name);
  const link = join(modules, name);
  assert(lstatSync(link).isSymbolicLink(), "Missing workspace symlink " + name);
  assert.equal(realpathSync(link), join(root, directory), "Wrong workspace symlink " + name);
}
for (const project of report) observe(project);

assert.equal(positions.length, new Set(positions).size, "Duplicate runtime placement");
const mapping = {};
for (const position of positions) {
  assert(position === normalize(position) && inside(modules, join(root, position)), "Invalid runtime placement");
  const name = position.split("node_modules/").at(-1);
  const identity = name + "@" + packages[position].version;
  const folder = sourceBodies.get(identity);
  assert(folder, "Missing canonical runtime package " + identity);
  mapping[position] = { path: relative(root, folder) };
}
writeFileSync(outputPath, JSON.stringify(mapping) + "\n", { flag: "wx" });
console.log("Verified", positions.length, "canonical placements,", external, "dependency rows and", projects.size, "workspace links.");
