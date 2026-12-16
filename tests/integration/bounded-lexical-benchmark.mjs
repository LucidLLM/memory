import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { availableParallelism, cpus, totalmem } from "node:os";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { boundedEnglishSql } from "./bounded-lexical.mjs";
import { add, createServiceFixture, sandboxDocker, status } from "./service-fixture.mjs";

const plan = { clients: 4, rounds: 3, warmupBatches: 1, measuredBatches: 2, k: 5, longBytes: 32_768 };
const settings = { max: 8, connectionTimeoutMillis: 1_500, lock_timeout: 2_500,
  statement_timeout: 3_000, query_timeout: 3_500 };
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function seed(base, apiKey) {
  const receipts = [];
  let selected;
  for (const size of [64, 65, 512]) {
    for (let i = 0; i < size; i++) {
      const user = `load-${size}`;
      const source = i === 0 ? "selected" : "Selected";
      const prefix = i === 0 ? "bearing pedal " : "bearing wheel ";
      const text = size === 64 ? prefix.padEnd(plan.longBytes, "synthetic garden ") : prefix;
      const receipt = status(await add(base, apiKey, user, `${user}-${i}`, text, undefined, source), 201, "Receipt");
      if (size === 64) receipts.push(receipt);
      if (size === 512 && i === 0) selected = receipt.id;
    }
  }
  const sparse = receipts[0].id;
  // All dense scores tie. Compare the canonical UTC millisecond timestamps, then UUIDs.
  const dense = receipts.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
    .slice(0, plan.k).map(({ id }) => id);
  return [
    { name: "dense", size: 64, query: "bearings", inspected: 64, ids: dense },
    { name: "sparse", size: 64, query: "pedals", inspected: 64, ids: [sparse] },
    { name: "stop", size: 64, query: "the and of", inspected: 64, ids: [], empty: true },
    { name: "capacity", size: 65, query: "bearings", inspected: 65, ids: [] },
    { name: "capacity-stop", size: 65, query: "the and of", inspected: 65, ids: [], empty: true },
    { name: "selective", size: 512, query: "bearings", source: "selected", inspected: 1, ids: [selected] },
  ];
}

async function sample(pool, sql, params, expected) {
  const start = performance.now();
  try {
    const { rows } = await pool.query(sql, params);
    const ms = performance.now() - start;
    return { ms, outcome: isDeepStrictEqual(rows, [expected]) ? "ok" : "mismatch" };
  } catch (error) {
    const outcome = error.code === "57014" && error.message.includes("statement timeout") ? "statementTimeout" :
      error.message === "Query read timeout" ? "clientTimeout" : "error";
    return { ms: performance.now() - start, outcome };
  }
}

async function measure(run, batches) {
  const samples = [];
  const start = performance.now();
  for (let i = 0; i < batches; i++) {
    samples.push(...await Promise.all(Array.from({ length: plan.clients }, run)));
  }
  const elapsedMs = performance.now() - start;
  const counts = { ok: 0, mismatch: 0, statementTimeout: 0, clientTimeout: 0, error: 0 };
  for (const { outcome } of samples) counts[outcome]++;
  const durations = samples.map(({ ms }) => ms).sort((a, b) => a - b);
  const percentile = (p) => durations[Math.ceil(durations.length * p) - 1];
  return { counts, elapsedMs, successfulPerSecond: counts.ok * 1000 / elapsedMs,
    p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: durations.at(-1) };
}

async function benchmark() {
  const fixture = createServiceFixture();
  let pool;
  let phase = "initialization";
  try {
    const { database, apiKey, workspace, connectionString, version, container } = await fixture.initialize();
    await fixture.runCommand("migrate", 0, '"status":"ready"');
    phase = "synthetic fixture setup";
    const workloads = await seed(await fixture.startScoped(), apiKey);
    await database.query("ANALYZE lucid_memory.memories");
    pool = new pg.Pool({ connectionString, ...settings });
    let idleErrors = 0;
    pool.on("error", () => idleErrors++);
    const queries = { baseline: boundedEnglishSql(), skipEmpty: boundedEnglishSql({ skipEmpty: true }) };
    const results = [];
    for (let round = 1; round <= plan.rounds; round++) {
      for (const { name, size, query, source, inspected, ids, empty } of workloads) {
        for (const variant of round % 2 ? ["baseline", "skipEmpty"] : ["skipEmpty", "baseline"]) {
          phase = `${name} ${variant} round ${round}`;
          const vectorized = inspected > 64 || (empty && variant === "skipEmpty") ? 0 : inspected;
          const params = [workspace, `load-${size}`, source, null, query, plan.k];
          const run = () => sample(pool, queries[variant], params, { inspected, vectorized, ids });
          const warmup = await measure(run, plan.warmupBatches);
          const measured = await measure(run, plan.measuredBatches);
          results.push({ name, size, variant, round, expected: { inspected, vectorized, hits: ids.length }, warmup, measured });
        }
      }
    }
    const passed = !idleErrors && results.every(({ warmup, measured }) =>
      warmup.counts.ok === plan.clients * plan.warmupBatches && measured.counts.ok === plan.clients * plan.measuredBatches);
    return { passed, idleErrors, plan, settings, node: process.version, postgres: version.version,
      image: sandboxDocker("inspect", "--format", "{{.Image}}", container),
      host: { cpu: cpus()[0]?.model, parallelism: availableParallelism(), memoryBytes: totalmem() },
      harnessSha256: digest(await readFile(new URL(import.meta.url))), queriesSha256: digest(JSON.stringify(queries)), results };
  } catch {
    throw new Error(`Bounded lexical benchmark failed during ${phase}.`);
  } finally {
    try { await pool?.end(); } finally { await fixture.close(); }
  }
}

try {
  const report = await benchmark();
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (!report.passed) process.exitCode = 1;
} catch (error) {
  process.stderr.write((error.message.startsWith("Bounded lexical benchmark failed during ") ?
    error.message : "Bounded lexical benchmark cleanup failed.") + "\n");
  process.exitCode = 1;
}
