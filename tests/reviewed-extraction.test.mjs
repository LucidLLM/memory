import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const sealKey = "f9".repeat(32);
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
    if (status === "disconnect") {
      response.destroy();
      return;
    }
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

async function invoke(args, env, input = "APPROVE\n") {
  let output = "";
  const terminal = new Writable({ write(chunk, _encoding, callback) {
    output += chunk.toString();
    callback();
  } });
  const status = await runReviewedExtraction(args, env, Readable.from([input]), terminal);
  return { status, output };
}

async function run(args, env, input = "APPROVE\n") {
  const { status, output } = await invoke(args, env, input);
  const [preview, prompt] = output.trimEnd().split("\n");
  return { preview: JSON.parse(preview), prompt, status };
}

test("offline evaluation reports exact labeled results without contacting a configured service", async (t) => {
  const { calls, env } = await fixture(t);
  const prompt = "Return the meeting decision without the Decision: prefix. Preserve its wording.";
  const expected = {
    event: "evaluation", corpus_version: "1", case_count: 7,
    model: "synthetic-meeting-extractor", model_version: "1", prompt_version: "1",
    prompt_sha256: createHash("sha256").update(prompt, "utf8").digest("hex"),
    true_positives: 2, false_positives: 2, false_negatives: 2, true_negatives: 2,
    precision: 0.5, recall: 0.5,
  };
  const result = await runCli(["--evaluate"], {}, "");
  assert.deepEqual(result, { exit: 0, out: JSON.stringify(expected) + "\n", err: "" });
  assert.deepEqual(await runCli(["--evaluate"], env), result);
  assert.deepEqual(await invoke(["--evaluate"], {}, ""), { status: expected, output: "" });
  assert.deepEqual(calls, []);
});

test("offline evaluation rejects trailing arguments before accessing the service", async (t) => {
  const { calls, env } = await fixture(t);
  for (const args of [["--evaluate", "file.json"], ["--evaluate", "--withdraw-before-approval"]]) {
    const result = await runCli(args, env);
    assert.equal(result.exit, 1);
    assert.equal(result.out, "");
    assert.deepEqual(JSON.parse(result.err), { error: "Example failed." });
  }
  assert.deepEqual(calls, []);
});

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

const model = "local/extraction:synthetic";
const modelDigest = "c1".repeat(32);
const modelText = "Send a written agenda before each meeting.";
const tags = { models: [{ name: model, digest: modelDigest }] };

function generation(text = modelText) {
  return { model, done: true, done_reason: "stop", response: JSON.stringify({ text }) };
}

async function ollamaFixture(t) {
  const provider = await fixture(t);
  const service = await fixture(t);
  return { provider, service, env: {
    ...service.env,
    MEMORY_OLLAMA_BASE_URL: provider.env.MEMORY_BASE_URL,
    MEMORY_OLLAMA_MODEL: model,
    MEMORY_OLLAMA_MODEL_DIGEST: modelDigest,
  } };
}

test("Ollama evaluation scores unfiltered text on the fixed corpus and emits only aggregate provenance", async (t) => {
  const { provider, service, env } = await ollamaFixture(t);
  const notes = [
    "Decision: Send a written agenda before each meeting.",
    "Decision: Post a meeting recap every Friday.",
    "Should we publish a weekly recap?",
    "Decision: ",
    "Decision: Move the workshop to June. This decision was retracted.",
    "Agreed: Keep the workshop on Wednesdays.",
    "Decision: Send a reminder on Tuesday. (Jordan took the minutes.)",
  ];
  const answers = [
    modelText, "Post a recap weekly.", "Fabricated recap decision.", null, null,
    "Keep the workshop on Wednesdays.", "Send a reminder on Tuesday.",
  ];
  for (const answer of answers) provider.responses.push([200, tags], [200, generation(answer)], [200, tags]);

  const result = await runCli(["--evaluate-ollama"], env);
  const posts = provider.calls.filter(({ method }) => method === "POST");
  const system = posts[0]?.body.system;
  assert.equal(typeof system, "string");
  assert.deepEqual(provider.calls.map(({ method, url }) => [method, url]), notes.flatMap(() => [
    ["GET", "/api/tags"], ["POST", "/api/generate"], ["GET", "/api/tags"],
  ]));
  assert.ok(provider.calls.every(({ authorization, key }) => authorization === undefined && key === undefined));
  assert.deepEqual(posts.map(({ body }) => body), notes.map((prompt) => ({
    model, system, prompt, stream: false,
    format: { type: "object", properties: { text: { type: ["string", "null"], maxLength: 512 } },
      required: ["text"], additionalProperties: false },
    options: { temperature: 0, num_predict: 256 },
  })));
  assert.deepEqual(result, { exit: 0, err: "", out: JSON.stringify({
    event: "evaluation", corpus_version: "1", case_count: 7,
    model, model_version: modelDigest, prompt_version: "1",
    prompt_sha256: createHash("sha256").update(system, "utf8").digest("hex"),
    true_positives: 3, false_positives: 2, false_negatives: 1, true_negatives: 2,
    precision: 0.6, recall: 0.75,
  }) + "\n" });
  assert.deepEqual(provider.responses, []);
  assert.deepEqual(service.calls, []);
});

test("Ollama evaluation needs only provider configuration and handles all abstentions", async (t) => {
  const { provider, env } = await ollamaFixture(t);
  const { MEMORY_BASE_URL, MEMORY_API_KEY, ...providerEnv } = env;
  for (let i = 0; i < 7; i++) provider.responses.push([200, tags], [200, generation(null)], [200, tags]);
  const { status, output } = await invoke(["--evaluate-ollama"], providerEnv, "");
  assert.equal(output, "");
  assert.deepEqual(
    [status.true_positives, status.false_positives, status.false_negatives, status.true_negatives,
      status.precision, status.recall],
    [0, 0, 4, 3, null, 0],
  );
  assert.deepEqual(provider.responses, []);
});

test("Ollama evaluation fails as a whole on invalid output or manifest drift", async (t) => {
  const { provider, service, env } = await ollamaFixture(t);
  for (const invalid of [
    [[200, generation(" ".repeat(3))]],
    [[200, { ...generation(), response: "private malformed provider output" }]],
    [[200, generation()], [200, { models: [{ name: model, digest: "ff".repeat(32) }] }]],
  ]) {
    provider.responses.push([200, tags], [200, generation()], [200, tags], [200, tags], ...invalid);
    assert.deepEqual(await runCli(["--evaluate-ollama"], env), {
      exit: 1, out: "", err: '{"error":"Example failed."}\n',
    });
    assert.deepEqual(provider.responses, []);
  }
  for (const args of [
    ["--evaluate-ollama", "--ollama"], ["--evaluate-ollama", "proposal.json"],
  ]) {
    await assert.rejects(invoke(args, env), { message: "Invalid example argument." });
  }
  assert.deepEqual(service.calls, []);
});

test("opt-in Ollama saves the exact approved evidence and provenance using the public SDK", async (t) => {
  const { provider, service, env } = await ollamaFixture(t);
  provider.responses.push([200, tags], [200, generation()], [200, tags]);
  const receipt = { id, created_at: date };
  service.responses.push([201, receipt], [201, receipt], [200, ({ user_id, text, metadata, evidence_refs }) => (
    { id, revision: id, user_id, text, metadata, evidence_refs, created_at: date, updated_at: date }
  )]);

  const { preview, status } = successful(await runCli(["--ollama"], env));
  const { source, user_id, text, metadata, evidenceRefs } = preview;
  const { proposal_id } = metadata.extraction;
  assert.equal(text, modelText);
  assert.deepEqual(evidenceRefs, [source.id]);
  assert.deepEqual(provider.calls.map(({ method, url }) => [method, url]), [
    ["GET", "/api/tags"], ["POST", "/api/generate"], ["GET", "/api/tags"],
  ]);
  assert.ok(provider.calls.every(({ authorization, key }) => authorization === undefined && key === undefined));
  const { system, ...request } = provider.calls[1].body;
  assert.deepEqual(request, {
    model, prompt: source.text, stream: false,
    format: { type: "object", properties: { text: { type: ["string", "null"], maxLength: 512 } },
      required: ["text"], additionalProperties: false },
    options: { temperature: 0, num_predict: 256 },
  });
  assert.equal(typeof system, "string");
  assert.deepEqual(metadata.extraction, {
    model, model_version: modelDigest, prompt_version: "1",
    prompt_sha256: createHash("sha256").update(system, "utf8").digest("hex"), proposal_id,
  });
  assert.deepEqual(status, { event: "saved", proposal_id, memory_id: id });
  assert.deepEqual(service.calls.slice(0, 2), Array.from({ length: 2 }, () => ({
    method: "POST", url: memory, key: proposal_id, authorization: `Bearer ${apiKey}`,
    body: { user_id, text, metadata, evidence_refs: evidenceRefs },
  })));
  assert.equal(service.calls[2].url, `${memory}/${id}?user_id=${user_id}`);
});

test("local model extraction can abstain or await approval without contacting Memory", async (t) => {
  const { provider, service, env } = await ollamaFixture(t);
  const { preview: fixturePreview } = await run([], env, "");
  assert.equal(fixturePreview.metadata.extraction.model, "synthetic-meeting-extractor");
  assert.equal((await invoke(["--evaluate"], env)).status.event, "evaluation");
  const directory = await mkdtemp(join(tmpdir(), "reviewed-extraction-ollama-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "proposal.json");
  const checkpointEnv = { ...env, MEMORY_EXTRACTION_SCOPE_KEY: sealKey };
  assert.equal((await invoke(["--prepare", path], checkpointEnv)).status.event, "prepared");
  assert.equal((await run(["--resume", path], checkpointEnv, "")).status.event, "cancelled");
  assert.deepEqual(provider.calls, []);

  provider.responses.push([200, tags], [200, generation(null)], [200, tags]);
  assert.deepEqual(await invoke(["--ollama"], env), {
    status: { event: "no_proposal" }, output: "",
  });
  provider.responses.push([200, tags], [200, generation()], [200, tags]);
  const { preview, status } = await run(["--ollama"], env, "APPROVE \n");
  assert.deepEqual(status, { event: "cancelled", proposal_id: preview.metadata.extraction.proposal_id });
  assert.equal(provider.calls.length, 6);
  assert.deepEqual(service.calls, []);
});

test("withdrawal blocks the exact reviewed Ollama proposal", async (t) => {
  const { provider, service, env } = await ollamaFixture(t);
  provider.responses.push([200, tags], [200, generation()], [200, tags]);
  service.responses.push([200, { items: [], review_token: reviewToken }], [200, { deleted_ids: [], kept_ids: [] }],
    [409, { error: { code: "evidence_revoked", message: "Withdrawn", request_id: requestId } }],
    [200, { items: [], next_cursor: null }]);
  const { preview, status } = await run([...staleMode, "--ollama"], env);
  const { source, user_id, text, metadata, evidenceRefs } = preview;
  const { proposal_id } = metadata.extraction;
  assert.deepEqual(status, { event: "blocked", proposal_id, reason: "evidence_revoked" });
  assert.deepEqual(service.calls.map(({ method, url, body, key }) => [method, url, body, key]), [
    ["POST", `${memory}/evidence/withdrawal/preview`, { user_id, evidence_ref: source.id }, undefined],
    ["POST", `${memory}/evidence/withdrawal/apply`, { user_id, evidence_ref: source.id, items: [], review_token: reviewToken }, undefined],
    ["POST", memory, { user_id, text, metadata, evidence_refs: evidenceRefs }, proposal_id],
    ["GET", `${memory}?user_id=${user_id}`, null, undefined],
  ]);
  assert.equal(provider.calls.length, 3);
});

test("Ollama configuration and mode validation prevents unintended provider calls", async (t) => {
  const { provider, service, env } = await ollamaFixture(t);
  for (const args of [
    ["--ollama", "--prepare", "proposal.json"], ["--prepare", "--ollama"], ["--resume", "--ollama"],
    ["--ollama", "--evaluate"], ["--ollama", "--ollama"],
  ]) {
    await assert.rejects(invoke(args, env), { message: "Invalid example argument." });
  }
  await assert.rejects(invoke(["--ollama"], service.env), /Set MEMORY_OLLAMA_MODEL /);
  for (const [key, value] of [
    ["MEMORY_OLLAMA_BASE_URL", "http://127.1:11434"],
    ["MEMORY_OLLAMA_BASE_URL", "http://127.0.0.1:11434/api"],
    ["MEMORY_OLLAMA_BASE_URL", "https://127.0.0.1:11434"],
    ["MEMORY_OLLAMA_MODEL", ""],
    ["MEMORY_OLLAMA_MODEL", "untagged"],
    ["MEMORY_OLLAMA_MODEL", `${"x".repeat(129)}:tag`],
    ["MEMORY_OLLAMA_MODEL_DIGEST", undefined],
    ["MEMORY_OLLAMA_MODEL_DIGEST", ""],
    ["MEMORY_OLLAMA_MODEL_DIGEST", "bad-digest"],
    ["MEMORY_OLLAMA_MODEL_DIGEST", "z".repeat(64)],
  ]) {
    await assert.rejects(invoke(["--ollama"], { ...env, [key]: value }), new RegExp("Set " + key + " "));
  }
  assert.deepEqual(provider.calls, []);
  assert.deepEqual(service.calls, []);
});

test("invalid or drifting Ollama replies fail without service calls or upstream details", async (t) => {
  const { provider, service, env } = await ollamaFixture(t);
  const unavailable = { models: [null, { name: "different:tag", digest: modelDigest }] };
  const drifted = { models: [{ name: model, digest: "ff".repeat(32) }] };
  for (const replies of [
    [[302, { hidden: "provider details" }]],
    [[200, { hidden: "provider details".repeat(5000) }]],
    [[200, null]], [[200, unavailable]],
    [[200, { models: [tags.models[0], tags.models[0]] }]],
    [[200, drifted]],
    ...[
      null,
      { ...generation(), model: "wrong:tag" },
      { ...generation(), done: false },
      { ...generation(), done_reason: "length" },
      { ...generation(), response: {} },
      { ...generation(), response: "broken JSON" },
      { ...generation(), response: "null" },
      { ...generation(), response: '{"evidence":"forged"}' },
      { ...generation(), response: '{"text":"Send","evidence":"forged"}' },
      generation(42), generation(""), generation("x".repeat(513)),
      generation(" Send"), generation("Decision: Send"), generation("Send"), generation("Unsupported fact."),
    ].map((result) => [[200, tags], [200, result]]),
    [[200, tags], [200, generation()], [200, drifted]],
  ]) {
    provider.responses.push(...replies);
    await assert.rejects(invoke(["--ollama"], env));
    assert.deepEqual(provider.responses, []);
  }

  provider.responses.push([503, { hidden: "private upstream provider detail" }]);
  const result = await runCli(["--ollama"], env);
  assert.deepEqual(result, { exit: 1, out: "", err: '{"error":"Example failed."}\n' });
  assert.deepEqual(provider.responses, []);
  assert.deepEqual(service.calls, []);
});

async function checkpointFixture(t) {
  const service = await fixture(t);
  const directory = await mkdtemp(join(tmpdir(), "reviewed-extraction-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "proposal.json");
  const env = { ...service.env, MEMORY_EXTRACTION_SCOPE_KEY: sealKey };
  const prepared = await runCli(["--prepare", path], env, "");
  assert.equal(prepared.exit, 0);
  assert.equal(prepared.err, "");
  return { ...service, env, path, directory, prepared: JSON.parse(prepared.out) };
}

test("a fresh process reviews and replays the immutable proposal after an ambiguous response", async (t) => {
  const { env, path, directory, prepared, calls, responses } = await checkpointFixture(t);
  const checkpoint = await readFile(path, "utf8");
  const { version, proposal, seal } = JSON.parse(checkpoint);
  assert.equal(version, 1);
  assert.equal(seal, createHmac("sha256", Buffer.from(sealKey, "hex"))
    .update(JSON.stringify(["lucidllm:reviewed-extraction:v1", env.MEMORY_BASE_URL, apiKey, proposal]))
    .digest("hex"));
  const { userId, text, metadata, evidenceRefs, source } = proposal;
  const { proposal_id } = metadata.extraction;
  assert.deepEqual(prepared, { event: "prepared", proposal_id });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(checkpoint.includes(apiKey), false);
  assert.equal(checkpoint.includes(sealKey), false);
  assert.equal((await runCli(["--prepare", path], env, "")).exit, 1);
  assert.equal(await readFile(path, "utf8"), checkpoint);
  await assert.rejects(invoke(["--prepare", path], env, ""), { code: "EEXIST" });
  const directPath = join(directory, "direct.json");
  const direct = await invoke(["--prepare", directPath], env, "");
  assert.equal(direct.status.event, "prepared");
  assert.equal(direct.output, "");

  const resume = ["--resume", path];
  const cancelled = successful(await runCli(resume, env, "APPROVE \n"));
  assert.deepEqual(cancelled.preview, { event: "proposal", user_id: userId, text, metadata, evidenceRefs, source });
  assert.deepEqual(cancelled.status, { event: "cancelled", proposal_id });
  assert.deepEqual(await run(resume, env, ""), cancelled);
  assert.deepEqual(calls, []);

  const receipt = { id, created_at: date };
  responses.push(["disconnect"], [201, receipt], [201, receipt], [201, receipt]);
  const ambiguous = await runCli(resume, env);
  assert.equal(ambiguous.exit, 1);
  assert.deepEqual(JSON.parse(ambiguous.err), { error: "network" });
  for (const _ of [1, 2]) {
    const result = successful(await runCli(resume, env));
    assert.deepEqual(result.preview, cancelled.preview);
    assert.deepEqual(result.status, { event: "saved", proposal_id, memory_id: id, created_at: date });
  }
  assert.deepEqual(await run(resume, env), {
    ...cancelled, status: { event: "saved", proposal_id, memory_id: id, created_at: date },
  });
  const write = {
    method: "POST", url: memory, key: proposal_id, authorization: `Bearer ${apiKey}`,
    body: { user_id: userId, text, metadata, evidence_refs: evidenceRefs },
  };
  assert.deepEqual(calls, [write, write, write, write]);
  assert.deepEqual(responses, []);
  assert.equal(await readFile(path, "utf8"), checkpoint);
});

test("invalid or differently scoped checkpoints fail before preview and HTTP", async (t) => {
  const { env, path, directory, calls } = await checkpointFixture(t);
  const checkpoint = await readFile(path, "utf8");
  const original = JSON.parse(checkpoint);
  const invalid = [
    JSON.stringify({ ...original, version: 2 }),
    JSON.stringify({ ...original, version: 3 }),
    JSON.stringify({ ...original, seal: "x".repeat(64) }),
    JSON.stringify({ ...original, seal: "a".repeat(62) }),
    JSON.stringify({ ...original, unexpected: true }),
    JSON.stringify({ ...original, proposal: null }),
    JSON.stringify({ ...original, proposal: { ...original.proposal, text: "Unreviewed" } }),
    "x".repeat(4097),
    "{",
  ];
  async function expectClosed(args, credentials = env, expected = "Example failed.") {
    const emitted = [];
    const terminal = new Writable({ write(chunk, _encoding, callback) {
      emitted.push(chunk.toString());
      callback();
    } });
    await assert.rejects(runReviewedExtraction(args, credentials, Readable.from(["APPROVE\n"]), terminal));
    assert.deepEqual(emitted, []);
    const result = await runCli(args, credentials);
    assert.equal(result.exit, 1);
    assert.equal(result.out, "");
    assert.deepEqual(JSON.parse(result.err), { error: expected });
  }
  for (const content of invalid) {
    await writeFile(path, content);
    await expectClosed(["--resume", path]);
  }

  const mismatchedScope = [
    { MEMORY_BASE_URL: `${env.MEMORY_BASE_URL}/` },
    { MEMORY_API_KEY: "wrong-key-in-another-workspace" },
    { MEMORY_EXTRACTION_SCOPE_KEY: "ab".repeat(32) },
  ];
  await writeFile(path, checkpoint);
  for (const diff of mismatchedScope) await expectClosed(["--resume", path], { ...env, ...diff });
  for (const key of [undefined, "ab", "zz".repeat(32)]) {
    await expectClosed(["--resume", path], { ...env, MEMORY_EXTRACTION_SCOPE_KEY: key },
      "Set MEMORY_EXTRACTION_SCOPE_KEY to 64 lowercase hex characters.");
  }

  const alias = join(directory, "link.json");
  await symlink(path, alias);
  await expectClosed(["--resume", alias]);
  await expectClosed(["--resume", directory]);
  await chmod(path, 0o644);
  await expectClosed(["--resume", path]);

  // A valid seal does not make a malformed payload a fixture proposal.
  await chmod(path, 0o600);
  for (const edit of [{ userId: "unknown-user" }, { text: "Different fixture text" }]) {
    const proposal = { ...original.proposal, ...edit };
    const seal = createHmac("sha256", Buffer.from(sealKey, "hex"))
      .update(JSON.stringify(["lucidllm:reviewed-extraction:v1", env.MEMORY_BASE_URL, apiKey, proposal]))
      .digest("hex");
    await writeFile(path, JSON.stringify({ version: 1, proposal, seal }));
    await expectClosed(["--resume", path]);
  }
  assert.deepEqual(calls, []);
});

test("resume reports a withdrawn source and preserves unrelated errors", async (t) => {
  const { env, path, prepared, calls, responses } = await checkpointFixture(t);
  const revoked = [409, { error: { code: "evidence_revoked", message: "Withdrawn source", request_id: requestId } }];
  const conflict = [409, { error: { code: "idempotency_conflict", message: "Different request", request_id: requestId } }];
  responses.push(revoked, conflict, revoked, conflict);
  const blocked = successful(await runCli(["--resume", path], env));
  assert.deepEqual(blocked.status, { event: "blocked", proposal_id: prepared.proposal_id, reason: "evidence_revoked" });
  const failure = await runCli(["--resume", path], env);
  assert.equal(failure.exit, 1);
  assert.deepEqual(JSON.parse(failure.err), { error: "idempotency_conflict", request_id: requestId });
  assert.deepEqual(await run(["--resume", path], env), blocked);
  await assert.rejects(run(["--resume", path], env), { status: 409, code: "idempotency_conflict" });
  assert.deepEqual(calls, Array(4).fill(calls[0]));
  assert.deepEqual(responses, []);
});

test("Ollama preparation only checkpoints a supported proposal and resumes without provider configuration", async (t) => {
  const { provider, service, env } = await ollamaFixture(t);
  const directory = await mkdtemp(join(tmpdir(), "reviewed-extraction-provider-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "proposal.json");
  const resumeEnv = { ...service.env, MEMORY_EXTRACTION_SCOPE_KEY: sealKey };
  const prepareEnv = { ...env, MEMORY_EXTRACTION_SCOPE_KEY: sealKey };
  const prepare = ["--prepare-ollama", path];
  const resume = ["--resume", path];

  provider.responses.push([200, tags], [200, generation(null)], [200, tags]);
  assert.deepEqual(await invoke(prepare, prepareEnv), { status: { event: "no_proposal" }, output: "" });
  await assert.rejects(readFile(path), { code: "ENOENT" });
  provider.responses.push([200, tags], [200, generation("Unsupported fact.")]);
  assert.deepEqual(await runCli(prepare, prepareEnv), { exit: 1, out: "", err: '{"error":"Example failed."}\n' });
  await assert.rejects(readFile(path), { code: "ENOENT" });

  provider.responses.push([200, tags], [200, generation()], [200, tags]);
  const prepared = await runCli(prepare, prepareEnv);
  const original = await readFile(path, "utf8");
  const { version, proposal } = JSON.parse(original);
  const { userId, source, text, metadata, evidenceRefs } = proposal;
  const { proposal_id } = metadata.extraction;
  assert.equal(version, 2);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(original.includes(apiKey) || original.includes(sealKey), false);
  assert.equal(text, modelText);
  assert.deepEqual(evidenceRefs, [source.id]);
  const providerPrompt = provider.calls.find(({ url }) => url === "/api/generate").body.system;
  assert.deepEqual(metadata.extraction, {
    proposal_id, model, model_version: modelDigest, prompt_version: "1",
    prompt_sha256: createHash("sha256").update(providerPrompt, "utf8").digest("hex"),
  });
  assert.deepEqual(prepared, { exit: 0, out: JSON.stringify({ event: "prepared", proposal_id }) + "\n", err: "" });
  provider.responses.push([200, tags], [200, generation()], [200, tags]);
  assert.equal((await runCli(prepare, prepareEnv)).exit, 1);
  assert.equal(await readFile(path, "utf8"), original);
  assert.deepEqual(service.calls, []);

  const providerCalls = provider.calls.length;
  const preview = { event: "proposal", user_id: userId, source, text, metadata, evidenceRefs };
  const cancelled = successful(await runCli(resume, resumeEnv, ""));
  assert.deepEqual(cancelled.preview, preview);
  assert.deepEqual(cancelled.status, { event: "cancelled", proposal_id });
  assert.deepEqual(service.calls, []);

  const receipt = [201, { id, created_at: date }];
  service.responses.push(["disconnect"], receipt, receipt, receipt);
  const ambiguous = await runCli(resume, resumeEnv);
  assert.equal(ambiguous.exit, 1);
  assert.deepEqual(JSON.parse(ambiguous.err), { error: "network" });
  const savedStatus = { event: "saved", proposal_id, memory_id: id, created_at: date };
  for (const _ of [1, 2]) {
    const saved = successful(await runCli(resume, resumeEnv));
    assert.deepEqual(saved.preview, preview);
    assert.deepEqual(saved.status, savedStatus);
  }
  assert.deepEqual(await run(resume, resumeEnv), { ...cancelled, status: savedStatus });
  assert.deepEqual(service.calls, Array(4).fill({
    method: "POST", url: memory, key: proposal_id, authorization: `Bearer ${apiKey}`,
    body: { user_id: userId, text, metadata, evidence_refs: evidenceRefs },
  }));
  assert.equal(provider.calls.length, providerCalls);
  assert.equal(await readFile(path, "utf8"), original);
});

test("Ollama resume rejects altered checkpoints and unsupported sealed provenance before preview", async (t) => {
  const { provider, service, env } = await ollamaFixture(t);
  const directory = await mkdtemp(join(tmpdir(), "reviewed-extraction-provider-seal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "proposal.json");
  const credentials = { ...service.env, MEMORY_EXTRACTION_SCOPE_KEY: sealKey };
  provider.responses.push([200, tags], [200, generation()], [200, tags]);
  await invoke(["--prepare-ollama", path], { ...env, ...credentials });
  const original = JSON.parse(await readFile(path, "utf8"));
  const { proposal } = original;
  const resume = ["--resume", path];
  const expected = { exit: 1, out: "", err: '{"error":"Example failed."}\n' };
  assert.deepEqual(await runCli(resume, { ...credentials, MEMORY_API_KEY: "another-workspace" }), expected);

  await writeFile(path, JSON.stringify({ ...original, version: 1 }));
  assert.deepEqual(await runCli(resume, credentials), expected);
  const { extraction } = proposal.metadata;
  const unsupported = [
    { ...proposal, text: "A different fact." },
    { ...proposal, evidenceRefs: ["Different.Note"] },
    ...[
      { model: "untagged" }, { model_version: "unverified" }, { prompt_version: "2" },
      { prompt_sha256: "a".repeat(64) }, { unexpected: true },
    ].map((change) => ({ ...proposal, metadata: { extraction: { ...extraction, ...change } } })),
  ];
  for (const edited of unsupported) {
    const seal = createHmac("sha256", Buffer.from(sealKey, "hex"))
      .update(JSON.stringify(["lucidllm:reviewed-extraction:v2", env.MEMORY_BASE_URL, apiKey, edited]))
      .digest("hex");
    await writeFile(path, JSON.stringify({ version: 2, proposal: edited, seal }));
    await assert.rejects(invoke(resume, credentials), { code: "ERR_ASSERTION" });
    assert.deepEqual(await runCli(resume, credentials), expected);
  }
  assert.equal(provider.calls.length, 3);
  assert.deepEqual(service.calls, []);

  await writeFile(path, JSON.stringify(original));
  service.responses.push([409, { error: { code: "evidence_revoked", message: "Withdrawn", request_id: requestId } }]);
  assert.deepEqual(successful(await runCli(resume, credentials)).status,
    { event: "blocked", proposal_id: extraction.proposal_id, reason: "evidence_revoked" });
  assert.equal(service.calls.length, 1);
});
