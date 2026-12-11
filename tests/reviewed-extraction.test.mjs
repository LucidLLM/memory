import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runReviewedExtraction } from "../examples/plain/dist/reviewed-extraction.js";

const launcher = fileURLToPath(new URL("../examples/plain/dist/reviewed-extraction.js", import.meta.url));
const id = "34e7b109-7c67-4685-aec4-575a28d43ab7";
const requestId = "aace788a-23ec-41ba-a684-dee69bb71ca9";
const date = "2026-01-02T03:04:05.000Z";
const memory = "/v1/memories";
const apiKey = "synthetic-extraction-key";
const reviewToken = "a".repeat(64);
const staleMode = ["--withdraw-before-approval"];

async function runCli(args, env, input = "APPROVE\n") {
  const child = spawn(process.execPath, [launcher, ...args], {
    env: { ...env, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
    timeout: 10_000,
  });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { err += chunk; });
  const closed = once(child, "close");
  child.stdin.end(input);
  const [exit, signal] = await closed;
  assert.equal(signal, null);
  return { exit, out, err };
}

async function fixture(t) {
  const calls = [];
  const responses = [];
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const chunk of request) parts.push(chunk);
    calls.push({ method: request.method, url: request.url, key: request.headers["idempotency-key"],
      authorization: request.headers.authorization, body: parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null });
    const [status, body] = responses.shift() ?? [500, { error: { code: "internal_error", message: "Unexpected request" } }];
    response.writeHead(status, { "Content-Type": "application/json", "X-Request-Id": requestId });
    response.end(JSON.stringify(typeof body === "function" ? body(calls[0].body) : body));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  return { calls, responses, env: { MEMORY_BASE_URL: `http://127.0.0.1:${server.address().port}`, MEMORY_API_KEY: apiKey } };
}

function successful(result) {
  assert.equal(result.exit, 0);
  assert.equal(result.err, "");
  const [preview, prompt, status] = result.out.trimEnd().split("\n");
  return { preview: JSON.parse(preview), prompt, status: JSON.parse(status) };
}

async function run(args, env, input = "APPROVE\n") {
  let output = "";
  const terminal = new Writable({ write(chunk, _encoding, callback) {
    output += chunk.toString();
    callback();
  } });
  const status = await runReviewedExtraction(args, env, Readable.from([input]), terminal);
  const [preview, prompt] = output.trimEnd().split("\n");
  return { preview: JSON.parse(preview), prompt, status };
}

test("extraction cancels on nonexact approval or EOF without calling the service", async (t) => {
  const { calls, env } = await fixture(t);
  for (const input of ["APPROVE \n", ""]) {
    const { preview, prompt, status } = await run(staleMode, env, input);
    assert.match(prompt, /withdraw this synthetic source and then try to save/);
    assert.deepEqual(status, { event: "cancelled", proposal_id: preview.metadata.extraction.proposal_id });
  }
  assert.deepEqual(calls, []);
});

test("approved extraction saves the exact reviewed input and replays its receipt", async (t) => {
  const { calls, responses, env } = await fixture(t);
  const receipt = { id, created_at: date };
  responses.push([201, receipt], [201, receipt], [200, ({ user_id, text, metadata, evidence_refs }) => (
    { id, revision: id, user_id, text, metadata, evidence_refs, created_at: date, updated_at: date }
  )]);
  const { preview, status } = await run([], env);
  const { user_id, text, metadata, evidenceRefs, source } = preview;
  const { proposal_id, model, model_version, prompt_version, prompt_sha256 } = metadata.extraction;
  const prompt = "Return the meeting decision without the Decision: prefix. Preserve its wording.";
  assert.equal(preview.event, "proposal");
  assert.equal(model, "synthetic-meeting-extractor");
  assert.equal(model_version, "1");
  assert.equal(prompt_version, "1");
  assert.equal(prompt_sha256, createHash("sha256").update(prompt, "utf8").digest("hex"));
  assert.equal(source.text, `Decision: ${text}`);
  assert.deepEqual(evidenceRefs, [source.id]);
  assert.deepEqual(status, { event: "saved", proposal_id, memory_id: id });
  assert.deepEqual(calls, [
    { method: "POST", url: memory, key: proposal_id, authorization: `Bearer ${apiKey}`,
      body: { user_id, text, metadata, evidence_refs: evidenceRefs } },
    calls[0],
    { method: "GET", url: `${memory}/${id}?user_id=${user_id}`, key: undefined, authorization: `Bearer ${apiKey}`, body: null },
  ]);
  assert.deepEqual(responses, []);
});

test("stale extraction confirms an empty withdrawal before attempting the reviewed save", async (t) => {
  const { calls, responses, env } = await fixture(t);
  responses.push([200, { items: [], review_token: reviewToken }], [200, { deleted_ids: [], kept_ids: [] }],
    [409, { error: { code: "evidence_revoked", message: "Reviewed source was withdrawn", request_id: requestId } }],
    [200, { items: [], next_cursor: null }]);
  const { preview, status } = await run(staleMode, env);
  const { user_id, source, text, metadata, evidenceRefs } = preview;
  const { proposal_id } = metadata.extraction;
  assert.deepEqual(status, { event: "blocked", proposal_id, reason: "evidence_revoked" });
  assert.deepEqual(calls.map(({ method, url, body, key }) => [method, url, body, key]), [
    ["POST", `${memory}/evidence/withdrawal/preview`, { user_id, evidence_ref: source.id }, undefined],
    ["POST", `${memory}/evidence/withdrawal/apply`, { user_id, evidence_ref: source.id, items: [], review_token: reviewToken }, undefined],
    ["POST", memory, { user_id, text, metadata, evidence_refs: evidenceRefs }, proposal_id],
    ["GET", `${memory}?user_id=${user_id}`, null, undefined],
  ]);
  assert.deepEqual(responses, []);
});

test("stale extraction rejects a conflicting write with a different error code", async (t) => {
  const { calls, responses, env } = await fixture(t);
  responses.push([200, { items: [], review_token: reviewToken }], [200, { deleted_ids: [], kept_ids: [] }],
    [409, { error: { code: "idempotency_conflict", message: "Wrong write conflict", request_id: requestId } }]);
  await assert.rejects(run(staleMode, env), (error) => (
    error.code === "ERR_ASSERTION" && error.actual?.code === "idempotency_conflict"
  ));
  assert.equal(calls.length, 3);
  assert.deepEqual(responses, []);
});

test("extraction reports configuration and service failures without leaking upstream details", async (t) => {
  const { calls, env, responses } = await fixture(t);
  for (const [args, inputEnv, expected] of [
    [[], { MEMORY_BASE_URL: env.MEMORY_BASE_URL }, "Set MEMORY_BASE_URL and MEMORY_API_KEY for the disposable service."],
    [[], { MEMORY_API_KEY: env.MEMORY_API_KEY }, "Set MEMORY_BASE_URL and MEMORY_API_KEY for the disposable service."],
    [["--invalid"], env, "Example failed."],
  ]) {
    await assert.rejects(run(args, inputEnv, ""), { message: args.length ? "Invalid example argument." : expected });
    const result = await runCli(args, inputEnv, "");
    assert.equal(result.exit, 1);
    assert.equal(result.out, "");
    assert.deepEqual(JSON.parse(result.err), { error: expected });
  }
  assert.deepEqual(calls, []);

  responses.push([403, { error: { code: "forbidden", message: "Private upstream detail", request_id: requestId } }]);
  const failure = await runCli([], env);
  assert.equal(failure.exit, 1);
  assert.deepEqual(JSON.parse(failure.err), { error: "forbidden", request_id: requestId });
  assert.equal(calls.length, 1);
});

test("compiled extraction command prints its cancellation result on EOF", async (t) => {
  const { calls, env } = await fixture(t);
  const { preview, status } = successful(await runCli([], env, ""));
  assert.deepEqual(status, { event: "cancelled", proposal_id: preview.metadata.extraction.proposal_id });
  assert.deepEqual(calls, []);
});
