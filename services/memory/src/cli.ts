import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { ollamaEmbedding } from "./embedding.js";
import { createMemoryApp, createReadinessMonitor, databaseStatus, migrate } from "@lucidllm/memory-server";
import { databaseUrl, loadCredentialFile, readSettings } from "./config.js";

function log(event: object): void {
  process.stdout.write(JSON.stringify(event) + "\n");
}

function pool(connectionString: string, mode: "runtime" | "migration" = "runtime") {
  const database = new pg.Pool({
    connectionString, connectionTimeoutMillis: 1_500, idleTimeoutMillis: 10_000,
    lock_timeout: 2_500, max: 8,
    ...(mode === "runtime" ? { statement_timeout: 3_000, query_timeout: 3_500 } : {}),
  });
  database.on("error", () => log({ event: "database_connection_lost" }));
  return database;
}

function serviceCredentials(settings: ReturnType<typeof readSettings>) {
  if ("apiKeysFile" in settings) {
    const { apiKeysFile, cursorSecret } = settings;
    const registry = loadCredentialFile(apiKeysFile, cursorSecret);
    return {
      authority: { credentialRegistry: registry },
      reload() { loadCredentialFile(apiKeysFile, cursorSecret, registry); },
    };
  }
  return { authority: { principals: [{ key: settings.apiKey, workspace: settings.workspace }] } };
}

type ClosingServer = Pick<Server, "close" | "closeAllConnections">;
type ShutdownEffects = { log: (event: object) => void; fail: () => void; hardExit: () => void };

export function createShutdown(database: Pick<pg.Pool, "end">, effects: ShutdownEffects) {
  let stopping = false;
  async function drain(server: ClosingServer) {
    if (stopping) return;
    stopping = true;
    effects.log({ event: "service_stopping" });
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      effects.fail();
    }, 5_000);
    const hardLimit = setTimeout(effects.hardExit, 7_000);
    deadline.unref();
    hardLimit.unref();
    try {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await database.end();
      effects.log({ event: "service_stopped" });
    } finally {
      clearTimeout(deadline);
      clearTimeout(hardLimit);
    }
  }
  return {
    accepting: () => !stopping,
    stop: (server: ClosingServer) => drain(server).catch(() => {
      effects.log({ event: "service_shutdown_failed" });
      effects.fail();
    }),
  };
}

async function bind(server: Server, port: number, host: string) {
  server.listen(port, host);
  await once(server, "listening");
}

async function serve() {
  const settings = readSettings(process.env);
  const { authority, reload } = serviceCredentials(settings);
  const embedding = ollamaEmbedding(process.env);
  const database = pool(settings.connectionString);
  const readiness = createReadinessMonitor(database);
  database.on("error", readiness.invalidate);
  const shutdown = createShutdown({ end: async () => {
    await readiness.stop();
    await database.end();
  } }, {
    log, fail: () => { process.exitCode = 1; }, hardExit: () => process.exit(1),
  });
  const app = createMemoryApp({
    pool: database, ...authority,
    cursorSecret: settings.cursorSecret, accepting: shutdown.accepting, log, embedding, readiness,
    pointInTimeReads: settings.pointInTimeReads, historyRetentionDays: settings.historyRetentionDays,
    lexicalRecallReceipts: settings.lexicalRecallReceipts,
  });
  const server = createServer({ requestTimeout: 8_000, headersTimeout: 5_000, keepAliveTimeout: 2_000 }, app);
  const listening = await bind(server, settings.port, settings.host).then(() => true, () => false);
  if (!listening) {
    await database.end();
    throw new Error("Service could not bind the configured address.");
  }
  function signal() {
    void readiness.stop();
    void shutdown.stop(server);
  }
  process.once("SIGTERM", signal);
  process.once("SIGINT", signal);
  if (reload) {
    process.on("SIGHUP", () => {
      if (shutdown.accepting()) {
        try {
          reload();
          log({ event: "credentials_reloaded" });
        } catch {
          log({ event: "credentials_reload_failed" });
        }
      }
    });
  }
  await readiness.start();
  if (!shutdown.accepting()) {
    return;
  }
  log({ event: "service_listening", port: settings.port });
}

export async function main(command: string | undefined) {
  if (command === "start") {
    await serve();
  } else if (command === "migrate" || command === "status") {
    const database = pool(databaseUrl(process.env), command === "migrate" ? "migration" : "runtime");
    try {
      if (command === "migrate") {
        try {
          await migrate(database);
        } catch {
          throw new Error("Migration failed. Check the database connection, role and migration ledger.");
        }
      }
      const status = await databaseStatus(database);
      log({ event: "database_status", status });
      if (status !== "ready") process.exitCode = 1;
    } finally {
      await database.end();
    }
  } else {
    throw new Error("Supply start, migrate or status.");
  }
}

export function commandFailure(error: unknown): string {
  let message = "Memory command failed.";
  if (error instanceof Error && /^(?:Set |Service could not bind |Migration failed|Supply )/.test(error.message)) {
    message = error.message;
  }
  return message;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main(process.argv[2]).catch((error: unknown) => {
  process.stderr.write(commandFailure(error) + "\n");
  process.exitCode = 1;
});
