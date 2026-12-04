import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const socket = process.argv[2];
assert.ok(socket === "/var/run/docker.sock" || socket === `/run/user/${process.getuid()}/docker.sock`,
  "Use the local Docker Unix socket for disposable Compose projects.");
const random = () => randomBytes(32).toString("hex");
const baseName = "lucid-phase1d-" + randomBytes(10).toString("hex");
const restored = baseName + "-restore";
const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8" };
const fixtureSettings = () => ({
  MEMORY_POSTGRES_PASSWORD: random(), MEMORY_MIGRATION_PASSWORD: random(),
  MEMORY_RUNTIME_PASSWORD: random(), MEMORY_API_KEY: random(), MEMORY_CURSOR_SECRET: random(),
  MEMORY_WORKSPACE_ID: "fixture-workspace", MEMORY_PUBLISHED_PORT: "0",
});
const scratch = mkdtempSync(join(tmpdir(), "lucid-compose-"));
const projects = new Map([baseName, restored].map((project) => {
  const settings = fixtureSettings();
  const path = join(scratch, `${project}.env`);
  writeFileSync(path, Object.entries(settings).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  return [project, { settings, path }];
}));
const serviceKeys = new Map();
const owned = new Set();
const image = (project) => `${project}-service:local`;
const sqlClient = ["exec", "-T", "db", "psql", "-X", "--username=postgres", "--dbname=memory", "--set=ON_ERROR_STOP=1"];
const fixtures = {
  user: "fixture-owner", otherUser: "fixture-other", active: "restoreactive",
  deleted: "restoredeleted", activeKey: "fixture-replay-active", deletedKey: "fixture-replay-deleted",
  activeBefore: "beforeactive", activeRef: "Compose.Active-01", deletedRef: "Compose.Deleted-02",
};
const migrationFiles = ["001_memory.sql", "002_source_reference.sql", "003_edit_revision.sql", "004_previous_version.sql"];
const ledgerChecksums = migrationFiles.map((file) =>
  createHash("sha256").update(readFileSync(`packages/server/migrations/${file}`)).digest("hex"));
const endpoint = "/v1/memories";
const report = (message) => console.log(`Phase 1D verified: ${message}.`);

function redact(value) {
  for (const [name, secret] of [...projects.values()].flatMap(({ settings }) => Object.entries(settings))) {
    if (name === "MEMORY_API_KEY" || name === "MEMORY_CURSOR_SECRET" || name.endsWith("_PASSWORD")) {
      value = value.replaceAll(secret, "[redacted fixture credential]");
    }
  }
  return value;
}

function docker(args, { input, binary = false, expected = 0, show = false } = {}) {
  if (show) console.log("+ docker", redact(args.join(" ")));
  const result = spawnSync("docker", [`--host=unix://${socket}`, ...args], {
    env, input, timeout: args.includes("build") ? 240_000 : 90_000, maxBuffer: 24 * 1024 * 1024,
  });
  if (result.error) throw new Error(`Docker command could not complete: ${redact(args.join(" "))}`, { cause: result.error });
  if (result.status !== expected || show && !binary) {
    const output = binary ? result.stderr : Buffer.concat([result.stdout, result.stderr]);
    if (output.length) console.log(redact(output.toString("utf8")).trim());
  }
  if (result.status !== expected) {
    throw new Error(`Docker command exited ${result.status}: ${redact(args.join(" "))}`);
  }
  return binary ? result.stdout : result.stdout.toString("utf8").trim();
}

function compose(project, args, options) {
  return docker(["compose", "--project-name", project, "--env-file", projects.get(project).path, ...args], options);
}

function sql(project, statement) {
  return compose(project, [...sqlClient, "-At"], { input: statement });
}

function preflight(project) {
  const label = `label=com.docker.compose.project=${project}`;
  for (const args of [["ps", "-aq"], ["volume", "ls", "-q"], ["network", "ls", "-q"]]) {
    assert.equal(docker([...args, "--filter", label]), "", "Expected a fresh Compose project.");
  }
  assert.equal(docker(["image", "ls", "--quiet", image(project)]), "", "Expected an unused fixture image tag.");
}

function serviceUrl(project) {
  const mapping = compose(project, ["port", "service", "8787"]);
  assert.match(mapping, /^127\.0\.0\.1:\d+$/, "HTTP must be published only on loopback.");
  const url = `http://${mapping}`;
  serviceKeys.set(url, projects.get(project).settings.MEMORY_API_KEY);
  return url;
}

async function request(url, path, status, { method = "GET", userKey = serviceKeys.get(url), replay, body } = {}) {
  const headers = userKey ? { authorization: `Bearer ${userKey}` } : {};
  if (replay) headers["idempotency-key"] = replay;
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(url + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, status, `${method} ${path}`);
  return status === 204 ? undefined : response.json();
}

async function waitFor(url, path, expected) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url + path, { signal: AbortSignal.timeout(1_000) });
      await response.arrayBuffer();
      if (response.status === expected) return;
    } catch {
      // The container may still be starting.
    }
    await pause(250);
  }
  throw new Error(`Timed out waiting for ${path} to return ${expected}`);
}

const byId = (id, user = fixtures.user) => `${endpoint}/${id}?user_id=${user}`;
const add = (url, replay, text) => request(url, endpoint, 201, {
  method: "POST", replay, body: { user_id: fixtures.user, text, metadata: { fixture: true, "Restored.Label": "" },
    source_ref: replay === fixtures.activeKey ? fixtures.activeRef : fixtures.deletedRef },
});
const search = (url, query, source_ref, explain, created_from, metadata_equals) => request(url, endpoint + "/search", 200, {
  method: "POST", body: { user_id: fixtures.user, query, source_ref, explain, created_from, metadata_equals },
});

function assertRuntimePrivileges(project) {
  const checks = sql(project, `
    SELECT NOT has_database_privilege('memory_runtime', current_database(), 'CREATE')
      AND NOT has_schema_privilege('memory_runtime', 'lucid_memory', 'CREATE')
      AND NOT has_table_privilege('memory_runtime', 'lucid_memory.schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege('memory_runtime', 'lucid_memory.memories', 'DELETE,TRUNCATE')
      AND NOT has_table_privilege('memory_runtime', 'lucid_memory.add_receipts', 'UPDATE,DELETE,TRUNCATE')
      AND NOT pg_has_role('memory_runtime', 'memory_migrator', 'MEMBER');
  `);
  assert.equal(checks, "t", "Runtime cannot create objects or remove retained state.");
}

function assertDatabaseState(project, records) {
  assert.equal(sql(project, `
    SELECT array_agg(version ORDER BY version) = ARRAY[1,2,3,4] AND
      array_agg(checksum ORDER BY version) = ARRAY['${ledgerChecksums.join("','")}']
      FROM lucid_memory.schema_migrations;
    SELECT count(*) = 1 FROM lucid_memory.memories
     WHERE workspace_id = 'fixture-workspace' AND user_id = '${fixtures.user}' AND id = '${records.active.id}'
       AND deleted_at IS NULL AND source_ref = '${fixtures.activeRef}' AND edit_revision = '${records.revision}'
       AND previous_revision = '${records.previous.revision}' AND previous_text = '${fixtures.activeBefore}';
    SELECT count(*) = 1 FROM lucid_memory.memories
     WHERE workspace_id = 'fixture-workspace' AND user_id = '${fixtures.user}' AND id = '${records.deleted.id}'
       AND deleted_at IS NOT NULL AND text IS NULL AND metadata IS NULL AND search_vector IS NULL AND source_ref IS NULL AND edit_revision IS NULL
       AND previous_revision IS NULL AND previous_text IS NULL AND previous_metadata IS NULL AND previous_updated_at IS NULL;
    SELECT count(*) = 2 FROM lucid_memory.add_receipts
     WHERE workspace_id = 'fixture-workspace' AND user_id = '${fixtures.user}'
       AND memory_id IN ('${records.active.id}', '${records.deleted.id}');
  `), "t\nt\nt\nt", "Schema ledger, active reference, content-free tombstone and both receipts remain.");
}

async function assertLiveState(url, records) {
  const active = await request(url, byId(records.active.id), 200);
  assert.equal(active.id, records.active.id);
  assert.equal(active.source_ref, fixtures.activeRef);
  assert.equal(active.created_at, records.active.created_at);
  const nextMillisecond = new Date(Date.parse(active.created_at) + 1).toISOString();
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef, undefined, active.created_at)).items.map(({ id }) => id),
    [records.active.id]);
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef, undefined, nextMillisecond)).items, []);
  assert.deepEqual((await search(url, fixtures.deleted, fixtures.deletedRef, undefined, records.deleted.created_at)).items, []);
  const exactMetadata = { key: "Restored.Label", value: "" };
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef, undefined, active.created_at, exactMetadata))
    .items.map(({ id }) => id), [records.active.id]);
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef, undefined, active.created_at, { key: "fixture", value: "true" })).items, []);
  assert.deepEqual((await search(url, fixtures.deleted, fixtures.deletedRef, undefined, undefined, exactMetadata)).items, []);
  assert.equal(active.revision, records.revision);
  const historyPath = (id) => `${endpoint}/${id}/previous?user_id=${fixtures.user}`;
  assert.deepEqual(await request(url, historyPath(records.active.id), 200),
    { current_revision: records.revision, previous: records.previous });
  await request(url, historyPath(records.deleted.id), 404);
  assert.deepEqual((await search(url, fixtures.activeBefore)).items, []);
  const stale = await request(url, byId(records.active.id), 409, {
    method: "PATCH", body: { text: "stale retained-volume draft", if_revision: records.active.id },
  });
  assert.equal(stale.error.code, "revision_conflict");
  await request(url, byId(records.active.id, fixtures.otherUser), 404);
  await request(url, byId(records.active.id), 401, { userKey: random() });
  await request(url, byId(records.deleted.id), 404);
  assert.deepEqual((await search(url, fixtures.active)).items.map((item) => item.id), [records.active.id]);
  assert.deepEqual((await search(url, fixtures.deleted)).items, []);
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef)).items.map((item) => item.id), [records.active.id]);
  assert.deepEqual((await search(url, fixtures.active, fixtures.activeRef.toLowerCase())).items, []);
  assert.deepEqual((await search(url, fixtures.deleted, fixtures.deletedRef)).items, []);
  assert.deepEqual(await add(url, fixtures.activeKey, fixtures.activeBefore), records.active);
  assert.deepEqual(await add(url, fixtures.deletedKey, fixtures.deleted), records.deleted);
  await request(url, byId(records.deleted.id), 204, { method: "DELETE" });
  await request(url, byId(records.deleted.id), 404);
}

function applySqlFile(project, name, expected = 0) {
  console.log(`Applying ${name} to fixture project ${project}.`);
  compose(project, sqlClient, { input: readFileSync(`ops/postgres/${name}`), show: true, expected });
}

function startDatabase(project) {
  compose(project, ["up", "-d", "--wait", "--wait-timeout", "75", "db"], { show: true });
  const id = compose(project, ["ps", "-q", "db"]);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(docker(["inspect", "--format", "{{json .HostConfig.PortBindings}}", id]), "{}",
    "The database cannot publish a port.");
  const version = sql(project, "SHOW server_version;").split(" ")[0];
  assert.match(version, /^16\.\d+$/);
  return version;
}

try {
  for (const project of [baseName, restored]) preflight(project);
  owned.add(baseName);
  docker(["compose", "version"], { show: true });
  compose(baseName, ["build", "--no-cache", "service"], { show: true });
  const imageId = docker(["image", "inspect", "--format", "{{.Id}}", image(baseName)]);
  assert.match(imageId, /^sha256:[a-f0-9]{64}$/);
  const metadata = docker(["run", "--rm", "--network=none", "--entrypoint=sh", image(baseName), "-ec", [
    "test \"$(id -u)\" -ne 0", "test -s /usr/local/LICENSE",
    "test -s /app/LICENSE", "test -s /app/memory-service.txt",
    'while read -r package version; do test -s "/usr/share/doc/${package%%:*}/copyright" || exit 1; ' +
      "done </usr/local/share/memory-os-packages.tsv",
    "test ! -e /app/node_modules/typescript", "test ! -e /app/node_modules/react",
    "test ! -e /app/.env", "node --version", "wc -l </usr/local/share/memory-os-packages.tsv",
    "sha256sum /app/memory-service.txt",
  ].join(" && ")]);
  const [nodeVersion, osPackages, noticeSum] = metadata.split("\n");
  const packageTree = `
    import { readdirSync, existsSync } from "node:fs";
    const packages = [];
    function list(directory, scoped = false) {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const path = directory + "/" + entry.name;
        if (!scoped && entry.name.startsWith("@")) list(path, true);
        else {
          packages.push(path);
          if (existsSync(path + "/node_modules")) list(path + "/node_modules");
        }
      }
    }
    list("node_modules");
    console.log(JSON.stringify(packages.sort()));
  `;
  const installed = docker(["run", "--rm", "--network=none", "--entrypoint=node", image(baseName),
    "--input-type=module", "-e", packageTree]);
  const expectedPackages = JSON.parse(readFileSync("notices/memory-service-npm.json", "utf8"));
  assert.deepEqual(JSON.parse(installed), expectedPackages, "Runtime package tree must match the locked notice inventory.");
  assert.match(nodeVersion, /^v24\./);
  assert.ok(Number(osPackages) > 0);
  assert.equal(noticeSum.split(" ")[0], createHash("sha256").update(readFileSync("notices/memory-service.txt")).digest("hex"));
  report(`locked service image ${imageId}, non-root ${nodeVersion}, ${osPackages} OS package records with copyright files, ${expectedPackages.length} locked npm dependencies and matching notices`);

  const postgresVersion = startDatabase(baseName);
  applySqlFile(baseName, "bootstrap.sql");
  applySqlFile(baseName, "bootstrap.sql", 3);
  const databaseLogs = compose(baseName, ["logs", "--no-color", "db"]);
  const { settings } = projects.get(baseName);
  assert.ok(databaseLogs.includes('role "memory_migrator" already exists'), "The repeated bootstrap must fail for the expected reason.");
  assert.ok(!databaseLogs.includes(settings.MEMORY_MIGRATION_PASSWORD) &&
    !databaseLogs.includes(settings.MEMORY_RUNTIME_PASSWORD), "Database errors must omit fixture passwords.");
  report("failed repeated role bootstrap did not disclose its credentials in database logs");
  compose(baseName, ["up", "-d", "--no-build", "service"], { show: true });
  let url = serviceUrl(baseName);
  await waitFor(url, "/health", 200);
  await waitFor(url, "/ready", 503);
  assert.equal(sql(baseName, "SELECT to_regnamespace('lucid_memory') IS NULL;"), "t");
  report(`fresh PostgreSQL ${postgresVersion}, private database port, liveness 200 and readiness 503 before explicit migration`);

  const migrate = () => compose(baseName, ["run", "--rm", "--no-deps", "migrate"], { show: true });
  assert.match(migrate(), /"status":"ready"/);
  const applied = sql(baseName, "SELECT version, checksum, applied_at FROM lucid_memory.schema_migrations;");
  assert.match(migrate(), /"status":"ready"/);
  assert.equal(sql(baseName, "SELECT version, checksum, applied_at FROM lucid_memory.schema_migrations;"), applied);
  await waitFor(url, "/ready", 503);
  applySqlFile(baseName, "grant-runtime.sql");
  assertRuntimePrivileges(baseName);
  await waitFor(url, "/ready", 200);
  report("explicit repeat migration preserved ledger and scoped runtime grants enabled readiness");

  const active = await add(url, fixtures.activeKey, fixtures.activeBefore);
  const deleted = await add(url, fixtures.deletedKey, fixtures.deleted);
  for (const record of [active, deleted]) assert.match(record.id, /^[a-f0-9-]{36}$/);
  const revise = (base, record, revision, text, retain = false) =>
    request(base, byId(record.id), 200, { method: "PATCH",
      body: { text, if_revision: revision, ...(retain ? { retain_previous: true } : {}) },
    });
  const activeRecord = await request(url, byId(active.id), 200);
  const deletedRecord = await request(url, byId(deleted.id), 200);
  const editedActive = await revise(url, active, activeRecord.revision, fixtures.active, true);
  const editedDeleted = await revise(url, deleted, deletedRecord.revision, fixtures.deleted, true);
  assert.match(editedActive.revision, /^[a-f0-9-]{36}$/);
  assert.notEqual(editedActive.revision, activeRecord.revision);
  assert.notEqual(editedDeleted.revision, deletedRecord.revision);
  const records = { active, deleted, revision: editedActive.revision, previous: {
    revision: activeRecord.revision, text: activeRecord.text, metadata: activeRecord.metadata, updated_at: activeRecord.updated_at,
  } };
  await request(url, byId(deleted.id), 204, { method: "DELETE" });
  assertDatabaseState(baseName, records);

  const volume = `${baseName}_memory-data`;
  const volumeIdentity = () => docker(["volume", "inspect", "--format", "{{.CreatedAt}} {{.Mountpoint}}", volume]);
  const before = volumeIdentity();
  compose(baseName, ["down"], { show: true });
  assert.equal(volumeIdentity(), before);
  compose(baseName, ["up", "-d", "--no-build", "--wait", "--wait-timeout", "75", "service"], { show: true });
  assert.equal(volumeIdentity(), before);
  url = serviceUrl(baseName);
  await assertLiveState(url, records);
  assertDatabaseState(baseName, records);
  report("Compose down and up retained the live scoped record, content-free deletion and replay receipts");

  const backup = join(scratch, "memory.dump");
  const dump = compose(baseName, ["exec", "-T", "db", "pg_dump", "--username=postgres", "--dbname=memory", "--format=custom",
    "--schema=lucid_memory"], { binary: true, show: true });
  assert.equal(dump.subarray(0, 5).toString(), "PGDMP");
  writeFileSync(backup, dump, { mode: 0o600 });
  const digest = createHash("sha256").update(dump).digest("hex");
  const restoreStarted = Date.now();
  owned.add(restored);
  docker(["image", "tag", image(baseName), image(restored)]);
  assert.equal(startDatabase(restored), postgresVersion);
  applySqlFile(restored, "bootstrap.sql");
  assert.equal(sql(restored, "SELECT to_regnamespace('lucid_memory') IS NULL;"), "t");
  const input = readFileSync(backup);
  assert.equal(createHash("sha256").update(input).digest("hex"), digest);
  compose(restored, ["exec", "-T", "db", "pg_restore", "--username=postgres", "--dbname=memory",
    "--role=memory_migrator", "--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges"], { input, show: true });
  applySqlFile(restored, "grant-runtime.sql");
  assertRuntimePrivileges(restored);
  assert.equal(sql(restored, "SELECT version, checksum, applied_at FROM lucid_memory.schema_migrations;"), applied);
  compose(restored, ["up", "-d", "--no-build", "--wait", "--wait-timeout", "75", "service"], { show: true });
  const restoreUrl = serviceUrl(restored);
  assert.notEqual(restoreUrl, url);
  assert.notEqual(serviceKeys.get(restoreUrl), serviceKeys.get(url));
  await request(restoreUrl, byId(records.active.id), 401, { userKey: serviceKeys.get(url) });
  await assertLiveState(restoreUrl, records);
  assertDatabaseState(restored, records);
  await assertLiveState(url, records);
  report(`isolated restore from checksum ${digest} verified in ${((Date.now() - restoreStarted) / 1000).toFixed(1)} seconds; original remained available`);
  console.log("E01 verified: isolated Compose restore preserved the live reference and scrubbed tombstone with original replay.");
  const originalUpdate = await revise(url, active, records.revision, fixtures.active);
  const restoredUpdate = await revise(restoreUrl, active, records.revision, fixtures.active);
  assert.notEqual(restoredUpdate.revision, originalUpdate.revision);
  const divergent = await request(restoreUrl, byId(active.id), 409, {
    method: "PATCH", body: { text: "stale other branch draft", if_revision: originalUpdate.revision },
  });
  assert.equal(divergent.error.code, "revision_conflict");
  console.log("E02 verified: Compose restore retained the edit token and scrubbed tombstone and rejected stale tokens.");
  console.log("E03 verified: Compose restore preserved a live predecessor and an empty history for the deleted record.");
  console.log("E04 verified: Compose restore returned only live lexical matches for the exact source.");
  const plain = await search(restoreUrl, fixtures.active, fixtures.activeRef);
  const descriptor = { mode: "lexical", matched_on: "live_text", source_filter_applied: true };
  assert.deepEqual(await search(restoreUrl, fixtures.active, fixtures.activeRef, true), { items: plain.items, explanation: descriptor });
  assert.deepEqual(await search(restoreUrl, fixtures.deleted, fixtures.deletedRef, true), { items: [], explanation: descriptor });
  console.log("E06 verified: Compose restore preserved lexical explanation semantics for live and deleted records.");
  console.log("E09 verified: Compose restore preserved the inclusive persisted creation boundary and excluded deleted rows.");
  console.log("E11 verified: Compose restore preserved exact metadata string equality and excluded typed alternatives and deleted rows.");
} finally {
  const cleanupErrors = [];
  for (const project of [...owned].reverse()) {
    try {
      compose(project, ["down", "--volumes", "--remove-orphans"], { show: true });
      if (docker(["image", "ls", "--quiet", image(project)])) docker(["image", "rm", image(project)]);
      preflight(project);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  rmSync(scratch, { recursive: true, force: true });
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Clean only the named fixture projects before retrying.");
}
