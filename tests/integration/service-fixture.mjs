import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { schemas } from "@lucidllm/memory-contracts";
import { createMemoryApp } from "@lucidllm/memory-server";

const cli = "services/memory/dist/cli.js";
export const endpoint = "/v1/memories";

export function sandboxDocker(...args) {
  const socket = process.env.LUCID_TEST_DOCKER_SOCKET;
  if (socket !== "/var/run/docker.sock" && socket !== `/run/user/${process.getuid()}/docker.sock`) {
    throw new Error("Set LUCID_TEST_DOCKER_SOCKET to the local Docker Unix socket.");
  }
  try {
    return execFileSync("docker", [`--host=unix://${socket}`, ...args], {
      timeout: 90_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    }).trim();
  } catch {
    throw new Error(`Disposable Docker command failed: docker ${args[0]}. Check local Docker access and the PostgreSQL 16 image.`);
  }
}

export async function until(check, description, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // Endpoints may be absent during transport and process startup.
    }
    await pause(125);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

export function closeServer(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

export async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.equal(address.address, "127.0.0.1");
  return address.port;
}

export function captureChildCoverage(environment) {
  const coverage = process.env.NODE_V8_COVERAGE;
  return coverage ? { ...environment, NODE_V8_COVERAGE: coverage } : environment;
}

async function runCli(command, environment, expected, event) {
  const child = spawn(process.execPath, [cli, command], { env: captureChildCoverage(environment), stdio: ["ignore", "pipe", "pipe"] });
  await once(child, "spawn");
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const limit = setTimeout(() => child.kill("SIGKILL"), 20_000);
  return once(child, "close").then(([code]) => {
    assert.equal(code, expected, `CLI command ${command} exit`);
    assert.ok(output.includes(event), `CLI command ${command} bounded result`);
    return output;
  }).finally(() => clearTimeout(limit));
}

export async function request(base, path, options = {}) {
  const headers = new Headers(options.headers);
  if (options.key) headers.set("authorization", `Bearer ${options.key}`);
  if (options.replay) headers.set("idempotency-key", options.replay);
  if (options.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(base + path, {
    method: options.method ?? "GET", signal: AbortSignal.timeout(7_000), headers,
    ...(options.body === undefined ? {} : { body: options.raw ? options.body : JSON.stringify(options.body) }),
  });
  const correlation = response.headers.get("x-request-id");
  assert.ok(schemas.RequestId.safeParse(correlation).success, "missing or invalid request ID");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const raw = await response.text();
  const body = raw ? JSON.parse(raw) : undefined;
  if (response.status >= 400) {
    assert.ok(schemas.Error.safeParse(body).success, "response error envelope");
    assert.equal(body.error.request_id, correlation);
  }
  return { status: response.status, requestId: correlation, body, raw };
}

export function status(response, expected, schema) {
  assert.equal(response.status, expected, "HTTP status");
  if (schema) assert.ok(schemas[schema].safeParse(response.body).success, `${schema} response body`);
  if (expected === 204) assert.equal(response.raw, "");
  return response.body;
}

export function error(response, expected, code) {
  const body = status(response, expected, "Error");
  assert.equal(body.error.code, code);
  return body.error.message;
}

export const add = (base, key, user_id, replay, text, metadata, source_ref) => request(base, endpoint, {
  method: "POST", key, replay, body: { user_id, text, ...(metadata === undefined ? {} : { metadata }),
    ...(source_ref === undefined ? {} : { source_ref }) },
});
export const listing = (base, key, user_id, limit = 20, cursor) => request(base, endpoint + "?" +
  new URLSearchParams({ user_id, limit: String(limit), ...(cursor ? { cursor } : {}) }), { key });
export const historyOf = (base, key, user_id, id) => request(base,
  `${endpoint}/${id}/previous?${new URLSearchParams({ user_id })}`, { key });
export const byId = (base, key, user_id, id, method = "GET", body) => request(base,
  `${endpoint}/${id}?${new URLSearchParams({ user_id })}`, { key, method, body });
export const search = (base, key, user_id, query, limit, source_ref, explain, created_from, metadata_equals) => request(base, endpoint + "/search", {
  key, method: "POST", body: { user_id, query, limit, source_ref, explain, created_from, metadata_equals },
});

export function createServiceFixture() {
  const mutationOwner = process.env.LUCID_MUTATION_DATABASE_OWNER;
  if (mutationOwner !== undefined && !/^[0-9a-f]{32}$/.test(mutationOwner)) {
    throw new Error("Invalid disposable mutation database owner.");
  }
  const name = "lucid_phase1a_" + (mutationOwner ?? randomUUID().replaceAll("-", ""));
  const labelKey = "com.lucidllm.memory.phase1a";
  const dbPassword = randomBytes(24).toString("hex");
  const apiKey = randomBytes(32).toString("hex");
  const workspaceBKey = randomBytes(32).toString("hex");
  const cursorSecret = randomBytes(32).toString("hex");
  const workspace = "fixture-workspace-a";
  const otherWorkspace = "fixture-workspace-b";
  const logs = [];
  const processes = new Set();
  const image = "postgres:16";
  let container;
  let database;
  let scopedListener;
  let service;
  let adminEnv;
  let closing;

  async function initialize() {
    const reserveDatabasePort = createServer();
    const dockerPort = await listen(reserveDatabasePort);
    await closeServer(reserveDatabasePort);
    container = sandboxDocker("create", "--name", name, "--label", `${labelKey}=${name}`,
      "-p", `127.0.0.1:${dockerPort}:5432`, "-e", `POSTGRES_DB=${name}`, "-e", "POSTGRES_USER=lucid_fixture",
      "-e", `POSTGRES_PASSWORD=${dbPassword}`, image);
    assert.match(container, /^[0-9a-f]{64}$/);
    assert.equal(sandboxDocker("inspect", "--format", `{{index .Config.Labels "${labelKey}"}}`, container), name);
    sandboxDocker("start", container);
    const mapping = sandboxDocker("port", container, "5432/tcp");
    assert.equal(mapping, `127.0.0.1:${dockerPort}`);
    const connectionString = `postgresql://lucid_fixture:${dbPassword}@${mapping}/${name}`;
    database = new pg.Pool({ connectionString, connectionTimeoutMillis: 800, statement_timeout: 4_000, max: 8 });
    database.on("error", () => {});
    await until(async () => {
      const { rows: [row] } = await database.query("SELECT current_database() AS name, current_setting('server_version_num')::integer AS version");
      return row.name === name && row.version >= 160000 && row.version < 170000;
    }, "the harness-owned PostgreSQL 16 database", 45_000);
    const { rows: [version] } = await database.query("SELECT current_setting('server_version') AS version");
    assert.match(version.version, /^16\.\d+/);

    const reserve = createServer();
    const servicePort = await listen(reserve);
    await closeServer(reserve);
    service = `http://127.0.0.1:${servicePort}`;
    adminEnv = {
      PATH: process.env.PATH, MEMORY_DATABASE_URL: connectionString, MEMORY_WORKSPACE_ID: workspace,
      MEMORY_API_KEY: apiKey, MEMORY_CURSOR_SECRET: cursorSecret, MEMORY_PORT: String(servicePort),
    };
    return { container, database, dbPassword, apiKey, workspaceBKey, cursorSecret, logs, connectionString,
      mapping, version, service, workspace, adminEnv };
  }

  async function runCommand(command, expected, event, environment = adminEnv) {
    logs.push(await runCli(command, environment, expected, event));
  }

  async function start(environment = adminEnv) {
    const child = spawn(process.execPath, [cli, "start"], { env: captureChildCoverage(environment), stdio: ["ignore", "pipe", "pipe"] });
    await once(child, "spawn");
    processes.add(child);
    let listening = false;
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      logs.push(chunk.toString());
      if (!listening) {
        stdout += chunk.toString();
        listening = stdout.includes('"event":"service_listening"');
      }
    });
    child.stderr.on("data", (chunk) => logs.push(chunk.toString()));
    const origin = `http://127.0.0.1:${environment.MEMORY_PORT}`;
    await until(async () => listening && (await request(origin, "/health")).status === 200, "standalone service liveness");
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    return child;
  }

  async function startScoped() {
    scopedListener = createServer(createMemoryApp({
      pool: database, principals: [{ key: apiKey, workspace }, { key: workspaceBKey, workspace: otherWorkspace }],
      cursorSecret, log: (event) => logs.push(JSON.stringify(event)),
    }));
    return `http://127.0.0.1:${await listen(scopedListener)}`;
  }

  async function cleanup() {
    try {
      const stopped = await Promise.allSettled([...processes].map(async (child) => {
        if (child.exitCode === null && child.signalCode === null) {
          const closed = once(child, "close");
          child.kill("SIGKILL");
          await closed;
        }
      }));
      assert.ok(stopped.every((result) => result.status === "fulfilled"), "disposable service children stopped");
    } finally {
      try {
        if (scopedListener?.listening) await closeServer(scopedListener);
      } finally {
        try {
          if (database) await database.end();
        } finally {
          if (container && /^[0-9a-f]{64}$/.test(container)) sandboxDocker("rm", "--force", "--volumes", container);
        }
      }
    }
  }

  return { initialize, start, startScoped, runCommand, close: () => closing ??= cleanup() };
}
