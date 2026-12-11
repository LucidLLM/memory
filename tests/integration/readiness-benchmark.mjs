import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { availableParallelism, cpus, release, totalmem } from "node:os";
import pg from "pg";
import * as memoryServer from "@lucidllm/memory-server";
import {
  byId, closeServer, createServiceFixture, endpoint, error, listen, request, sandboxDocker, search, status,
} from "./service-fixture.mjs";

const primaryRows = 1_024;
const neighboringRows = 32;
const concurrencyLevels = [1, 16];
const requestsPerRound = 1_024;
const repetitions = 3;
const warmupPerClient = 4;
const user = "benchmark-primary";
const evidence = "benchmark-recalled-source";
const independentEvidence = "benchmark-independent-source";
const keyword = "telescope";
const poolSettings = {
  connectionTimeoutMillis: 1_500, idleTimeoutMillis: 10_000,
  statement_timeout: 3_000, query_timeout: 3_500, lock_timeout: 2_500, max: 8,
};
const serverSettings = { requestTimeout: 8_000, headersTimeout: 5_000, keepAliveTimeout: 2_000 };
const requestSample = new AsyncLocalStorage();

function isReadinessProbe(text) {
  // Readiness uses engine, ledger, privilege, and shape probes.
  return /SELECT to_regclass\('lucid_memory\.schema_migrations'\)|FROM lucid_memory\.schema_migrations ORDER BY version|has_schema_privilege\('lucid_memory', 'USAGE'\)|FROM lucid_memory\.(?:memories|memory_revisions|add_receipts|consolidation_decisions|retention_batches|evidence_withdrawals|withdrawal_audit_events) LIMIT 0/i.test(text);
}

class MeasuredPool extends pg.Pool {
  connect(callback) {
    const sample = requestSample.getStore();
    if (!sample) {
      // Pool callbacks dispatched by a releasing request must still attribute probe work to the monitor.
      return callback ? super.connect((...args) => requestSample.run(undefined, () => callback(...args))) : super.connect();
    }
    const started = performance.now();
    const queued = this.idleCount === 0 && this.totalCount >= poolSettings.max;
    const record = () => sample.acquisitions.push({ ms: performance.now() - started, queued });
    if (callback) {
      // A queued checkout can be fulfilled from another request's release callback.
      return super.connect((...args) => requestSample.run(sample, () => {
        record();
        callback(...args);
      }));
    }
    return super.connect().finally(record);
  }
}

function measuredPool(connectionString) {
  const pool = new MeasuredPool({ ...poolSettings, connectionString });
  pool.on("error", () => {});
  pool.on("connect", (client) => {
    const query = client.query.bind(client);
    client.query = (statement, ...args) => {
      const sample = requestSample.getStore();
      if (sample) {
        sample.queries += 1;
        if (isReadinessProbe(typeof statement === "string" ? statement : statement.text)) sample.readiness += 1;
      }
      return query(statement, ...args);
    };
  });
  return pool;
}

function measures(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (fraction) => sorted[Math.ceil(sorted.length * fraction) - 1] ?? null;
  return { samples: sorted.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
}

function histogram(values) {
  const counts = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

async function seed(base, { apiKey, workspaceBKey }) {
  const rows = [];
  const searchable = new Set();
  const reviewed = [];
  for (let index = 0; index < primaryRows + 2 * neighboringRows; index += 1) {
    const primary = index < primaryRows;
    const key = index < primaryRows + neighboringRows ? apiKey : workspaceBKey;
    const userId = !primary && key === apiKey ? "benchmark-neighbor" : user;
    const matchesSearch = !primary || index >= 16 && index < 48;
    const matchesEvidence = !primary || index >= 48 && index < 56;
    const refs = matchesEvidence ? (index % 2 === 0 ? [evidence] : [evidence, independentEvidence]) : undefined;
    const text = `Synthetic field observation ${index}. ${matchesSearch ? keyword : "granite"} and weather notes from the ridge.`;
    const { id } = status(await request(base, endpoint, {
      method: "POST", key, replay: `benchmark-fixture-${index}`,
      body: { user_id: userId, text, metadata: { slot: index }, evidence_refs: refs },
    }), 201, "Receipt");
    if (!primary) continue;
    rows.push({ id, revision: id });
    if (matchesSearch) searchable.add(id);
    if (!matchesEvidence) continue;
    const retainedOnly = index >= 52;
    const record = retainedOnly ? status(await byId(base, key, user, id, "PATCH", {
      if_revision: id, retain_history: true, metadata: { slot: index, reviewed: true },
    }), 200, "Memory") : { revision: id };
    reviewed.push({
      id, revision: record.revision,
      action: retainedOnly || refs.length === 2 ? "keep" : "delete",
      remaining_evidence_refs: !retainedOnly && refs.length === 2 ? [independentEvidence] : [],
      retained_removed: retainedOnly && refs.length === 1 ? 1 : 0,
      retained_updated: retainedOnly && refs.length === 2 ? 1 : 0,
    });
  }
  reviewed.sort((left, right) => left.id.localeCompare(right.id));
  return { rows, searchable, reviewed };
}

function workloads(base, key, { rows, searchable, reviewed }) {
  return [
    {
      name: "point_read", schema: "Memory",
      call: (_worker, index) => byId(base, key, user, rows[16 + index % (rows.length - 16)].id),
      verify: (record, _worker, index) => {
        assert.equal(record.id, rows[16 + index % (rows.length - 16)].id);
        assert.equal(record.user_id, user);
      },
    },
    {
      name: "lexical_search", schema: "SearchResult",
      call: () => search(base, key, user, keyword, 8),
      verify: ({ items }) => {
        assert.equal(items.length, 8);
        assert.equal(new Set(items.map(({ id }) => id)).size, 8);
        assert.ok(items.every(({ id, user_id }) => user_id === user && searchable.has(id)));
      },
    },
    {
      name: "guarded_edit", schema: "Memory",
      call: (worker, index) => byId(base, key, user, rows[worker].id, "PATCH", {
        if_revision: rows[worker].revision, metadata: { benchmark_iteration: index },
      }),
      verify: (record, worker, index) => {
        assert.equal(record.id, rows[worker].id);
        assert.equal(record.user_id, user);
        assert.notEqual(record.revision, rows[worker].revision);
        assert.equal(record.metadata.benchmark_iteration, index);
        rows[worker].revision = record.revision;
      },
    },
    {
      name: "withdrawal_preview", schema: "EvidenceWithdrawalPreview",
      call: () => request(base, endpoint + "/evidence/withdrawal/preview", {
        method: "POST", key, body: { user_id: user, evidence_ref: evidence },
      }),
      verify: ({ items }) => assert.deepEqual(items, reviewed),
    },
  ];
}

async function runClients(workload, concurrency, attempts) {
  const durations = [];
  const failures = [];
  const started = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
    for (let index = worker; index < attempts; index += concurrency) {
      const begin = performance.now();
      const response = await workload.call(worker, index).catch(() => undefined);
      durations.push(performance.now() - begin);
      if (response?.status === 200) {
        try {
          workload.verify(status(response, 200, workload.schema), worker, index);
        } catch {
          failures.push("invalid_success");
        }
      } else {
        failures.push(response?.status >= 400 ? response.body.error.code :
          (response ? "unexpected_status" : "transport_or_invalid_response"));
      }
    }
  }));
  return { durations, failures, elapsed: performance.now() - started };
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const pgSettings = [
  "server_version", "server_encoding", "default_text_search_config",
  "shared_buffers", "work_mem", "effective_cache_size", "max_connections", "max_parallel_workers_per_gather",
  "synchronous_commit", "fsync", "jit", "autovacuum",
];

async function benchmark() {
  const revision = git("rev-parse", "HEAD");
  assert.equal(git("status", "--porcelain", "--untracked-files=normal", "--", "packages", "services", "scripts",
    "package.json", "package-lock.json", "tests/integration/service-fixture.mjs"), "", "Use committed service and fixture source.");
  const harnessSha256 = createHash("sha256").update(readFileSync(new URL(import.meta.url))).digest("hex");
  const fixture = createServiceFixture();
  let pool;
  let readiness;
  let server;
  let capture;
  let phase = "disposable database setup";
  try {
    const environment = await fixture.initialize();
    await fixture.runCommand("migrate", 0, '"status":"ready"');
    const image = sandboxDocker("inspect", "--format", "{{.Image}}", environment.container);
    const { rows: settings } = await environment.database.query(
      "SELECT name, setting, unit FROM pg_settings WHERE name = ANY($1) ORDER BY name", [pgSettings],
    );
    const { rows: [schema] } = await environment.database.query(
      "SELECT max(version) AS revision FROM lucid_memory.schema_migrations",
    );
    const { rows: [locale] } = await environment.database.query(
      "SELECT datcollate AS collation, datctype AS ctype FROM pg_database WHERE datname = current_database()",
    );
    pool = measuredPool(environment.connectionString);
    // Use one harness for both the historical app and the monitor-enabled host.
    readiness = memoryServer.createReadinessMonitor?.(pool);
    if (readiness) {
      pool.on("error", readiness.invalidate);
      await readiness.start();
      assert.equal(readiness.isReady(), true);
    }
    const app = memoryServer.createMemoryApp({
      pool, cursorSecret: environment.cursorSecret, readiness,
      principals: [
        { key: environment.apiKey, workspace: environment.workspace },
        { key: environment.workspaceBKey, workspace: "benchmark-other-workspace" },
      ],
    });
    server = createServer(serverSettings, (req, res) => {
      const sample = { queries: 0, readiness: 0, acquisitions: [] };
      capture?.push(sample);
      requestSample.run(sample, () => app(req, res));
    });
    const base = `http://127.0.0.1:${await listen(server)}`;
    phase = "fixture seed and scope controls";
    const corpus = await seed(base, environment);
    error(await byId(base, environment.workspaceBKey, user, corpus.rows[16].id), 404, "not_found");
    error(await byId(base, environment.apiKey, "benchmark-neighbor", corpus.rows[16].id), 404, "not_found");
    await environment.database.query("VACUUM ANALYZE lucid_memory.memories");
    const results = [];
    for (const workload of workloads(base, environment.apiKey, corpus)) {
      for (const concurrency of concurrencyLevels) {
        for (let round = 1; round <= repetitions; round += 1) {
          phase = `${workload.name}, concurrency ${concurrency}, round ${round} warmup`;
          const warmup = await runClients(workload, concurrency, concurrency * warmupPerClient);
          assert.equal(warmup.failures.length, 0, "Warmup must pass.");
          phase = `${workload.name}, concurrency ${concurrency}, round ${round} measurement`;
          const samples = [];
          capture = samples;
          const { durations, failures, elapsed } = await runClients(workload, concurrency, requestsPerRound);
          capture = undefined;
          const acquisitions = samples.flatMap((sample) => sample.acquisitions);
          results.push({
            workload: workload.name, concurrency, round, attempts: durations.length, elapsed_ms: elapsed,
            successful_ops_per_second: (durations.length - failures.length) * 1_000 / elapsed,
            latency_ms: measures(durations), errors: histogram(failures),
            observed_http_requests: samples.length,
            queries_per_request: histogram(samples.map(({ queries }) => queries)),
            readiness_queries_per_request: histogram(samples.map(({ readiness }) => readiness)),
            pool_acquire_ms: measures(acquisitions.map(({ ms }) => ms)),
            pool_queued_acquire_ms: measures(acquisitions.filter(({ queued }) => queued).map(({ ms }) => ms)),
          });
        }
      }
    }
    return {
      format: 1, revision, tree: git("rev-parse", "HEAD^{tree}"), harness_sha256: harnessSha256,
      recorded_utc: new Date().toISOString(),
      host: {
        platform: process.platform, arch: process.arch, kernel: release(),
        cpu: cpus()[0]?.model, logical_cpus: cpus().length, available_parallelism: availableParallelism(),
        memory_bytes: totalmem(), constrained_memory_bytes: process.constrainedMemory(), node: process.version,
      },
      postgres: { image, settings, locale, schema_revision: schema.revision }, pool: poolSettings, http: serverSettings,
      fixture: { primary_rows: primaryRows, neighboring_rows: neighboringRows * 2,
        lexical_matches: corpus.searchable.size, withdrawal_matches: corpus.reviewed.length, retained_only_matches: 4 },
      plan: { concurrencyLevels, requestsPerRound, repetitions, warmupPerClient }, results,
    };
  } catch (cause) {
    // Keep bounded step names and error classes. The fixture can throw with credentials or row data.
    throw new Error(`Benchmark failed during ${phase} (${cause?.name ?? "Error"}).`);
  } finally {
    try {
      if (server?.listening) await closeServer(server);
    } finally {
      try {
        await readiness?.stop();
        if (pool) await pool.end();
      } finally {
        await fixture.close();
      }
    }
  }
}

try {
  const report = await benchmark();
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (report.results.some(({ errors, attempts, observed_http_requests }) =>
    Object.keys(errors).length !== 0 || attempts !== observed_http_requests)) process.exitCode = 1;
} catch (failure) {
  process.stderr.write((/^Benchmark failed during /.test(failure?.message) ?
    failure.message : "Benchmark setup or cleanup failed. Confirm the service source is committed and the disposable Docker socket is accessible.") + "\n");
  process.exitCode = 1;
}
