import assert from "node:assert/strict";
import { main } from "../../services/memory/dist/cli.js";

const base = process.env.MEMORY_DATABASE_URL;
const servicePort = process.env.MEMORY_PORT;
const incompatible = process.env.LUCID_CLI_MATRIX_INCOMPATIBLE_URL;
const occupiedPort = process.env.LUCID_CLI_MATRIX_OCCUPIED_PORT;
assert.ok(process.connected && typeof base === "string" && typeof incompatible === "string",
  "Run the standalone matrix driver only through its owned fixture.");
const location = new URL(base);
assert.ok(location.protocol === "postgresql:" && location.hostname === "127.0.0.1" &&
  location.pathname === "/phase1a_cli_matrix", "Use the owned loopback matrix database.");
location.pathname = "/phase1a_non_utf8";
assert.ok(location.href === incompatible, "Use the neighboring incompatible database from the same fixture.");

async function success(command, exit) {
  process.exitCode = undefined;
  await main(command);
  assert.equal(process.exitCode ?? 0, exit, `${command} must set the expected command exit status.`);
  process.exitCode = undefined;
}

async function refusal(command, message) {
  process.exitCode = undefined;
  const failure = await main(command).then(() => undefined, (error) => error);
  assert.ok(failure instanceof Error && failure.message === message && !("cause" in failure),
    `${command ?? "Missing command"} must use its fixed refusal.`);
  assert.equal(process.exitCode, undefined, "A rejected imported command must not set the wrapper exit status.");
}

await refusal(undefined, "Supply start, migrate or status.");
await success("status", 1);
await success("migrate", 0);
await success("migrate", 0);
await success("status", 0);

process.env.MEMORY_DATABASE_URL = incompatible;
await success("status", 1);
await refusal("migrate", "Migration failed. Check the database connection, role and migration ledger.");
process.env.MEMORY_DATABASE_URL = base;

process.env.MEMORY_PORT = occupiedPort;
await refusal("start", "Service could not bind the configured address.");
process.env.MEMORY_PORT = servicePort;
await success("start", 0);
await new Promise((resolve, reject) => {
  process.send("listening", (error) => error ? reject(error) : resolve());
});
process.disconnect();
