import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const workspaces = ["contracts", "core", "server", "client", "react"];
const scratch = process.argv[2];
const archives = [];
const packedIdentity = new Map();
const expectedName = (name) => name === "client" ? "@lucidllm/memory" : "@lucidllm/memory-" + name;
const packageModules = {
  contracts: ["schema", "operations"],
  core: ["canonical", "consolidation", "semantic"],
  server: ["app", "credentials", "cursor", "database", "readiness", "storage", "withdrawal-audit"],
  client: ["browser", "client", "transport", "types"],
  react: [],
};
const migrations = readdirSync("packages/server/migrations").sort().map((file) => `dist/migrations/${file}`);
for (const name of workspaces) {
  const workspace = `packages/${name}`;
  const args = ["pack", "--ignore-scripts", "--json", "--workspace", workspace, "--pack-destination", scratch];
  console.log("+ npm", args.join(" "));
  const [archive] = JSON.parse(execFileSync("npm", args, { encoding: "utf8" }));
  const manifest = JSON.parse(readFileSync(join(workspace, "package.json"), "utf8"));
  assert.equal(manifest.name, expectedName(name), workspace);
  assert.equal(manifest.license, "Apache-2.0", workspace);
  assert.ok(typeof manifest.description === "string" && manifest.description.trim(), workspace);
  assert.equal(archive.name, manifest.name, workspace);
  assert.equal(archive.version, manifest.version, workspace);
  assert.match(archive.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  packedIdentity.set(name, { manifest, integrity: archive.integrity });
  const expected = ["README.md", "package.json", "dist/LICENSE", "dist/NOTICE", "dist/THIRD_PARTY_NOTICES.txt", "dist/index.js", "dist/index.d.ts"];
  for (const module of packageModules[name]) expected.push(`dist/${module}.js`, `dist/${module}.d.ts`);
  if (name === "server") expected.push(...migrations);
  assert.deepEqual(archive.files.map((file) => file.path).sort(), expected.sort(), workspace);
  console.log(`Packed and inspected ${archive.filename}.`);
  archives.push(join(scratch, archive.filename));
}

const consumer = join(scratch, "npm-consumer");
mkdirSync(consumer);
writeFileSync(join(consumer, "package.json"), '{"name":"memory-artifact-smoke","private":true,"type":"module"}\n');
const reactVersion = JSON.parse(readFileSync("package-lock.json", "utf8")).packages["node_modules/react"].version;
const install = ["install", "--ignore-scripts", "--no-audit", "--no-fund", `react@${reactVersion}`, ...archives];
console.log("+ npm", install.join(" "));
execFileSync("npm", install, { cwd: consumer, stdio: "inherit" });

for (const fixture of ["scaffold-entries.mjs", "scaffold-import.mjs", "scaffold-consumer.mts"]) {
  copyFileSync(`tests/${fixture}`, join(consumer, fixture));
}
console.log("+ node --conditions=browser scaffold-import.mjs");
const result = spawnSync(process.execPath, ["--conditions=browser", "scaffold-import.mjs"], {
  cwd: consumer,
  stdio: ["ignore", "pipe", "pipe"],
});
assert.ifError(result.error);
assert.equal(result.status, 0, "Public imports must finish successfully.");
assert.equal(result.stdout.length + result.stderr.length, 0, "Public imports must be quiet.");
console.log("+ tsc --strict --module NodeNext --moduleResolution NodeNext --noEmit scaffold-consumer.mts");
execFileSync(process.execPath, [
  join(process.cwd(), "node_modules/typescript/bin/tsc"), "--strict", "--module", "NodeNext",
  "--moduleResolution", "NodeNext", "--noEmit", "scaffold-consumer.mts",
], { cwd: consumer, stdio: "inherit" });
const installedLock = JSON.parse(readFileSync(join(consumer, "package-lock.json"), "utf8"));
const publicFields = ["name", "version", "description", "license", "type", "engines", "exports", "dependencies",
  "peerDependencies", "repository", "homepage", "bugs"];
const license = readFileSync("LICENSE");
const projectNotice = readFileSync("NOTICE");
for (const name of workspaces) {
  const { manifest, integrity } = packedIdentity.get(name);
  const installedPath = `node_modules/${manifest.name}`;
  const installedDir = join(consumer, installedPath);
  const installed = JSON.parse(readFileSync(join(installedDir, "package.json"), "utf8"));
  assert.equal(installedLock.packages[installedPath]?.integrity, integrity, `${manifest.name} installed archive integrity`);
  for (const field of publicFields) {
    assert.deepEqual(installed[field], manifest[field], `${manifest.name} packed metadata field ${field}`);
  }
  assert.deepEqual(readFileSync(join(installedDir, "dist/LICENSE")), license, `${manifest.name} license bytes`);
  assert.deepEqual(readFileSync(join(installedDir, "dist/NOTICE")), projectNotice, `${manifest.name} project NOTICE bytes`);
  assert.deepEqual(readFileSync(join(installedDir, "dist/THIRD_PARTY_NOTICES.txt")), readFileSync(join("notices", `${name}.txt`)));
}
console.log("Installed npm metadata, archive integrity, license and notice bytes verified.");
for (const migration of migrations) {
  assert.deepEqual(readFileSync(join(consumer, "node_modules/@lucidllm/memory-server", migration)),
    readFileSync(join("packages/server", migration)));
}
console.log("Clean npm consumer loaded all six exports and resolved their declarations.");

const plain = join(scratch, "npm-plain-consumer");
mkdirSync(plain);
writeFileSync(join(plain, "package.json"), '{"name":"memory-node-consumer","private":true,"type":"module"}\n');
const plainInstall = ["install", "--ignore-scripts", "--no-audit", "--no-fund", archives[0], archives[3]];
console.log("+ npm", plainInstall.join(" "));
execFileSync("npm", plainInstall, { cwd: plain, stdio: "inherit" });
for (const fixture of ["sdk-node-consumer.mts", "sdk-live.mjs"]) {
  copyFileSync(`tests/${fixture}`, join(plain, fixture));
}
copyFileSync("examples/plain/dist/cli.js", join(plain, "example-plain.mjs"));
console.log("+ tsc --strict --module NodeNext --moduleResolution NodeNext --noEmit sdk-node-consumer.mts");
execFileSync(process.execPath, [
  join(process.cwd(), "node_modules/typescript/bin/tsc"), "--strict", "--module", "NodeNext",
  "--moduleResolution", "NodeNext", "--noEmit", "sdk-node-consumer.mts",
], { cwd: plain, stdio: "inherit" });
const dependencyProbe = `
  import assert from "node:assert/strict";
  import { createMemoryClient } from "@lucidllm/memory";
  assert.equal(typeof createMemoryClient, "function");
  for (const optional of ["react", "pg", "@lucidllm/memory-server"]) {
    assert.throws(() => import.meta.resolve(optional), { code: "ERR_MODULE_NOT_FOUND" });
  }
`;
console.log("+ node --input-type=module (plain SDK dependency isolation)");
execFileSync(process.execPath, ["--input-type=module", "-e", dependencyProbe], { cwd: plain, stdio: "inherit" });

copyFileSync("tests/sdk-browser-entry.mjs", join(consumer, "sdk-browser-entry.mjs"));
console.log("+ esbuild installed browser and React entry points (platform=browser)");
const bundled = await build({
  absWorkingDir: consumer, entryPoints: ["sdk-browser-entry.mjs"], bundle: true,
  platform: "browser", format: "esm", write: false, metafile: true,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
const graph = Object.keys(bundled.metafile.inputs);
assert.ok(graph.some((name) => name.includes("@lucidllm/memory/dist/browser.js")));
assert.ok(graph.some((name) => name.includes("@lucidllm/memory-react/dist/index.js")));
assert.ok(graph.some((name) => name.includes("node_modules/react/")));
assert.ok(graph.every((name) => !name.includes("/memory-server/") && !/(?:^|\/)node_modules\/pg\//.test(name) &&
  !name.includes("@lucidllm/memory/dist/index.js")));
const javascript = bundled.outputFiles.map((file) => file.text).join("\n");
assert.doesNotMatch(javascript, /Bearer |\bapiKey\b|node:crypto/);
console.log("Isolated Node-only install and installed browser/React bundle passed.");
