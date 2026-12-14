import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { availableParallelism, cpus, release, totalmem } from "node:os";
import pg from "pg";
import { createMemoryApp, createReadinessMonitor } from "@lucidllm/memory-server";
import {
  byId, closeServer, createServiceFixture, endpoint, error, listen, request, sandboxDocker, status,
} from "./service-fixture.mjs";

const sizes = [512, 4_096];
const rounds = 3;
const samples = 8;
const warmups = 2;
const pageSize = 100;
const mixed = "bench-mixed";
const live = "bench-live";
const retained = "bench-retained";
const dense = "bench-dense";
const overBound = "bench-over-bound";
const independent = "bench-independent";
const otherWorkspace = "evidence-bench-other-workspace";
const poolSettings = { max: 8, connectionTimeoutMillis: 1_500, statement_timeout: 5_000 };
const currentSample = new AsyncLocalStorage();
let activeSample;

function historySample(index) {
  if (index < 8) {
    return index % 2 === 0
      ? { initial: [independent], current: [mixed, live, dense, overBound] }
      : { initial: [mixed, retained, dense, overBound], current: [independent] };
  }
  if (index <= 100) {
    return index < 100 ? { initial: [dense, overBound] } : { initial: [overBound] };
  }
  // Each measurement gets four disjoint records and its own revocation key.
  const offset = index - 101;
  if (offset < rounds * (samples + warmups) * 4) {
    const target = "bench-apply-" + Math.floor(offset / 4);
    switch (offset % 4) {
      case 0: return { initial: [target], target, action: "delete" };
      case 1: return { initial: [target, independent], target, action: "keep" };
      case 2: return { initial: [target], current: [independent], target, action: "keep" };
      default: return { initial: [target, independent], current: [independent], target, action: "keep" };
    }
  }
  return { initial: [independent], ...(index % 4 === 0 ? { current: [independent] } : {}) };
}

function evidenceRequest(base, key, user_id, path, evidence_ref, fields) {
  return request(base, endpoint + "/evidence/" + path, {
    key, method: "POST", body: { user_id, evidence_ref, ...fields },
  });
}

async function seedRecord(base, key, user, index, candidate) {
  const { initial, current } = candidate;
  const { id, created_at } = status(await request(base, endpoint, {
    key, method: "POST", replay: `evidence-bench-${index}`,
    body: { user_id: user, text: `Synthetic evidence benchmark record ${index}`, evidence_refs: initial },
  }), 201, "Receipt");
  const revision = current ? status(await byId(base, key, user, id, "PATCH", {
    if_revision: id, retain_history: true, evidence_refs: current,
  }), 200, "Memory").revision : id;
  return { id, created_at, current_revision: revision, ...candidate };
}

const idAscending = (a, b) => a.id.localeCompare(b.id, "en");
const newestFirst = (a, b) => b.created_at.localeCompare(a.created_at) || idAscending(b, a);

async function seed(base, { apiKey, workspace, workspaceBKey, database }, size) {
  const user = "evidence-bench-" + size;
  const neighborUser = user + "-neighbor";
  const records = [];
  const fresh = new Map();
  for (let index = 0; index < size; index += 1) {
    const record = await seedRecord(base, apiKey, user, index, historySample(index));
    records.push(record);
    if (record.target) {
      if (!fresh.has(record.target)) fresh.set(record.target, []);
      fresh.get(record.target).push(record);
    }
  }
  const tied = records.slice(0, 8);
  const createdAt = records[0].created_at;
  const reordered = await database.query(`
    UPDATE lucid_memory.memories SET created_at = $4
    WHERE workspace_id = $1 AND user_id = $2 AND id = ANY($3::uuid[])
  `, [workspace, user, tied.map(({ id }) => id), createdAt]);
  assert.equal(reordered.rowCount, tied.length);
  for (const record of tied) record.created_at = createdAt;

  const neighbors = await Promise.all([
    seedRecord(base, apiKey, neighborUser, size, { initial: [mixed], current: [mixed] }),
    seedRecord(base, workspaceBKey, user, size, { initial: [mixed], current: [mixed] }),
  ]);
  return { size, user, neighborUser, records: records.sort(newestFirst), fresh, neighbors };
}

function match(record, reference) {
  const { id, current_revision, initial, current } = record;
  const live = (current ?? initial).includes(reference);
  const retained = current !== undefined && initial.includes(reference);
  return live || retained ? [{ id, current_revision, live, retained }] : [];
}

function previewItems(records, reference) {
  return records.flatMap((record) => match(record, reference).map(({ id, current_revision, live, retained }) => {
    const remaining = (record.current ?? record.initial).filter((item) => item !== reference);
    const deleting = live && remaining.length === 0;
    return {
      id, revision: current_revision, action: deleting ? "delete" : "keep",
      remaining_evidence_refs: remaining,
      retained_removed: Number(deleting ? record.current !== undefined : retained && record.initial.length === 1),
      retained_updated: Number(!deleting && retained && record.initial.length > 1),
    };
  })).sort(idAscending);
}

function api(base, key, user) {
  const call = (path, reference, fields) => evidenceRequest(base, key, user, path, reference, fields);
  return {
    call,
    async lookup(reference, cursor, limit = pageSize) {
      return status(await call("lookup", reference, { limit, cursor }), 200, "EvidenceLookupPage");
    },
    async preview(reference) {
      return status(await call("withdrawal/preview", reference), 200, "EvidenceWithdrawalPreview");
    },
    async apply(reference, approval) {
      return status(await call("withdrawal/apply", reference, approval), 200, "EvidenceWithdrawalReceipt");
    },
  };
}

async function collectPages(client, reference, expectedPages) {
  const pages = [];
  let cursor;
  do {
    assert.ok(pages.length < expectedPages, "Unexpected continuing cursor");
    const page = await client.lookup(reference, cursor);
    pages.push(page);
    cursor = page.next_cursor;
  } while (cursor !== null);
  return pages;
}

function expectedPages(records, reference) {
  const pages = [];
  for (let offset = 0; offset < records.length; offset += pageSize) {
    pages.push(records.slice(offset, offset + pageSize).flatMap((record) => match(record, reference)));
  }
  return pages;
}

function verifyPages(pages, expected) {
  assert.equal(pages.length, expected.length);
  let matches = 0;
  let emptyContinuations = 0;
  for (const [index, page] of pages.entries()) {
    assert.deepEqual(page.items, expected[index]);
    assert.equal(page.next_cursor !== null, index + 1 < pages.length);
    if (page.items.length === 0 && page.next_cursor !== null) emptyContinuations += 1;
    matches += page.items.length;
  }
  return { pages: pages.length, matches, empty_continuations: emptyContinuations };
}

function approvalFor(preview) {
  return { review_token: preview.review_token, items: preview.items.map(({ id, revision }) => ({ id, revision })) };
}

async function controls(client, otherUser, otherTenant, corpus) {
  const first = await client.lookup(mixed);
  assert.deepEqual(first.items, []);
  assert.ok(first.next_cursor);
  const second = await client.lookup(mixed, first.next_cursor);
  assert.deepEqual(second, await client.lookup(mixed, first.next_cursor));
  for (const [boundClient, reference] of [[otherUser, mixed], [otherTenant, mixed], [client, mixed.toUpperCase()]]) {
    error(await boundClient.call("lookup", reference, { cursor: first.next_cursor }), 400, "invalid_cursor");
  }
  for (const [index, neighborClient] of [otherUser, otherTenant].entries()) {
    const record = corpus.neighbors[index];
    assert.deepEqual((await neighborClient.lookup(mixed)).items, match(record, mixed));
    assert.deepEqual((await neighborClient.preview(mixed)).items, previewItems([record], mixed));
  }
  assert.deepEqual((await client.preview(mixed.toUpperCase())).items, []);
  const boundary = await client.preview(dense);
  assert.deepEqual(boundary.items, previewItems(corpus.records, dense));
  assert.equal(boundary.items.length, 100);
  error(await client.call("withdrawal/preview", overBound), 409, "evidence_withdrawal_scope_too_large");
  error(await client.call("withdrawal/apply", overBound, {
    review_token: boundary.review_token, items: [],
  }), 409, "evidence_withdrawal_scope_too_large");
}

function measuredPool(connectionString) {
  const pool = new pg.Pool({ connectionString, ...poolSettings });
  pool.on("connect", (client) => {
    const query = client.query.bind(client);
    client.query = (...args) => {
      const observation = currentSample.getStore();
      if (observation) observation.queries += 1;
      return query(...args);
    };
  });
  return pool;
}

function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (fraction) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
}

async function measure(workload, round, requestsPerSample, prepare) {
  const durations = [];
  let requests = 0;
  const queryCounts = {};
  const outcomes = {};
  let elapsed = 0;
  for (let index = 0; index < samples + warmups; index += 1) {
    const { call, verify } = await prepare(index);
    const observation = { requests: 0, queries: 0 };
    activeSample = observation;
    const started = performance.now();
    let result;
    try {
      result = await call();
    } finally {
      activeSample = undefined;
    }
    const duration = performance.now() - started;
    const counts = verify(result);
    assert.equal(observation.requests, requestsPerSample);
    assert.ok(observation.queries >= observation.requests);
    if (index < warmups) continue;
    durations.push(duration);
    elapsed += duration;
    requests += observation.requests;
    queryCounts[observation.queries] = (queryCounts[observation.queries] ?? 0) + 1;
    for (const [key, value] of Object.entries(counts)) {
      outcomes[key] = (outcomes[key] ?? 0) + value;
    }
  }
  return {
    workload, round, samples: durations.length, elapsed_ms: elapsed,
    ops_per_second: samples * 1_000 / elapsed, latency_ms: distribution(durations),
    total_http_requests: requests, errors: 0,
    sql_calls_per_operation: queryCounts, outcomes,
  };
}

function readWorkloads(client, corpus) {
  const pageCount = Math.ceil(corpus.size / pageSize);
  const traversal = (reference) => {
    const expected = expectedPages(corpus.records, reference);
    return {
      call: () => collectPages(client, reference, pageCount),
      verify: (pages) => verifyPages(pages, expected),
    };
  };
  const checkedPreview = (reference, count) => {
    const expected = previewItems(corpus.records, reference);
    return {
      call: () => client.preview(reference),
      verify: ({ items }) => {
        assert.deepEqual(items, expected);
        assert.equal(items.length, count);
        return { matches: count };
      },
    };
  };
  return [
    ["lookup_empty_first_page", 1, {
      call: () => client.lookup(mixed),
      verify: ({ items, next_cursor }) => {
        assert.deepEqual(items, []);
        assert.ok(next_cursor);
        return { pages: 1, matches: 0, empty_continuations: 1 };
      },
    }],
    ["lookup_live_traversal", pageCount, traversal(live)],
    ["lookup_retained_traversal", pageCount, traversal(retained)],
    ["lookup_mixed_traversal", pageCount, traversal(mixed)],
    ["lookup_dense_traversal", pageCount, traversal(dense)],
    ["withdrawal_preview_sparse", 1, checkedPreview(mixed, 8)],
    ["withdrawal_preview_at_bound", 1, checkedPreview(dense, 100)],
  ];
}

async function writeWorkloads(client, corpus, round, setPhase) {
  const block = [...corpus.fresh.entries()].slice((round - 1) * (samples + warmups), round * (samples + warmups));
  const applied = [];
  setPhase("withdrawal apply");
  const mutations = await measure("withdrawal_apply_fresh", round, 1, async (index) => {
    const [reference, records] = block[index];
    const preview = await client.preview(reference);
    assert.deepEqual(preview.items, previewItems(records, reference));
    const approval = approvalFor(preview);
    const deleted = preview.items.filter(({ action }) => action === "delete").map(({ id }) => id);
    const kept = preview.items.filter(({ action }) => action === "keep").map(({ id }) => id);
    assert.equal(deleted.length, 1);
    assert.equal(kept.length, 3);
    return {
      call: () => client.apply(reference, approval),
      verify: (receipt) => {
        assert.deepEqual(receipt, { deleted_ids: deleted, kept_ids: kept });
        applied.push({ reference, approval, receipt });
        return { deleted: 1, kept: 3 };
      },
    };
  });
  setPhase("withdrawal replay");
  const replays = await measure("withdrawal_apply_replay", round, 1, (index) => {
    const { reference, approval, receipt } = applied[index];
    return {
      call: () => client.apply(reference, approval),
      verify: (replay) => {
        assert.deepEqual(replay, receipt);
        return { replayed_receipts: 1 };
      },
    };
  });
  return [mutations, replays];
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

async function benchmark() {
  const fixture = createServiceFixture();
  let phase = "source provenance";
  let pool;
  let readiness;
  let server;
  try {
    assert.equal(git("status", "--porcelain", "--", "packages", "services", "scripts", "package.json",
      "package-lock.json", "tests/integration/service-fixture.mjs"), "", "Use committed service and fixture sources.");
    const revision = git("rev-parse", "HEAD");
    const tree = git("rev-parse", "HEAD^{tree}");
    const harnessSha256 = createHash("sha256").update(readFileSync(new URL(import.meta.url))).digest("hex");
    phase = "initialize disposable PostgreSQL";
    const environment = await fixture.initialize();
    await fixture.runCommand("migrate", 0, '"status":"ready"');
    const { database, apiKey, workspace, workspaceBKey } = environment;
    const image = sandboxDocker("inspect", "--format", "{{.Image}}", environment.container);
    const { rows: settings } = await database.query(
      "SELECT name, setting, unit FROM pg_settings WHERE name = ANY($1) ORDER BY name",
      [["server_version", "server_encoding", "shared_buffers", "work_mem",
        "effective_cache_size", "random_page_cost", "max_parallel_workers_per_gather", "jit",
        "synchronous_commit", "fsync", "autovacuum"]],
    );
    const { rows: [schema] } = await database.query("SELECT max(version) AS revision FROM lucid_memory.schema_migrations");
    const { rows: [locale] } = await database.query(
      "SELECT datcollate AS collation, datctype AS ctype FROM pg_database WHERE datname = current_database()",
    );
    pool = measuredPool(environment.connectionString);
    const gate = createReadinessMonitor(pool);
    readiness = gate;
    pool.on("error", gate.invalidate);
    await gate.start();
    assert.ok(gate.isReady());
    const app = createMemoryApp({
      pool, readiness: gate, cursorSecret: environment.cursorSecret,
      principals: [{ key: apiKey, workspace }, { key: workspaceBKey, workspace: otherWorkspace }],
    });
    server = createServer((incoming, outgoing) => {
      const sample = activeSample;
      if (sample) sample.requests += 1;
      currentSample.run(sample, () => app(incoming, outgoing));
    });
    const base = `http://127.0.0.1:${await listen(server)}`;
    const corpora = [];
    for (const size of sizes) {
      phase = `fixture seed at ${size} records`;
      corpora.push(await seed(base, environment, size));
    }
    for (const table of ["memories", "memory_revisions", "evidence_withdrawals", "withdrawal_audit_events"]) {
      await database.query(`VACUUM ANALYZE lucid_memory.${table}`);
    }
    const results = [];
    const fixtureCounts = [];
    for (const corpus of corpora) {
      const { size, user, neighborUser, records, fresh } = corpus;
      const client = api(base, apiKey, user);
      const otherUser = api(base, apiKey, neighborUser);
      const otherTenant = api(base, workspaceBKey, user);
      phase = `scope and limit controls at ${size} records`;
      await controls(client, otherUser, otherTenant, corpus);
      const workloads = readWorkloads(client, corpus);
      const scopedResults = [];
      for (const [workload, requests, run] of workloads) {
        for (let round = 1; round <= rounds; round += 1) {
          phase = `${workload} at ${size} records, round ${round}`;
          scopedResults.push(await measure(workload, round, requests, () => run));
        }
      }
      for (let round = 1; round <= rounds; round += 1) {
        scopedResults.push(...await writeWorkloads(client, corpus, round, (step) => {
          phase = `${step} at ${size} records, round ${round}`;
        }));
      }

      phase = `post-withdrawal controls at ${size} records`;
      const [withdrawn] = fresh.keys();
      const remaining = records.filter((record) => record.action !== "delete").map((record) =>
        record.target === withdrawn ? { ...record, initial: [independent], current: [independent] } : record);
      const expected = expectedPages(remaining, withdrawn);
      assert.equal(verifyPages(await collectPages(client, withdrawn, expected.length), expected).matches, 0);
      assert.deepEqual((await client.preview(withdrawn)).items, []);
      await controls(client, otherUser, otherTenant, corpus);
      const { rows: [effects] } = await database.query(`
        SELECT (SELECT count(*)::int FROM lucid_memory.evidence_withdrawals
          WHERE workspace_id = $1 AND user_id = $2) AS receipts,
          (SELECT count(*)::int FROM lucid_memory.withdrawal_audit_events
          WHERE workspace_id = $1 AND user_id = $2 AND operation = 'evidence.withdrawn') AS audit_events
      `, [workspace, user]);
      assert.deepEqual(effects, { receipts: fresh.size, audit_events: fresh.size });
      fixtureCounts.push({
        scoped_live_before_apply: size, scoped_retained_before_apply: records.filter(({ current }) => current).length,
        scope_controls: {
          live_matches: 4, retained_only_matches: 4, tied_matches: 8, preview_bound: 100, rejected_scope_matches: 101,
        },
        committed_withdrawals_including_warmups: effects.receipts, withdrawal_audit_events: effects.audit_events,
        post_apply_lookup_matches: 0,
      });
      results.push(...scopedResults.map((result) => ({ initial_scope_size: size, ...result })));
    }
    return {
      format: 1, revision, tree, harness_sha256: harnessSha256, recorded_utc: new Date().toISOString(),
      host: {
        node: process.version, platform: process.platform, arch: process.arch, kernel: release(),
        cpu: cpus()[0]?.model, logical_cpus: cpus().length, available_parallelism: availableParallelism(),
        memory_bytes: totalmem(), constrained_memory_bytes: process.constrainedMemory(),
      },
      postgres: { image, settings, locale, schema_revision: schema.revision }, pool: poolSettings,
      plan: { page_size: pageSize, scope_sizes: sizes, clients: 1, rounds, samples_per_round: samples, warmups_per_round: warmups },
      fixture: fixtureCounts, results,
    };
  } catch (cause) {
    throw new Error(`Evidence benchmark failed during ${phase} (${cause?.name ?? "Error"}).`);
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
  process.stdout.write(JSON.stringify(await benchmark(), null, 2) + "\n");
} catch (failure) {
  process.stderr.write((/^Evidence benchmark failed during /.test(failure?.message) ? failure.message :
    "Evidence benchmark setup or cleanup failed. Confirm the disposable Docker socket is accessible.") + "\n");
  process.exitCode = 1;
}
