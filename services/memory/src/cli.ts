import { createServer } from "node:http";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { createMemoryApp, databaseStatus, migrate } from "@lucidnodes/memory-server";
import { databaseUrl, readSettings } from "./config.js";

function log(event: object): void {
  process.stdout.write(JSON.stringify(event) + "\n");
}

function pool(connectionString: string) {
  const database = new pg.Pool({
    connectionString, connectionTimeoutMillis: 1_500, idleTimeoutMillis: 10_000,
    statement_timeout: 3_000, query_timeout: 3_500, lock_timeout: 2_500, max: 8,
  });
  database.on("error", () => log({ event: "database_connection_lost" }));
  return database;
}

async function serve() {
  const settings = readSettings(process.env);
  const database = pool(settings.connectionString);
  let stopping = false;
  const app = createMemoryApp({
    pool: database, principals: [{ key: settings.apiKey, workspace: settings.workspace }],
    cursorSecret: settings.cursorSecret, accepting: () => !stopping, log,
  });
  const server = createServer({ requestTimeout: 8_000, headersTimeout: 5_000, keepAliveTimeout: 2_000 }, app);
  async function stop() {
    if (stopping) return;
    stopping = true;
    log({ event: "service_stopping" });
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      process.exitCode = 1;
    }, 5_000);
    const hardLimit = setTimeout(() => process.exit(1), 7_000);
    deadline.unref();
    hardLimit.unref();
    try {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await database.end();
      log({ event: "service_stopped" });
    } finally {
      clearTimeout(deadline);
      clearTimeout(hardLimit);
    }
  }
  try {
    server.listen(settings.port, settings.host);
    await once(server, "listening");
  } catch {
    await database.end();
    throw new Error("Service could not bind the configured address.");
  }
  function signal() {
    void stop().catch(() => {
      log({ event: "service_shutdown_failed" });
      process.exitCode = 1;
    });
  }
  process.once("SIGTERM", signal);
  process.once("SIGINT", signal);
  log({ event: "service_listening", port: settings.port });
}

export async function main(command: string | undefined) {
  if (command === "start") {
    await serve();
  } else if (command === "migrate" || command === "status") {
    const database = pool(databaseUrl(process.env));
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main(process.argv[2]).catch((error: unknown) => {
  const message = error instanceof Error && /^(?:Set |Service could not bind |Migration failed|Supply )/.test(error.message)
    ? error.message : "Memory command failed.";
  process.stderr.write(message + "\n");
  process.exitCode = 1;
});
