import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createCredentialRegistry, type CredentialRegistry } from "@lucidllm/memory-server";

type Settings = {
  connectionString: string;
  cursorSecret: string;
  port: number;
  host: string;
  pointInTimeReads: boolean;
  historyRetentionDays: number | undefined;
  lexicalRecallReceipts: boolean;
} & ({ workspace: string; apiKey: string } | { apiKeysFile: string });

const identifier = /^[A-Za-z0-9._~-]{1,128}$/;
const secret = /^[A-Za-z0-9._~-]{32,512}$/;
const fileLimit = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const invalidFile = () => new Error("Set MEMORY_API_KEYS_FILE to an absolute path to a valid credential file.");

function credentialFile(path: string): unknown {
  // Read one bounded snapshot from an open regular file, including across an atomic rename.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) throw invalidFile();
    const buffer = Buffer.alloc(fileLimit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const size = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!size) break;
      offset += size;
    }
    if (offset > fileLimit) throw invalidFile();
    return JSON.parse(utf8.decode(buffer.subarray(0, offset))) as unknown;
  } finally {
    closeSync(fd);
  }
}

export function loadCredentialFile(path: string, cursorSecret: string, current?: CredentialRegistry): CredentialRegistry {
  try {
    const configuration = credentialFile(path);
    if (!current) return createCredentialRegistry(configuration, cursorSecret);
    current.replace(configuration);
    return current;
  } catch {
    throw invalidFile();
  }
}

export function databaseUrl(environment: NodeJS.ProcessEnv): string {
  const value = environment.MEMORY_DATABASE_URL;
  try {
    if (value) {
      const parsed = new URL(value);
      if (["postgres:", "postgresql:"].includes(parsed.protocol) && parsed.hostname && parsed.pathname.length > 1) return value;
    }
  } catch {
    // Return the same bounded error for malformed settings.
  }
  throw new Error("Set MEMORY_DATABASE_URL to a PostgreSQL connection URL.");
}

export function readSettings(environment: NodeJS.ProcessEnv): Settings {
  const connectionString = databaseUrl(environment);
  const apiKey = environment.MEMORY_API_KEY;
  const apiKeysFile = environment.MEMORY_API_KEYS_FILE;
  const cursorSecret = environment.MEMORY_CURSOR_SECRET;
  const workspace = environment.MEMORY_WORKSPACE_ID;
  const port = environment.MEMORY_PORT ?? "8787";
  const host = environment.MEMORY_HOST ?? "127.0.0.1";
  const pointInTime = environment.MEMORY_POINT_IN_TIME_READS ?? "false";
  const retention = environment.MEMORY_HISTORY_RETENTION_DAYS || undefined;
  const lexicalRecall = environment.MEMORY_LEXICAL_RECALL_RECEIPTS ?? "false";
  if (!cursorSecret || !secret.test(cursorSecret) || apiKey === cursorSecret) {
    throw new Error("Set MEMORY_CURSOR_SECRET to a separate high-entropy value.");
  }
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("Set MEMORY_PORT from 1 to 65535.");
  if (!/^[A-Za-z0-9.:-]{1,253}$/.test(host)) throw new Error("Set MEMORY_HOST to a valid bind address.");
  if (pointInTime !== "true" && pointInTime !== "false") throw new Error("Set MEMORY_POINT_IN_TIME_READS to true or false.");
  if (retention !== undefined && (!/^[1-9]\d{0,3}$/.test(retention) || Number(retention) > 3650 || pointInTime !== "true")) {
    throw new Error("Set MEMORY_HISTORY_RETENTION_DAYS from 1 to 3650 and enable MEMORY_POINT_IN_TIME_READS.");
  }
  if (lexicalRecall !== "true" && lexicalRecall !== "false") throw new Error("Set MEMORY_LEXICAL_RECALL_RECEIPTS to true or false.");
  const settings = {
    connectionString, cursorSecret, host, port: Number(port), pointInTimeReads: pointInTime === "true",
    historyRetentionDays: retention === undefined ? undefined : Number(retention), lexicalRecallReceipts: lexicalRecall === "true",
  };
  if (apiKeysFile !== undefined) {
    if (apiKey !== undefined) throw new Error("Set only one of MEMORY_API_KEYS_FILE or MEMORY_API_KEY.");
    if (!isAbsolute(apiKeysFile)) throw invalidFile();
    return { ...settings, apiKeysFile };
  }
  if (!apiKey || !secret.test(apiKey)) throw new Error("Set MEMORY_API_KEY to a high-entropy bearer value.");
  if (!workspace || !identifier.test(workspace)) throw new Error("Set a stable MEMORY_WORKSPACE_ID.");
  return { ...settings, apiKey, workspace };
}
