import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { schemas } from "@lucidllm/memory-contracts";

const unavailable = () => new Error("Preference mapping unavailable. Check the scope and restore the original mapping.");

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw unavailable();
}

function privateDirectory(path: string) {
  const stat = lstatSync(path);
  requireValid(stat.isDirectory() && stat.uid === process.getuid!() && (stat.mode & 0o777) === 0o700);
}

function checkRoot(directory: string, workspace: string) {
  requireValid(isAbsolute(directory) && realpathSync.native(directory) === directory);
  requireValid(typeof workspace === "string" && /^[A-Za-z0-9._~-]{1,128}$/.test(workspace));
  privateDirectory(directory);
}

function manifest(workspace: string, mira: string, riley: string) {
  const key = schemas.AssistantResolveInput.shape.key;
  requireValid(mira !== riley);
  return JSON.stringify({
    version: 1, workspace, namespace: "preferences", preference: "response-style",
    "demo-mira": key.parse(mira), "demo-riley": key.parse(riley),
  });
}

function readMapping(directory: string, workspace: string) {
  privateDirectory(directory);
  const file = join(directory, "keys.json");
  const stat = lstatSync(file);
  requireValid(stat.isFile() && stat.uid === process.getuid!() && (stat.mode & 0o777) === 0o600 && stat.size <= 512);
  const bytes = readFileSync(file);
  const mapping = JSON.parse(bytes.toString("utf8"));
  requireValid(bytes.equals(Buffer.from(manifest(workspace, mapping["demo-mira"], mapping["demo-riley"]))));
  return { mapping, digest: createHash("sha256").update(bytes).digest("hex") };
}

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } catch {
    throw unavailable();
  } finally {
    closeSync(fd);
  }
}

function prepare(directory: string, fresh: string, workspace: string) {
  privateDirectory(fresh);
  const temporary = join(directory, randomUUID());
  writeFileSync(temporary, manifest(workspace, randomUUID(), randomUUID()), { flag: "wx", mode: 0o600, flush: true });
  try {
    linkSync(temporary, join(fresh, "keys.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    unlinkSync(temporary);
  }
  readMapping(fresh, workspace);
  syncDirectory(fresh);
}

// Only the operator creates the fresh directory. Renaming it consumes the right to allocate.
export function provisionPreferenceKeys(directory: string, workspace: string): string {
  try {
    checkRoot(directory, workspace);
    const fresh = join(directory, "fresh-" + workspace);
    const bound = join(directory, "bound");
    try {
      if (!lstatSync(bound, { throwIfNoEntry: false })) {
        prepare(directory, fresh, workspace);
        renameSync(fresh, bound);
      }
    } catch (error) {
      // A concurrent publisher may have moved the directory during any step.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    syncDirectory(directory);
    return readMapping(bound, workspace).digest;
  } catch {
    throw unavailable();
  }
}

export function preferenceKey(directory: string, workspace: string, pin: string, userId: string): string {
  try {
    checkRoot(directory, workspace);
    requireValid(userId === "demo-mira" || userId === "demo-riley");
    const { mapping, digest } = readMapping(join(directory, "bound"), workspace);
    requireValid(pin === digest);
    return mapping[userId];
  } catch {
    throw unavailable();
  }
}

export function preferenceKeyCommand(args: string[]) {
  const [command, directory, workspace, pin] = args;
  try {
    if (command === "provision" && args.length === 3) {
      return { output: "stdout", status: 0, message: provisionPreferenceKeys(directory!, workspace!) } as const;
    }
    if (command === "verify" && args.length === 4) {
      preferenceKey(directory!, workspace!, pin!, "demo-mira");
      return { output: "stdout", status: 0, message: "verified" } as const;
    }
    return { output: "stderr", status: 1, message: "Expected provision DIR WORKSPACE or verify DIR WORKSPACE PIN." } as const;
  } catch {
    return { output: "stderr", status: 1, message: unavailable().message } as const;
  }
}
