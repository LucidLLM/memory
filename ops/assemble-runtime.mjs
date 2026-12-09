import { cpSync, mkdirSync, readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const runtime = "/runtime";
const external = JSON.parse(readFileSync("notices/memory-service-npm.json", "utf8"));
const workspaces = ["packages/contracts", "packages/core", "packages/server", "services/memory"];
const sourceMap = JSON.parse(readFileSync(process.argv[2], "utf8"));
for (const directory of external) {
  const source = sourceMap[directory]?.path;
  if (typeof source !== "string" || !source.startsWith("node_modules/")) {
    throw new Error("Missing verified installed source body for " + directory);
  }
  cpSync(source, join(runtime, directory), {
    recursive: true,
    filter: (path) => basename(path) !== "node_modules",
  });
}
for (const workspace of workspaces) {
  const target = join(runtime, workspace);
  mkdirSync(target, { recursive: true });
  for (const name of ["dist", "package.json"]) cpSync(join(workspace, name), join(target, name), { recursive: true });
  const { name } = JSON.parse(readFileSync(join(workspace, "package.json"), "utf8"));
  const link = join("node_modules", name);
  mkdirSync(join(runtime, dirname(link)), { recursive: true });
  symlinkSync(readlinkSync(link), join(runtime, link));
}
