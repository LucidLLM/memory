import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync } from "node:fs";

const publicWorkspaces = [
  "packages/contracts",
  "packages/core",
  "packages/server",
  "packages/client",
  "packages/react",
];
const privateWorkspaces = [
  "services/memory",
  "demo/server",
  "demo/frontend",
  "examples/plain",
  "examples/react",
];

for (const workspace of [...publicWorkspaces, ...privateWorkspaces]) {
  execFileSync("npm", ["run", "build", "--workspace", workspace], { stdio: "inherit" });
}
for (const workspace of publicWorkspaces) {
  copyFileSync("LICENSE", `${workspace}/dist/LICENSE`);
  copyFileSync("NOTICE", `${workspace}/dist/NOTICE`);
  copyFileSync(`notices/${workspace.split("/").at(-1)}.txt`, `${workspace}/dist/THIRD_PARTY_NOTICES.txt`);
}

cpSync("packages/server/migrations", "packages/server/dist/migrations", { recursive: true });
