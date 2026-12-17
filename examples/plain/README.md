# Plain TypeScript integration

This private workspace contains a terminal example using the public Node client entry. Build it with `npm run build:examples` from the repository root.

This example shows a Node host integrating the Memory API through the public TypeScript SDK. It runs from the same npm workspace checkout as the Memory service and dashboard. It needs Node 24, the repository lockfile and a running Memory service. Use a private service scope and synthetic input.

## Prepare

1. Use the root installation and service setup instructions. Start a dedicated local instance or use an explicitly scoped test workspace.
2. Build the SDK and example with the root `npm run build:examples` target so CI and developers use the same entry point.
3. Configure the Memory base URL, a server-side service API key and a synthetic user ID for this example. Use a private environment file or shell-provided values.
4. Follow the [SDK guide](../../docs/sdk-typescript.md) for `createMemoryClient`, its required options and return types. Use public package imports from `@lucidllm/memory`.

## Run the minimal journey

Set `MEMORY_BASE_URL`, `MEMORY_API_KEY` and `MEMORY_USER_ID` in the example terminal. Each command starts a new process. Save the ID printed by `add` and replace `RECORD_ID` before running an edit or deletion.

```sh
npm run example:plain -- status
npm run example:plain -- add 'I prefer agendas before meetings.'
npm run example:plain -- search agendas
npm run example:plain -- get RECORD_ID
npm run example:plain -- update RECORD_ID 'I prefer outlines before meetings.'
npm run example:plain -- delete RECORD_ID
```

Use `list` to print record IDs or `show RECORD_ID` to display a chosen record. For explicit replay, set `MEMORY_IDEMPOTENCY_KEY` before the first add and reuse it with the same payload.

| Operation | Inputs | Expected output |
| --- | --- | --- |
| Health and readiness | Configured base URL | Separate process liveness and service readiness values safe to print in a terminal |
| Add | Synthetic user and `I prefer agendas before meetings.` | Record ID and creation timestamp |
| Search in a new process | Same user and `agendas` | Matching record IDs |
| Get | Same user and ID | Record ID |
| List | Same user | Record IDs |
| Show | Same user and ID | Selected record, including content and metadata |
| Update | Same user, ID and `I prefer outlines before meetings.` | Same record ID |
| Search again | Same user and `outlines` | Updated record ID |
| Delete | Same user and ID | Record ID and deletion confirmation |

Supply the ID explicitly when editing or deleting. Keep records after the creation command so the second process proves persistence. Use a second synthetic user to verify a search yields no data across scopes and a direct lookup cannot reveal the original record.

Successful commands print one JSON line to stdout. A missing record exits with status 1 and prints only the safe error code and request ID to stderr.

## Read a tracked revision

Use a local [enabled test service](../../docs/operations.md#enable-point-in-time-reads). Run the `add` command above with fresh synthetic text, wait for its receipt, and export its ID as `MEMORY_RECORD_ID`. Record the UTC instant in the same terminal before editing.

```sh
export MEMORY_AS_OF="$(node -p 'new Date().toISOString()')"
```

Then edit the new record and retain its initial revision. Use the new record's ID as the initial revision guard.

```sh
curl --fail --silent --show-error --request PATCH \
  --url-query "user_id=${MEMORY_USER_ID}" \
  --header "Authorization: Bearer ${MEMORY_API_KEY}" \
  --header 'Content-Type: application/json' \
  --data-binary "{\"if_revision\":\"${MEMORY_RECORD_ID}\",\"text\":\"Keep synthetic meeting notes.\",\"retain_history\":true}" \
  "${MEMORY_BASE_URL}/v1/memories/${MEMORY_RECORD_ID}"
```

Read the predecessor at the instant recorded above.

```sh
node --input-type=module <<'JS'
import { createMemoryClient } from "@lucidllm/memory";

const asOf = process.env.MEMORY_AS_OF;
if (!asOf) throw new Error("Set MEMORY_AS_OF to the recorded UTC instant.");

const client = createMemoryClient({
  baseUrl: process.env.MEMORY_BASE_URL,
  apiKey: process.env.MEMORY_API_KEY,
});
const selected = await client.get({
  userId: process.env.MEMORY_USER_ID,
  id: process.env.MEMORY_RECORD_ID,
  asOf,
});
console.log(selected.revision);
JS
```

The service returns the scoped revision at that instant, or `404 not_found` if coverage is unavailable. [Point-in-time API](../../docs/api.md#read-one-memory-at-a-point-in-time)

## Correlate a lexical recall receipt with a model invocation

Start a direct standalone service against a fresh disposable PostgreSQL 16 database. Apply the current schema, [refresh the runtime grants](../../docs/operations.md#enable-lexical-recall-receipts), and enable `MEMORY_LEXICAL_RECALL_RECEIPTS=true` and `MEMORY_POINT_IN_TIME_READS=true` before starting the service.

Configure two principals in one synthetic workspace using a [credential file](../../docs/operations.md#rotate-bearers-with-a-credential-file). Give the calling principal the `write` role to seed and search the fixture. Give the separate erasure principal the `admin` role to perform the guarded erase. Supply their raw bearers through private environment variables in the example terminal. Set `MEMORY_API_KEY` for the caller, `MEMORY_ERASE_API_KEY` for the erasure principal, and `MEMORY_BASE_URL` for the service.

From the repository root, run:

```sh
npm run build:examples
node examples/plain/dist/recall-receipts.js
```

The example uses a fresh synthetic user and creates two searchable records. It then prints three JSON lines:

| Event | What to check |
| --- | --- |
| `service_response` | `revision_ids` contains the two returned revision IDs in response order. The public SDK's per-search fetch wrapper captures the validated response's `X-Request-Id`. |
| `model_invocation` | The local model stand-in receives the first-created fixture's text in memory. The application joins the same `user_id` and `request_id` to its new `invocation_id` and lists only the revision sent to the stand-in. |
| `revision_availability` | The example uses the second fixture's creation timestamp to read the selected revision before erasure. After a successful guarded erase of that record, the identical point-in-time request returns `404 not_found` and the example reports `unavailable`. |

The host correlation line stands in for an application record written at the model boundary. In a real host, use authorized application storage for the invocation ID, recall request ID, and the final set and order of revision references after selection and prompt assembly. Apply the app's retention policy to that record. The walkthrough emits identifiers and status and uses a local stand-in. No model provider is required.

Verify the service response independently with an operator's PostgreSQL connection that can read the receipt table. Use a private libpq service profile named `memory_recall_operator`. Set `RECALL_WORKSPACE_ID` to the fixture's credential workspace and set `RECALL_USER_ID` and `RECALL_REQUEST_ID` from the `service_response` line.

```sh
psql -X 'service=memory_recall_operator' -v ON_ERROR_STOP=1 \
  -v workspace_id="$RECALL_WORKSPACE_ID" -v user_id="$RECALL_USER_ID" \
  -v request_id="$RECALL_REQUEST_ID" <<'SQL'
SELECT request_id, workspace_id, user_id, principal_id, occurred_at, revision_ids
FROM lucid_memory.lexical_recall_receipts
WHERE workspace_id = :'workspace_id'
  AND user_id = :'user_id'
  AND request_id = :'request_id'::uuid;
SQL
```

Expect one row after the erase, with the caller's principal and the same two ordered revision IDs. The model line accounts only for the revision the app supplied. Treat a missing receipt as unverified, even if search succeeded and supplied a request ID. A failed search, including a `503` when the receipt commit is unconfirmed, stops the model step. A failed later check can leave earlier correlation lines in the output. Erasure and retention can make a revision's text unavailable while its identifiers remain in those two records. The successful erase and before-and-after reads establish the reason in this fixture. See [reviewed erasure](../../docs/operations.md#erase-one-reviewed-record-from-active-storage) for retry and recovery in an operator workflow.

The sibling record remains available for inspection in the synthetic scope. Stop the standalone service and dispose of the fixture database and credentials when finished.

## Preview and verify an evidence withdrawal

Build the examples with `npm run build:examples`. Start a disposable service on schema revision 11 and set `MEMORY_BASE_URL` and `MEMORY_API_KEY` in the example terminal. This walkthrough creates its own fresh synthetic user and needs no embedding provider.

```sh
node examples/plain/dist/withdraw-evidence.js
```

The example saves a temporary invoice route with one evidence ID and a customer update policy with two supporting IDs. Before approval, it prints a table showing that withdrawing the ticket deletes the temporary route and keeps the update policy with its independent evidence. It also checks that both records are still searchable at that point.

Type `WITHDRAW` to approve the displayed preview. The example sends its review token with the reviewed IDs and revisions, then searches for both facts. It verifies the invoice route is absent, the kept policy still appears with its remaining evidence, the live profile drops the invoice route and keeps the update policy, and evidence lookup returns no references to the withdrawn ID. Press Enter to cancel. Both paths clean up the example's synthetic records. The approval leaves durable, scope-bound withdrawal markers, which is why the example uses a disposable service. [HTTP behavior](../../docs/api.md#preview-and-apply-an-evidence-withdrawal)

## Review an extracted fact

Start a disposable Memory service from this checkout and apply its migrations. Set `MEMORY_BASE_URL` and `MEMORY_API_KEY` in the example terminal. Use a `write` credential for the save walkthrough and an `admin` credential in the disposable workspace for the withdrawal walkthrough. Each command uses a fresh synthetic user in the credential's workspace.

```sh
npm run build:examples
node examples/plain/dist/reviewed-extraction.js
```

A deterministic fixture extractor produces one proposal in the example process. The terminal shows the synthetic source and evidence ID, exact proposed fact, proposal ID, fixture model version and prompt version and SHA-256 digest. Type `APPROVE` to save that proposal or press Enter to cancel without a service request. On success, the example uses the proposal ID as the create idempotency key, repeats the exact request, and verifies that the returned memory contains the reviewed text, evidence and provenance. It prints a `saved` result with the memory ID.

Run `node examples/plain/dist/reviewed-extraction.js --withdraw-before-approval` for the stale proposal case. In this mode, `APPROVE` first confirms withdrawal of the displayed source, which has an empty reviewed record set in the new scope. The example then tries to save the proposal created before the withdrawal. It expects `409 evidence_revoked`, checks that the scoped list is empty and prints a `blocked` result. [Reviewed withdrawal and future writes](../../docs/api.md#preview-and-apply-an-evidence-withdrawal)

The Memory service records the authenticated principal and created revision in its content-free audit event. The model and prompt provenance stays in memory metadata, and the source ID stays in the revision evidence. Use a disposable service because the walkthrough can commit an audit event, a scoped revocation or a synthetic memory. Dispose of the fixture after verification. [Mutation audit coverage](../../docs/operations.md#mutation-audit-coverage)

### Review a proposal from local Ollama

Use the same disposable Memory service with a separately running Ollama instance bound to `127.0.0.1`. Disable Ollama cloud features before starting it with `OLLAMA_NO_CLOUD=1` or its equivalent server configuration. Use a locally installed model that supports structured outputs and keep its tag fixed during the walkthrough. Set `MEMORY_OLLAMA_MODEL` to the model's explicit name and tag and `MEMORY_OLLAMA_MODEL_DIGEST` to the matching lowercase SHA-256 digest from the model list. The example checks the digest before and after generation. [Ollama local configuration](https://docs.ollama.com/faq) · [List models](https://docs.ollama.com/api/tags)

```sh
curl --fail --silent --show-error http://127.0.0.1:11434/api/tags
node examples/plain/dist/reviewed-extraction.js --ollama
```

For a different Ollama port, set `MEMORY_OLLAMA_BASE_URL` to the HTTP origin on `127.0.0.1` and use that port when listing models. The CLI sends its fixed synthetic meeting note and extraction instructions to Ollama. It uses a 30-second deadline for the provider calls and accepts a bounded JSON response. The pilot accepts only the note's full verbatim decision or an abstention. The host supplies the evidence ID, and the preview shows the exact text, tag, manifest digest, and prompt version and digest. The manifest checks detect a visible tag change during the call.

Type `APPROVE` to submit the preview to Memory or press Enter to cancel. A model abstention prints `no_proposal`. A provider failure, invalid output, or changed digest exits with a safe error before issuing a Memory request. Add `--withdraw-before-approval` and use the disposable admin credential to verify that the save is blocked after source withdrawal. To prepare the Ollama proposal for a later review, follow the next section. Stop the disposable Ollama and Memory instances after testing.

### Resume a saved proposal in a new process

On Linux, run the two commands against the same disposable service and database. Keep the exact `MEMORY_BASE_URL`, `MEMORY_API_KEY` and bearer-to-workspace assignment for the life of the proposal. Set `MEMORY_EXTRACTION_SCOPE_KEY` in the private example environment to a separate random 32-byte value encoded as 64 lowercase hex characters. Preserve the key across processes and keep it out of the checkpoint directory.

```sh
checkpoint_dir=$(mktemp -d)
node examples/plain/dist/reviewed-extraction.js --prepare "$checkpoint_dir/proposal.json"
node examples/plain/dist/reviewed-extraction.js --resume "$checkpoint_dir/proposal.json"
```

Prepare writes a new owner-only file without overwriting a prior proposal or contacting the service. Use a private directory you control on a local filesystem. The file contains the synthetic source, proposed fact and provenance as readable JSON. Its integrity seal binds those fields and the proposal identity to the configured URL and bearer. The service credentials and seal key stay in the environment. This binding checks the exact configuration supplied by the host. Keep the same service, database and workspace mapping, since the example cannot detect a replacement behind the same configuration.

The command above prepares a fixture proposal. To prepare an Ollama proposal, set the Ollama variables from the preceding walkthrough and use a fresh checkpoint path.

```sh
node examples/plain/dist/reviewed-extraction.js --prepare-ollama "$checkpoint_dir/ollama-proposal.json"
node examples/plain/dist/reviewed-extraction.js --resume "$checkpoint_dir/ollama-proposal.json"
```

Ollama preparation prints `prepared` with the proposal ID, or `no_proposal` if the model abstains. An abstention or failed inference leaves no new checkpoint. Once prepared, the Ollama process may be stopped and its variables unset. Resume uses the saved fact, model manifest digest and prompt version and digest. It requires the same Memory configuration and seal key as preparation.

Resume validates the file before displaying the saved proposal and asking for `APPROVE`. Press Enter or close stdin to leave it for another review without issuing a service request. Approval sends the saved payload and its original idempotency key. If the response is lost, run the same resume command and approve the displayed proposal again. The service returns the original receipt after a committed save, even if the memory has since been withdrawn or deleted. A `saved` result identifies the original create and its timestamp. If the evidence was withdrawn before a first save, resume prints `blocked` with `evidence_revoked`. Unrelated service errors keep their normal error code and request ID.

The credential binding intentionally rejects changes to the URL, bearer or seal key. The file holds its pending synthetic source and fact in plaintext until you delete it, including after approval or withdrawal. When finished, delete the checkpoint files and their temporary directory and dispose of the fixture service state.

### Evaluate the fixture extractor offline

From the repository root, build the examples and run the evaluation command.

```sh
npm run build:examples
node examples/plain/dist/reviewed-extraction.js --evaluate
```

The command runs the same versioned fixture extractor used for the reviewed proposal against seven labeled synthetic sources. It needs no running service or credentials. It exits after printing one JSON report with corpus, model and prompt versions, the prompt digest, and aggregate counts.

A match requires the exact labeled text and its source evidence ID. A proposal for a source labeled as having no fact counts as a false positive. An omitted fact counts as a false negative. A proposal that differs from the labeled fact counts as both. Abstaining on a source labeled as having no fact counts as a true negative.

Corpus version 1 yields two true positives, two false positives, two false negatives and two true negatives. Precision is the fraction of proposals that match their label. Recall is the fraction of labeled facts matched by a proposal. Both are 0.5 for this fixture. The corpus exercises scoring and captures the limits of an extractor that recognizes a literal prefix.

### Evaluate a local Ollama model

Build the examples and set up a local Ollama instance, tagged model and pinned manifest digest as in the [Ollama walkthrough](#review-a-proposal-from-local-ollama). The evaluation uses only Ollama configuration.

```sh
node examples/plain/dist/reviewed-extraction.js --evaluate-ollama
```

This command sends each of the same seven synthetic notes to the configured model with the review prompt. It applies the offline scoring rules to each valid returned text or abstention. The host associates each prediction with its input evidence ID. A wrong or unsupported prediction counts against precision and a missed labeled fact counts against recall. Precision is `null` when the model always abstains. The aggregate report contains the corpus version, model tag and manifest digest, prompt version and digest, and the scores for this run.

The CLI checks the manifest before and after each inference, with a 30-second deadline per note. An unavailable model, changed digest or invalid reply exits with a safe error. Success prints a single JSON line. The evaluation runs independently of proposal review and the Memory service. Keep the model tag, manifest and corpus fixed when reproducing a run. The seven synthetic cases measure exact matching on this corpus. Stop the disposable Ollama instance after testing.

## Inspect an opt-in revision history

From the repository root, use the same environment and a local service on schema revision 10. This example selects the oldest of two retained preferences, restores it as a new live revision, and refreshes the affected profile field. Use a dedicated synthetic scope. Success prints `{"recovered":true}` after deleting the fixture.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createMemoryClient, MemoryApiError } from "@lucidllm/memory";

const client = createMemoryClient({
  baseUrl: process.env.MEMORY_BASE_URL,
  apiKey: process.env.MEMORY_API_KEY,
});
const userId = process.env.MEMORY_USER_ID;
const key = "drink_" + randomUUID();
const profileInput = { userId, keys: [key] };
const { id } = await client.add({
  userId,
  text: "Synthetic preference for tea.",
  metadata: { profile: { [key]: "tea" } },
  evidenceRefs: ["Synthetic.Note-1"],
});
const target = { userId, id };
try {
  const original = await client.get(target);
  let record = original;
  for (const [drink, evidenceRef] of [["coffee", "Synthetic.Note-2"], ["water", "Synthetic.Note-3"]]) {
    record = await client.update({
      ...target,
      patch: {
        text: `Synthetic preference for ${drink}.`,
        metadata: { profile: { [key]: drink } },
        evidenceRefs: [evidenceRef],
        ifRevision: record.revision,
        retainHistory: true,
      },
    });
  }
  const history = await client.history(target);
  assert.equal(history.currentRevision, record.revision);
  assert.equal(history.items.length, 2);
  const selected = history.items.find(({ revision }) => revision === original.revision);
  assert.ok(selected);

  const changeReason = "Restored the reviewed tea preference.";
  const recovery = { ...target, patch: {
    text: selected.text,
    metadata: selected.metadata,
    evidenceRefs: selected.evidenceRefs ?? [],
    ifRevision: history.currentRevision,
    retainHistory: true,
    changeReason,
  } };
  const restored = await client.update(recovery);
  assert.equal(restored.id, id);
  assert.equal(restored.text, selected.text);
  assert.notEqual(restored.revision, selected.revision);
  assert.notEqual(restored.revision, record.revision);
  const { items: [replaced] } = await client.history(target);
  assert.equal(replaced.revision, record.revision);
  assert.equal(replaced.changeReason, changeReason);
  assert.deepEqual(await client.refreshProfile(profileInput), { attributes: [{
    key, value: "tea",
    evidence: { id, revision: restored.revision, evidenceRefs: ["Synthetic.Note-1"] },
  }] });
  await assert.rejects(client.update(recovery),
    (error) => error instanceof MemoryApiError && error.status === 409 && error.code === "revision_conflict");
} finally {
  await client.delete(target);
}
await assert.rejects(client.history(target),
  (error) => error instanceof MemoryApiError && error.status === 404 && error.code === "not_found");
await assert.rejects(client.update({
  ...target, patch: { text: "Synthetic recovery after deletion.", ifRevision: id },
}), (error) => error instanceof MemoryApiError && error.status === 404 && error.code === "not_found");
assert.deepEqual(await client.refreshProfile(profileInput), { attributes: [] });
console.log(JSON.stringify({ recovered: true }));
JS
```

In an application, present the selected snapshot and current revision for review before saving. Use the live revision as the guard. If it changes, load the current record and history again for a fresh review. See [recover retained values](../../docs/api.md#recover-retained-values) for the recovery and deletion rules.

## Verify a correction after a lost response

Use the same Node environment and a disposable local service with the default history policy. The example discards a successful correction response and uses contiguous public history to confirm the result. It checks when later edits remove that evidence, compares an application checkpoint, and tests an equivalent write by another client. Success prints `{"verified":true,"lastConfirmationAfter":4,"evidenceEvictedAfter":5}` after deleting the fixture.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createMemoryClient } from "@lucidllm/memory";

const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const client = createMemoryClient(options);
const otherWriter = createMemoryClient(options);
const userId = process.env.MEMORY_USER_ID;
const conflict = { status: 409, code: "revision_conflict" };
const missing = { status: 404, code: "not_found" };
const { id } = await client.add({ userId, text: "Synthetic preference for coffee." });
const target = { userId, id };
const confirmed = new Map();

function findCorrection(history, { ifRevision, changeReason }) {
  const index = history.items.findIndex((item) =>
    item.revision === ifRevision && item.changeReason === changeReason);
  if (index === -1) return undefined;
  return index === 0 ? history.currentRevision : history.items[index - 1].revision;
}

try {
  const before = await client.get(target);
  assert.ok(before.revision);
  const patch = {
    text: "Synthetic preference for tea.",
    ifRevision: before.revision,
    retainHistory: true,
    changeReason: "Reviewed drink correction " + randomUUID(),
  };
  const edit = { ...target, patch };
  let upstreamStatus;
  const interrupted = createMemoryClient({ ...options, fetch: async (...args) => {
    const response = await fetch(...args);
    upstreamStatus = response.status;
    await response.body?.cancel();
    throw new TypeError("Simulated loss of the correction response");
  } });
  await assert.rejects(interrupted.update(edit), { kind: "network" });
  assert.equal(upstreamStatus, 200);

  await assert.rejects(client.update(edit), conflict);
  const current = await client.get(target);
  assert.equal(current.text, patch.text);
  assert.notEqual(current.revision, before.revision);
  const firstHistory = await client.history(target);
  assert.deepEqual(firstHistory.items.map(({ revision }) => revision), [before.revision]);
  const confirmedRevision = findCorrection(firstHistory, patch);
  assert.equal(confirmedRevision, current.revision);
  confirmed.set(patch.changeReason, { ...target, revision: confirmedRevision });

  const later = await otherWriter.update({ ...target, patch: {
    text: "Synthetic preference for water.", ifRevision: current.revision, retainHistory: true,
  } });
  await assert.rejects(client.update(edit), conflict);
  const laterHistory = await client.history(target);
  assert.equal(laterHistory.currentRevision, later.revision);
  assert.equal(laterHistory.items[0].text, patch.text);
  assert.equal(findCorrection(laterHistory, patch), current.revision);

  let latest = later;
  for (let number = 2; number <= 4; number += 1) {
    latest = await otherWriter.update({ ...target, patch: {
      text: `Synthetic later correction ${number}.`, ifRevision: latest.revision, retainHistory: true,
    } });
  }
  const atCap = await client.history(target);
  assert.equal(atCap.items.length, 5);
  assert.equal(atCap.items.at(-1).revision, before.revision);
  assert.equal(findCorrection(atCap, patch), current.revision);

  const fifth = await otherWriter.update({ ...target, patch: {
    text: "Synthetic fifth later correction.", ifRevision: latest.revision, retainHistory: true,
  } });
  await assert.rejects(client.update(edit), conflict);
  const afterEviction = await client.history(target);
  assert.equal(afterEviction.currentRevision, fifth.revision);
  assert.equal(afterEviction.items.length, 5);
  assert.equal(afterEviction.items.at(-1).revision, current.revision);
  assert.equal(findCorrection(afterEviction, patch), undefined);
  assert.deepEqual(confirmed.get(patch.changeReason), { ...target, revision: current.revision });

  const cleared = await otherWriter.update({ ...target, patch: {
    text: "Synthetic preference for juice.", ifRevision: fifth.revision,
  } });
  const clearedHistory = await client.history(target);
  assert.deepEqual(clearedHistory, { currentRevision: cleared.revision, items: [] });
  assert.equal(findCorrection(clearedHistory, patch), undefined);
  assert.deepEqual(confirmed.get(patch.changeReason), { ...target, revision: current.revision });

  // This time the original request never reaches the server.
  const pending = { ...patch, ifRevision: cleared.revision, changeReason: randomUUID() };
  const unsent = createMemoryClient({ ...options, fetch: async () => {
    throw new TypeError("Simulated failure before sending the correction");
  } });
  await assert.rejects(unsent.update({ ...target, patch: pending }), { kind: "network" });
  const equivalent = await otherWriter.update({ ...target, patch: {
    ...pending, changeReason: "Another reviewer chose the same value.",
  } });
  await assert.rejects(client.update({ ...target, patch: pending }), conflict);
  assert.equal(equivalent.text, pending.text);
  assert.equal(findCorrection(await client.history(target), pending), undefined);
  await assert.rejects(client.history({ ...target, userId: "fixture-" + randomUUID() }), missing);
} finally {
  await client.delete(target);
  confirmed.clear();
}
await assert.rejects(client.history(target), missing);
assert.equal(confirmed.size, 0);
console.log(JSON.stringify({ verified: true, lastConfirmationAfter: 4, evidenceEvictedAfter: 5 }));
JS
```

The in-process map shows a previously confirmed result: an opaque operation identifier, user and memory IDs, and the resulting revision. For a checkpoint that survives process restart, store it in the authorized workspace and user scope and apply the app’s expiry and deletion rules. An app that first reads history after eviction must keep the outcome unresolved. [Guarded edit reconciliation](../../docs/api.md#reconcile-an-interrupted-guarded-edit).

## Discover and preview exact duplicates

Use the local campaign service and a fresh synthetic user as above. Discovery returns the matching IDs. Pair preview checks their current revisions and source evidence.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createMemoryClient } from "@lucidllm/memory";

const client = createMemoryClient({ baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY });
const userId = process.env.MEMORY_USER_ID;
const text = "Synthetic preference for meeting agendas.";
const ids = [];
try {
  for (const evidence of ["Fixture.Agenda-1", "Fixture.Agenda-2"]) {
    const { id } = await client.add({ userId, text, evidenceRefs: [evidence] });
    ids.push(id);
  }
  const { groups, scannedCount, truncated } = await client.discoverConsolidationCandidates({ userId });
  assert.deepEqual(groups, [[...ids].sort()]);
  assert.equal(scannedCount, 2);
  assert.equal(truncated, false);
  const [keepId, removeId] = ids;
  const preview = await client.previewConsolidation({ userId, keepId, removeId });
  assert.deepEqual(preview.replacement.evidenceRefs, ["Fixture.Agenda-1", "Fixture.Agenda-2"]);
  console.log(JSON.stringify({ candidates: groups[0].length, reviewed: true }));
} finally {
  await Promise.all(ids.map((id) => client.delete({ userId, id })));
}
JS
```

## Review duplicates that exceed the evidence limit

Reuse the local campaign service and choose a fresh synthetic user as above. Three exact duplicates share two evidence IDs and each has three distinct IDs of its own. Each pair fits the eight-ID limit. The full union has eleven.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createMemoryClient } from "@lucidllm/memory";

const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const client = createMemoryClient(options);
const userId = process.env.MEMORY_USER_ID;
const ids = [];
const evidenceSets = ["A", "B", "C"].map((label) => [
  "Fixture.Shared-1", "Fixture.Shared-2",
  ...[1, 2, 3].map((index) => `Fixture.${label}-${index}`),
]);
const approve = (pair, { keep, remove }) => ({
  ...pair, keepRevision: keep.revision, removeRevision: remove.revision, decision: "approve",
});

try {
  for (const evidenceRefs of evidenceSets) {
    const { id } = await client.add({ userId, text: "Synthetic agenda preference.", evidenceRefs });
    ids.push(id);
  }
  const [keepId, firstId, remainingId] = ids;
  const firstPair = { userId, keepId, removeId: firstId };
  const nextPair = { userId, keepId, removeId: remainingId };
  const group = await client.discoverConsolidationCandidates({ userId });
  assert.deepEqual(group.groups, [[...ids].sort()]);

  const first = await client.previewConsolidation(firstPair);
  const next = await client.previewConsolidation(nextPair);
  const other = await client.previewConsolidation({ userId, keepId: firstId, removeId: remainingId });
  for (const preview of [first, next, other]) {
    assert.equal(preview.replacement.evidenceRefs.length, 8);
  }
  const groupEvidenceCount = new Set([
    ...first.replacement.evidenceRefs, ...next.remove.evidenceRefs,
  ]).size;
  assert.equal(groupEvidenceCount, 11);

  const approval = approve(firstPair, first);
  const receipt = await client.decideConsolidation(approval);
  await assert.rejects(client.decideConsolidation(approve(nextPair, next)), {
    status: 409, code: "revision_conflict",
  });
  await assert.rejects(client.previewConsolidation(nextPair), {
    status: 409, code: "consolidation_conflict",
  });

  const survivor = await client.get({ userId, id: keepId });
  const remaining = await client.get({ userId, id: remainingId });
  assert.equal(survivor.revision, receipt.keepRevision);
  assert.deepEqual(survivor.evidenceRefs, first.replacement.evidenceRefs);
  assert.equal(remaining.revision, next.remove.revision);
  assert.deepEqual(remaining.evidenceRefs, evidenceSets[2]);
  await assert.rejects(client.get({ userId, id: firstId }), { status: 404, code: "not_found" });
  assert.deepEqual((await client.discoverConsolidationCandidates({ userId })).groups,
    [[keepId, remainingId].sort()]);

  const resumed = createMemoryClient(options);
  assert.deepEqual(await resumed.decideConsolidation(approval), receipt);
  await client.delete({ userId, id: keepId });
  assert.deepEqual(await resumed.decideConsolidation(approval), receipt);
  assert.deepEqual(Object.keys(receipt).sort(), ["decision", "keepId", "keepRevision", "removeId"]);
  assert.equal((await client.get({ userId, id: remainingId })).revision, remaining.revision);
  console.log(JSON.stringify({ groupEvidenceCount, liveAfterApproval: 2, replayed: true }));
} finally {
  await Promise.all(ids.map((id) => client.delete({ userId, id })));
}
JS
```

Success prints `{"groupEvidenceCount":11,"liveAfterApproval":2,"replayed":true}`. The remaining duplicate still appears in discovery and its current evidence is intact. The example clears its synthetic live records before exiting. [Group review procedure](../../docs/api.md#review-a-group-that-exceeds-the-evidence-limit).

## Find exact duplicates across pages

Use the local campaign service and a fresh synthetic user as above. The example scans the scoped list for an exact match to a selected record and previews the pair. A one-record page size puts the match on a different page from the selected record. Success prints `{"candidates":1,"reviewed":true}` and removes the three fixtures.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createMemoryClient } from "@lucidllm/memory";

const client = createMemoryClient({
  baseUrl: process.env.MEMORY_BASE_URL,
  apiKey: process.env.MEMORY_API_KEY,
});
const userId = process.env.MEMORY_USER_ID;
const text = "Synthetic preference for meeting agendas.";
const ids = [];
try {
  for (const [edition, evidence] of [
    ["agenda", "Fixture.Agenda-1"], ["brief", "Fixture.Brief"], ["agenda", "Fixture.Agenda-2"],
  ]) {
    const { id } = await client.add({ userId, text, metadata: { edition }, evidenceRefs: [evidence] });
    ids.push(id);
  }
  const selected = await client.get({ userId, id: ids[0] });
  const candidates = [];
  let cursor;
  do {
    const page = await client.list({ userId, limit: 1, cursor });
    for (const item of page.items) {
      if (item.id !== selected.id && item.text === selected.text &&
          isDeepStrictEqual(item.metadata, selected.metadata)) {
        candidates.push(item);
      }
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  assert.deepEqual(candidates.map(({ id }) => id), [ids[2]]);
  const [candidate] = candidates;
  const preview = await client.previewConsolidation({
    userId, keepId: selected.id, removeId: candidate.id,
  });
  assert.equal(preview.keep.revision, selected.revision);
  assert.equal(preview.remove.revision, candidate.revision);
  assert.deepEqual(preview.replacement.evidenceRefs, ["Fixture.Agenda-1", "Fixture.Agenda-2"]);
  console.log(JSON.stringify({ candidates: candidates.length, reviewed: true }));
} finally {
  await Promise.all(ids.map((id) => client.delete({ userId, id })));
}
JS
```

For an application audit, choose a larger page size and a page budget. If a cursor remains when the budget is exhausted, mark the scan as partial. Preview the selected pair to check source and evidence compatibility and review its current revisions. See the [HTTP workflow](../../docs/api.md#discover-exact-duplicate-candidates) for concurrency and decision handling.

## Audit duplicates beyond the discovery window

Use a local disposable service on schema revision 10 and a fresh synthetic user. This example creates 258 records, then uses a second client to add a duplicate and edit an older candidate between list pages. It measures the UTF-8 JSON response bodies for discovery and list, checks which records each read found, and verifies that approval requires the revisions from a fresh pair review. It prints only counts and removes the live fixtures.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createMemoryClient } from "@lucidllm/memory";

const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const userId = process.env.MEMORY_USER_ID;
const scope = { userId };
const transfer = { discovery: 0, list: 0 };
const reader = createMemoryClient({
  ...options,
  fetch: async (url, init) => {
    const response = await fetch(url, init);
    const path = new URL(url).pathname;
    if (init?.method === "GET" && response.ok) {
      if (path.endsWith("/consolidation/candidates")) {
        transfer.discovery += (await response.clone().arrayBuffer()).byteLength;
      } else if (path.endsWith("/memories")) {
        transfer.list += (await response.clone().arrayBuffer()).byteLength;
      }
    }
    return response;
  },
});
const writer = createMemoryClient(options);
const live = new Set();
const text = "Synthetic agenda preference. " + "Review topics before meetings. ".repeat(32);
const metadata = { edition: "agenda", filler: "x".repeat(128) };
const add = async (input) => {
  const { id } = await writer.add({ ...scope, ...input });
  live.add(id);
  return id;
};

try {
  const oldId = await add({ text, metadata, evidenceRefs: ["Fixture.Old"] });
  for (let index = 0; index < 256; index++) {
    await add({ text: "Fixture " + index + " " + text, metadata });
  }
  const newId = await add({ text, metadata, evidenceRefs: ["Fixture.New"] });
  const old = await reader.get({ ...scope, id: oldId });
  const selected = await reader.get({ ...scope, id: newId });
  const discovered = await reader.discoverConsolidationCandidates(scope);
  const discoveryBytes = transfer.discovery;
  assert.deepEqual(discovered, { groups: [], scannedCount: 256, truncated: true });

  const first = await reader.list({ ...scope, limit: 100 });
  assert.ok(first.items.some(({ id }) => id === newId));
  const lateId = await add({ text, metadata });
  const changedOld = await writer.update({
    ...scope, id: oldId, patch: { ifRevision: old.revision, evidenceRefs: ["Fixture.OldEdited"] },
  });

  const matches = [];
  let pages = 1;
  let page = first;
  for (;;) {
    matches.push(...page.items.filter((item) =>
      item.id !== selected.id && item.text === selected.text && isDeepStrictEqual(item.metadata, selected.metadata)));
    if (!page.nextCursor) break;
    assert.ok(pages < 4, "list page budget exhausted");
    page = await reader.list({ ...scope, limit: 100, cursor: page.nextCursor });
    pages++;
  }
  assert.equal(pages, 3);
  assert.deepEqual(matches.map(({ id }) => id), [oldId]);
  assert.equal(matches[0].revision, changedOld.revision);
  const refreshed = await reader.discoverConsolidationCandidates(scope);
  assert.deepEqual(refreshed.groups, [[newId, lateId].sort()]);
  assert.equal(refreshed.truncated, true);

  const pair = { ...scope, keepId: newId, removeId: oldId };
  const preview = await reader.previewConsolidation(pair);
  assert.equal(preview.remove.revision, changedOld.revision);
  assert.deepEqual(preview.replacement.evidenceRefs, ["Fixture.New", "Fixture.OldEdited"]);
  const decide = (review) => reader.decideConsolidation({
    ...pair, keepRevision: review.keep.revision, removeRevision: review.remove.revision, decision: "approve",
  });

  await writer.update({
    ...scope, id: newId, patch: { ifRevision: preview.keep.revision, evidenceRefs: ["Fixture.NewEdited"] },
  });
  await assert.rejects(decide(preview), { status: 409, code: "revision_conflict" });
  assert.equal((await reader.get({ ...scope, id: oldId })).revision, changedOld.revision);
  const latest = await reader.previewConsolidation(pair);
  assert.deepEqual(latest.replacement.evidenceRefs, ["Fixture.NewEdited", "Fixture.OldEdited"]);
  const approved = await decide(latest);
  assert.equal(approved.decision, "approve");
  live.delete(oldId);
  await assert.rejects(reader.get({ ...scope, id: oldId }), { status: 404, code: "not_found" });
  assert.equal((await reader.get({ ...scope, id: lateId })).id, lateId);
  assert.ok(discoveryBytes > 0 && transfer.list > discoveryBytes);
  console.log(JSON.stringify({ pages, discoveryBytes, listBytes: transfer.list, staleApprovalRejected: true }));
} finally {
  for (const id of live) await writer.delete({ ...scope, id });
}
JS
```

The cursor continues below the first page, so the newer insert appears in fresh discovery and is skipped by the in-progress list traversal. The edit on the older record is visible to the later list page. Use either discovery path to identify candidates and review each current pair before approving. Rerun the audit when new writes may have added other candidates. [Audit older records](../../docs/api.md#audit-older-records-with-list).

## Audit a revoked evidence ID

Use a disposable service with the default history policy and a fresh synthetic user. The example compares compact lookup with the equivalent list and history fallback and a separate legacy-source search. A second writer then changes a record before a guarded edit. The example prints the initial read counts and UTF-8 JSON sizes, verifies the reference cleanup and deletes the live fixtures.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createMemoryClient } from "@lucidllm/memory";

const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const scope = { userId: process.env.MEMORY_USER_ID };
const other = { userId: scope.userId + "-other" };
const revoked = "Fixture.Revoked";
const valid = "Fixture.Valid";
const later = "Fixture.NewEvidence";
const transfer = Object.fromEntries(["lookup", "list", "history", "legacy"].map(
  (name) => [name, { requests: 0, bytes: 0 }],
));
let measure = false;
const reader = createMemoryClient({
  ...options,
  fetch: async (url, init) => {
    const response = await fetch(url, init);
    if (measure && response.ok) {
      const path = new URL(url).pathname;
      const kind = path.endsWith("/lookup") ? "lookup" :
        path.endsWith("/history") ? "history" : path.endsWith("/search") ? "legacy" : "list";
      transfer[kind].requests++;
      transfer[kind].bytes += (await response.clone().arrayBuffer()).byteLength;
    }
    return response;
  },
});
const writer = createMemoryClient(options);
const fixtures = [];
const add = async (input = {}, target = scope) => {
  const { id } = await writer.add({
    ...target, text: "Synthetic agenda. " + "Review topics. ".repeat(64),
    metadata: { filler: "x".repeat(128) }, ...input,
  });
  const item = { ...target, id };
  fixtures.push(item);
  return item;
};
const hasRevoked = (revision) => revision.evidenceRefs?.includes(revoked) === true;
const audit = async () => {
  const matches = new Map();
  let cursor;
  for (let pages = 0; pages < 4; pages++) {
    const page = await reader.list({ ...scope, limit: 100, cursor });
    for (const live of page.items) {
      const history = await reader.history({ ...scope, id: live.id });
      assert.equal(history.currentRevision, live.revision, "revision changed during review");
      if (hasRevoked(live) || history.items.some(hasRevoked)) matches.set(live.id, live);
    }
    if (!page.nextCursor) return matches;
    cursor = page.nextCursor;
  }
  throw new Error("Audit page budget exhausted");
};
const lookup = async () => {
  const matches = new Map();
  let cursor;
  for (let pages = 0; pages < 4; pages++) {
    const page = await reader.lookupEvidence({ ...scope, evidenceRef: revoked, limit: 100, cursor });
    for (const match of page.items) matches.set(match.id, match);
    if (page.nextCursor === null) return matches;
    cursor = page.nextCursor;
  }
  throw new Error("Evidence lookup page budget exhausted");
};
const detach = (item, reviewed) => reader.update({
  ...item,
  patch: {
    ifRevision: reviewed.revision,
    evidenceRefs: (reviewed.evidenceRefs ?? []).filter((ref) => ref !== revoked),
  },
});

try {
  const old = await add({ evidenceRefs: [revoked] });
  const initial = await reader.get(old);
  await writer.update({ ...old, patch: {
    ifRevision: initial.revision, evidenceRefs: [valid], retainHistory: true,
  } });
  for (let index = 0; index < 125; index++) await add();
  const current = await add({ evidenceRefs: [revoked, valid] });
  const legacy = await add({ sourceRef: revoked });
  const deleted = await add({ evidenceRefs: [revoked] });
  const beforeDelete = await reader.get(deleted);
  await writer.update({ ...deleted, patch: {
    ifRevision: beforeDelete.revision, evidenceRefs: [revoked], retainPrevious: true,
  } });
  await writer.delete(deleted);
  await assert.rejects(reader.history(deleted), { status: 404, code: "not_found" });
  const foreign = await add({ evidenceRefs: [revoked] }, other);
  await assert.rejects(reader.history({ ...scope, id: foreign.id }), { status: 404, code: "not_found" });

  measure = true;
  const hits = await lookup();
  const fallback = await audit();
  const legacyHits = await reader.search({ ...scope, query: "agenda", sourceRef: revoked });
  measure = false;
  assert.equal(transfer.lookup.requests, 2);
  assert.equal(transfer.list.requests, 2);
  assert.equal(transfer.history.requests, 128);
  assert.equal(transfer.legacy.requests, 1);
  assert.deepEqual([...hits.keys()].sort(), [old.id, current.id].sort());
  assert.deepEqual([...fallback.keys()].sort(), [...hits.keys()].sort());
  assert.deepEqual(hits.get(old.id), {
    id: old.id, currentRevision: fallback.get(old.id).revision, live: false, retained: true,
  });
  assert.deepEqual(hits.get(current.id), {
    id: current.id, currentRevision: fallback.get(current.id).revision, live: true, retained: false,
  });
  assert.deepEqual(legacyHits.items.map(({ id }) => id), [legacy.id]);

  const reviewed = await reader.get(current);
  assert.equal(reviewed.revision, hits.get(current.id).currentRevision);
  const changed = await writer.update({ ...current, patch: {
    ifRevision: reviewed.revision, evidenceRefs: [revoked, valid, later], retainHistory: true,
  } });
  await assert.rejects(detach(current, reviewed), { status: 409, code: "revision_conflict" });
  const latest = await reader.get(current);
  const latestHistory = await reader.history(current);
  assert.equal(latestHistory.currentRevision, latest.revision);
  assert.equal(latest.revision, changed.revision);
  assert.equal(latestHistory.items.some(hasRevoked), true);
  assert.deepEqual((await detach(current, latest)).evidenceRefs, [valid, later]);
  const reviewedOld = await reader.get(old);
  assert.equal(reviewedOld.revision, hits.get(old.id).currentRevision);
  assert.deepEqual((await detach(old, reviewedOld)).evidenceRefs, [valid]);
  assert.equal((await reader.history(current)).items.length, 0);
  assert.equal((await reader.previous(old)).previous, null);
  assert.equal((await lookup()).size, 0);
  assert.equal((await reader.get(legacy)).sourceRef, revoked);
  assert.equal(hasRevoked(await reader.get(foreign)), true);
  console.log(JSON.stringify({ affectedRecords: hits.size, transfer, staleGuardRejected: true }));
} finally {
  for (const item of fixtures) await writer.delete(item);
}
JS
```

The revoked ID appears on one live revision and in one record's retained history. The exact legacy-source search returns the record that uses the same ID in its legacy field. After the competing edit, refreshing the review preserves the newly supplied valid reference. Both updates clear their records' previous snapshots. The lookup supplies revision tokens for review, and the fallback checks that list and history agree. For operational handling of a changed or deleted record during the audit, see the [evidence workflow](../../docs/api.md#find-records-that-reference-a-revoked-evidence-id).

## Recheck revoked evidence after consolidation

Use the same environment, a disposable service with the default history policy, and a fresh synthetic user. This example reads one record per lookup page. A second client approves a duplicate consolidation between pages. A new sweep finds the moved reference and a guarded edit clears it from live evidence and history while preserving unrelated live evidence. Success prints three match counts, and the example deletes its fixtures.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createMemoryClient } from "@lucidllm/memory";

const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const reader = createMemoryClient(options);
const writer = createMemoryClient(options);
const scope = { userId: process.env.MEMORY_USER_ID };
const other = { userId: scope.userId + "-other" };
const revoked = "Fixture.Revoked";
const valid = ["Fixture.Survivor", "Fixture.Duplicate"];
const later = "Fixture.Later";
const text = "Synthetic review agenda.";
const fixtures = [];
const add = async (evidenceRefs, target = scope) => {
  const receipt = await writer.add({ ...target, text, evidenceRefs });
  const record = { ...target, id: receipt.id };
  fixtures.push(record);
  return { record, createdAt: receipt.createdAt };
};
const request = { ...scope, evidenceRef: revoked, limit: 1 };

let result;
try {
  const { record: remove, createdAt: olderAt } = await add([revoked, valid[1]]);
  await delay(5);
  const { record: keep, createdAt: newerAt } = await add([valid[0]]);
  assert.ok(newerAt > olderAt);
  const { record: foreign } = await add([revoked], other);
  const pair = { ...scope, keepId: keep.id, removeId: remove.id };
  const review = await writer.previewConsolidation(pair);

  const first = await reader.lookupEvidence(request);
  assert.deepEqual(first.items, []);
  assert.ok(first.nextCursor);
  const nextRequest = { ...request, cursor: first.nextCursor };
  assert.deepEqual(await reader.lookupEvidence(nextRequest), {
    items: [{ id: remove.id, currentRevision: review.remove.revision, live: true, retained: false }],
    nextCursor: null,
  });

  const receipt = await writer.decideConsolidation({
    ...pair, keepRevision: review.keep.revision, removeRevision: review.remove.revision, decision: "approve",
  });
  const continued = await reader.lookupEvidence(nextRequest);
  assert.deepEqual(continued, { items: [], nextCursor: null });
  await assert.rejects(reader.get(remove), { status: 404, code: "not_found" });

  const restarted = await reader.lookupEvidence(request);
  assert.deepEqual(restarted, {
    items: [{ id: keep.id, currentRevision: receipt.keepRevision, live: true, retained: false }],
    nextCursor: null,
  });
  const seen = await reader.get(keep);
  assert.equal(seen.revision, restarted.items[0].currentRevision);
  assert.deepEqual(seen.evidenceRefs, [valid[0], revoked, valid[1]]);

  const changed = await writer.update({ ...keep, patch: {
    ifRevision: seen.revision, metadata: { reviewed: true },
    evidenceRefs: [...seen.evidenceRefs, later], retainHistory: true,
  } });
  await assert.rejects(reader.update({ ...keep, patch: {
    ifRevision: seen.revision, evidenceRefs: valid,
  } }), { status: 409, code: "revision_conflict" });
  const refreshed = await reader.lookupEvidence(request);
  assert.deepEqual(refreshed.items, [
    { id: keep.id, currentRevision: changed.revision, live: true, retained: true },
  ]);
  const latest = await reader.get(keep);
  const history = await reader.history(keep);
  assert.equal(latest.revision, refreshed.items[0].currentRevision);
  assert.equal(history.currentRevision, latest.revision);
  assert.ok(history.items.some((item) => item.evidenceRefs?.includes(revoked)));

  const cleaned = await reader.update({ ...keep, patch: {
    ifRevision: latest.revision, evidenceRefs: latest.evidenceRefs.filter((ref) => ref !== revoked),
  } });
  assert.deepEqual(cleaned.evidenceRefs, [...valid, later]);
  assert.deepEqual(cleaned.metadata, changed.metadata);
  assert.equal(cleaned.text, text);
  assert.deepEqual(await reader.history(keep), { currentRevision: cleaned.revision, items: [] });
  const verified = await reader.lookupEvidence(request);
  assert.deepEqual(verified, { items: [], nextCursor: null });
  assert.deepEqual((await reader.get(foreign)).evidenceRefs, [revoked]);
  result = { continued: continued.items.length, restarted: restarted.items.length, verified: verified.items.length };
} finally {
  await Promise.all(fixtures.map((record) => writer.delete(record)));
}
console.log(JSON.stringify(result));
JS
```

The first traversal can finish without seeing the moved reference. For a final audit, stop writes that could carry the revoked ID forward, including pending consolidation approvals, and start again at the first page. The cleanup edit omits both retention flags, so every retained predecessor is cleared. [Audit procedure](../../docs/api.md#find-records-that-reference-a-revoked-evidence-id).

## Preview exact duplicates

From the repository root, reuse the local service and synthetic scope above. This example saves the reviewed evidence from two synthetic duplicates in a private temporary file, recovers an approval after losing the response, and verifies attribution through correction and deletion. Run it against schema revision 10 for profile refresh.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryClient } from "@lucidllm/memory";

const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const client = createMemoryClient(options);
const userId = process.env.MEMORY_USER_ID;
const text = "Synthetic preference for meeting agendas.";
const key = `meeting_format_${randomUUID()}`;
const metadata = { profile: { [key]: "agenda" } };
const profile = { userId, keys: [key] };
const sourceRef = "Fixture.Meeting-Import";
const keepRefs = ["Fixture.Notes-1", "Fixture.Shared"];
const removeRefs = ["Fixture.Notes-2", "Fixture.Shared"];
const missing = { status: 404, code: "not_found" };
const keep = await client.add({ userId, text, metadata, evidenceRefs: keepRefs });
try {
  const remove = await client.add({ userId, text, metadata, sourceRef, evidenceRefs: removeRefs });
  let auditDir;
  try {
    const survivor = { userId, id: keep.id };
    const duplicate = { userId, id: remove.id };
    const pair = { userId, keepId: keep.id, removeId: remove.id };
    const preview = await client.previewConsolidation(pair);
    const mergedRefs = ["Fixture.Notes-1", "Fixture.Shared", "Fixture.Notes-2"];
    assert.deepEqual(preview.keep.evidenceRefs, keepRefs);
    assert.deepEqual(preview.remove.evidenceRefs, removeRefs);
    assert.equal(preview.keep.sourceRef, undefined);
    assert.equal(preview.remove.sourceRef, sourceRef);
    assert.deepEqual(preview.replacement.evidenceRefs, mergedRefs);

    const approval = { ...pair, keepRevision: preview.keep.revision,
      removeRevision: preview.remove.revision, decision: "approve" };
    const attribution = ({ id, revision, evidenceRefs, sourceRef }) => ({
      id, revision, evidenceRefs, sourceRef,
    });
    auditDir = await mkdtemp(join(tmpdir(), "memory-attribution-"));
    const auditPath = join(auditDir, "review.json");
    await writeFile(auditPath, JSON.stringify({
      approval, inputs: { keep: attribution(preview.keep), remove: attribution(preview.remove) },
    }), { flag: "wx", mode: 0o600 });

    let responseStatus;
    const interrupted = createMemoryClient({ ...options, fetch: async (...args) => {
      const response = await fetch(...args);
      responseStatus = response.status;
      await response.body?.cancel();
      throw new TypeError("Simulated loss of the decision response");
    } });
    await assert.rejects(interrupted.decideConsolidation(approval), { kind: "network" });
    assert.equal(responseStatus, 200);

    const saved = JSON.parse(await readFile(auditPath, "utf8"));
    await assert.rejects(client.decideConsolidation({
      ...saved.approval, userId: "fixture-" + randomUUID(),
    }), missing);
    const receipt = await client.decideConsolidation(saved.approval);
    const confirmedPath = join(auditDir, "confirmed.json");
    await writeFile(confirmedPath, JSON.stringify({ ...saved, receipt }), { flag: "wx", mode: 0o600 });
    await rename(confirmedPath, auditPath);
    const merged = await client.get(survivor);
    assert.equal(merged.revision, receipt.keepRevision);
    assert.equal(merged.sourceRef, sourceRef);
    assert.deepEqual(merged.evidenceRefs, mergedRefs);
    await assert.rejects(client.get(duplicate), missing);
    await assert.rejects(client.history(duplicate), missing);
    await assert.rejects(client.previewConsolidation(pair), missing);
    assert.deepEqual(await client.refreshProfile(profile), { attributes: [{
      key, value: "agenda", evidence: { id: keep.id, revision: merged.revision, sourceRef, evidenceRefs: mergedRefs },
    }] });

    const correctedRefs = ["Fixture.Correction"];
    const corrected = await client.update({ ...survivor, patch: {
      ifRevision: merged.revision, retainHistory: true, changeReason: "Review the corrected format",
      metadata: { profile: { [key]: "outline" } }, evidenceRefs: correctedRefs,
    } });
    const history = await client.history(survivor);
    assert.equal(history.currentRevision, corrected.revision);
    const [replaced, original] = history.items;
    assert.equal(replaced.revision, merged.revision);
    assert.deepEqual(replaced.evidenceRefs, mergedRefs);
    assert.equal(replaced.changeReason, "Review the corrected format");
    assert.equal(original.revision, preview.keep.revision);
    assert.deepEqual(original.evidenceRefs, keepRefs);
    assert.deepEqual(original.consolidatedFrom, { id: remove.id, revision: preview.remove.revision });
    assert.deepEqual(await client.refreshProfile(profile), { attributes: [{
      key, value: "outline", evidence: { id: keep.id, revision: corrected.revision, sourceRef, evidenceRefs: correctedRefs },
    }] });

    const confirmed = JSON.parse(await readFile(auditPath, "utf8"));
    assert.deepEqual(confirmed.receipt, receipt);
    assert.deepEqual(confirmed.inputs, {
      keep: { id: keep.id, revision: approval.keepRevision, evidenceRefs: keepRefs },
      remove: { id: remove.id, revision: approval.removeRevision, evidenceRefs: removeRefs, sourceRef },
    });

    await client.delete(survivor);
    await rm(auditPath);
    await assert.rejects(client.get(survivor), missing);
    await assert.rejects(client.history(survivor), missing);
    assert.deepEqual(await client.refreshProfile(profile), { attributes: [] });
    assert.deepEqual(await client.decideConsolidation(approval), receipt);
    assert.deepEqual(Object.keys(receipt).sort(), ["decision", "keepId", "keepRevision", "removeId"]);
    await assert.rejects(readFile(auditPath, "utf8"), { code: "ENOENT" });
    console.log(JSON.stringify({ attributed: true, replayed: true, purged: true }));
  } finally {
    if (auditDir) await rm(auditDir, { recursive: true, force: true });
    await client.delete({ userId, id: remove.id });
  }
} finally {
  await client.delete({ userId, id: keep.id });
}
JS
```

The app's review file preserves both inputs' references to `Fixture.Shared` and shows that the removed input supplied the legacy source. The current profile follows the survivor's corrected evidence. The example removes the review file when deleting the survivor and verifies that replay supplies only the receipt. It uses one workspace and one process with synthetic data. Use your app's authorized, durable storage for multiple workers or real records, and apply your deletion policy to pending reviews as well as confirmed ones. [Attribution and retention rules](../../docs/api.md#trace-evidence-across-consolidation).

## Implementation contract

- Provide documented commands or flags to run each step from the repository root. Exit nonzero on unexpected status. Print stable IDs and a sanitized error code when applicable.
- Read environment values only in the Node host. Use one reusable client through the public entry. Make one flow cover restore or configure, write and recall.
- Separate expected conditions such as an empty match from a configuration or transport failure. Document a cleanup command once implemented and keep it scoped to the record this example created.
- Keep the example narrow enough to audit in a few minutes, with no framework, auth provider, embeddings account or local database calls.

Try the [React example](../react/README.md) for a browser host integration and the [full dashboard](../../demo/README.md) for session switching and visual record management.

## Search a paraphrase

Set the existing example environment variables for a dedicated synthetic user and start a service with the [local embedding provider](../../services/memory/README.md#optional-semantic-search). Use the following Node SDK calls from the built workspace or an installed npm consumer.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createMemoryClient } from "@lucidllm/memory";

const userId = process.env.MEMORY_USER_ID;
const client = createMemoryClient({ baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY });
const query = "conditions for icy paths";
const added = [];
try {
  for (const text of ["I prefer winter hikes on frozen trails.", "The spare garage key is blue."]) {
    const receipt = await client.add({ userId, text });
    added.push(receipt.id);
    const record = await client.get({ userId, id: receipt.id });
    await client.indexMemory({ userId, id: record.id, ifRevision: record.revision });
  }
  const coverage = await client.semanticIndexCoverage({ userId });
  assert.deepEqual(coverage, { scannedCount: 2, indexedCount: 2, truncated: false });
  const lexical = await client.search({ userId, query, limit: 1 });
  const semantic = await client.search({ userId, query, mode: "semantic", limit: 1, explain: true });
  const lexicalFound = lexical.items[0]?.id === added[0];
  const semanticFound = semantic.items[0]?.id === added[0];
  assert.equal(lexicalFound, false);
  assert.equal(semanticFound, true);
  assert.equal(semantic.explanation?.matchedOn, "live_embedding");
  console.log(JSON.stringify({ lexicalFound, semanticFound, coverage }));
} finally {
  await Promise.all(added.map((id) => client.delete({ userId, id })));
}
JS
```

The example checks that both scoped records have current projections, compares the top result for one synthetic query and removes both indexed records. Ranking varies with the selected model. A disabled or failed provider returns `semantic_unavailable` on the explicit request.

## Restore semantic recall after consolidation

Use the existing environment variables for an empty synthetic user and a disposable service with the [local embedding provider](../../services/memory/README.md#optional-semantic-search). From the built workspace or an installed npm consumer, recover two approvals whose responses were lost. The second survivor is corrected by another writer before replay.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createMemoryClient } from "@lucidllm/memory";

const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const client = createMemoryClient(options);
const userId = process.env.MEMORY_USER_ID;
const stale = { status: 409, code: "revision_conflict" };
const missing = { status: 404, code: "not_found" };
const text = "Synthetic rebuild note";
const correctedText = "Synthetic revised rebuild note";
const query = "synthetic rebuild";
const coverage = () => client.semanticIndexCoverage({ userId });
const search = () => client.search({ userId, query, mode: "semantic" });
const counts = (scannedCount, indexedCount) => ({ scannedCount, indexedCount, truncated: false });

async function recoverApproval(correctBeforeReplay) {
  const ids = [];
  try {
    for (const evidenceRefs of [["Fixture.Keep"], ["Fixture.Remove"]]) {
      const { id } = await client.add({ userId, text, evidenceRefs });
      ids.push(id);
      const record = await client.get({ userId, id });
      await client.indexMemory({ userId, id, ifRevision: record.revision });
    }
    const [keepId, removeId] = ids;
    assert.deepEqual(await coverage(), counts(2, 2));
    assert.deepEqual(new Set((await search()).items.map(({ id }) => id)), new Set(ids));

    const pair = { userId, keepId, removeId };
    const { keep, remove } = await client.previewConsolidation(pair);
    const approval = { ...pair, keepRevision: keep.revision, removeRevision: remove.revision, decision: "approve" };

    let responseStatus;
    const interrupted = createMemoryClient({ ...options, fetch: async (...args) => {
      const response = await fetch(...args);
      responseStatus = response.status;
      await response.body?.cancel();
      throw new TypeError("Simulated loss of the committed approval response");
    } });
    await assert.rejects(interrupted.decideConsolidation(approval), { kind: "network" });
    assert.equal(responseStatus, 200);

    const survivor = { userId, id: keepId };
    const removed = { userId, id: removeId };
    assert.deepEqual(await coverage(), counts(1, 0));
    assert.deepEqual((await search()).items, []);
    assert.deepEqual((await client.search({ userId, query })).items.map(({ id }) => id), [keepId]);
    await assert.rejects(client.indexMemory({ ...survivor, ifRevision: keep.revision }), stale);
    await assert.rejects(client.indexMemory({ ...removed, ifRevision: remove.revision }), missing);

    let replacedRevision;
    if (correctBeforeReplay) {
      const merged = await client.get(survivor);
      replacedRevision = merged.revision;
      await client.update({ ...survivor, patch: {
        ifRevision: merged.revision, text: correctedText, evidenceRefs: merged.evidenceRefs,
      } });
    }

    const resumed = createMemoryClient(options);
    const receipt = await resumed.decideConsolidation(approval);
    assert.deepEqual(Object.keys(receipt).sort(), ["decision", "keepId", "keepRevision", "removeId"]);
    assert.equal(receipt.decision, "approve");
    assert.equal(receipt.keepId, keepId);
    assert.equal(receipt.removeId, removeId);
    assert.notEqual(receipt.keepRevision, keep.revision);
    let indexRevision = receipt.keepRevision;
    if (correctBeforeReplay) {
      assert.equal(receipt.keepRevision, replacedRevision);
      await assert.rejects(resumed.indexMemory({ ...survivor, ifRevision: indexRevision }), stale);
      const current = await resumed.get(survivor);
      assert.equal(current.text, correctedText);
      indexRevision = current.revision;
    }
    assert.deepEqual(await resumed.indexMemory({ ...survivor, ifRevision: indexRevision }), {
      id: keepId, revision: indexRevision,
    });
    const checkRecall = async () => {
      assert.deepEqual(await coverage(), counts(1, 1));
      const result = (await search()).items.map(({ id, revision }) => ({ id, revision }));
      assert.deepEqual(result, [{ id: keepId, revision: indexRevision }]);
    };
    await checkRecall();
    assert.deepEqual(await resumed.decideConsolidation(approval), receipt);
    await checkRecall();
  } finally {
    await Promise.all(ids.map((id) => client.delete({ userId, id })));
  }
}

await recoverApproval(false);
await recoverApproval(true);
assert.deepEqual(await coverage(), counts(0, 0));
console.log(JSON.stringify({ recovered: true, correctedSurvivorIndexed: true, replayPreservedRecall: true }));
JS
```

A live survivor whose revision still matches the approval receipt can be indexed immediately. If indexing returns `revision_conflict`, fetch the current scoped survivor and review whether it still belongs in the search before indexing. The receipt continues to identify the original decision. On `not_found`, confirm the scope and stop indexing the missing record. [Recovery procedure](../../docs/operations.md#restore-semantic-recall-after-consolidation).

## Diagnose empty filtered semantic search

Use a dedicated empty synthetic user and a disposable service configured with the [local embedding provider](../../services/memory/README.md#optional-semantic-search). This checks an interrupted rebuild by indexing 257 baseline records before the selected records. It submits synthetic text to the configured provider and runs from the built workspace or an installed npm consumer.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createMemoryClient } from "@lucidllm/memory";

const userId = process.env.MEMORY_USER_ID;
const client = createMemoryClient({ baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY });
const sourceRef = "Fixture.Semantic.Target";
const key = "Fixture.Cohort";
const value = "selected";
const added = [];

async function add(fields) {
  const receipt = await client.add({ userId, text: "Synthetic rebuild note", ...fields });
  added.push(receipt.id);
  return receipt;
}

function index({ id, revision }) {
  return client.indexMemory({ userId, id, ifRevision: revision });
}

async function matchingLiveRevisions({ sourceRef, createdFrom, metadataEquals }) {
  const matches = [];
  let cursor;
  do {
    const page = await client.list({ userId, limit: 100, cursor });
    for (const item of page.items) {
      if (item.sourceRef === sourceRef && item.createdAt >= createdFrom &&
          Object.hasOwn(item.metadata, metadataEquals.key) && item.metadata[metadataEquals.key] === metadataEquals.value) {
        matches.push({ id: item.id, revision: item.revision });
      }
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return matches;
}

assert.deepEqual((await client.list({ userId, limit: 1 })).items, []);
try {
  for (let count = 0; count < 257; count += 1) {
    const { id } = await add({ sourceRef: "Fixture.Semantic.Baseline" });
    await index(await client.get({ userId, id }));
  }
  const target = await add({ sourceRef, metadata: { [key]: value } });
  const second = await add({ sourceRef, metadata: { [key]: value } });
  await add({ sourceRef, metadata: { [key]: "Selected" } });

  const selector = { sourceRef, createdFrom: target.createdAt, metadataEquals: { key, value } };
  const emptySelector = { ...selector, metadataEquals: { key, value: "missing" } };
  const semantic = (filters) => client.search({ userId, query: "synthetic rebuild", mode: "semantic", ...filters });
  const coverage = await client.semanticIndexCoverage({ userId });
  assert.deepEqual(coverage, { scannedCount: 260, indexedCount: 257, truncated: false });
  await assert.rejects(semantic({ limit: 1 }), { status: 409, code: "semantic_scope_too_large" });
  assert.equal((await semantic(selector)).items.length, 0);
  assert.equal((await semantic(emptySelector)).items.length, 0);
  assert.equal((await semantic({ ...selector, createdFrom: "9999-01-01T00:00:00.000Z" })).items.length, 0);

  const inspect = (filters) => client.filteredSemanticIndexCoverage({ userId, ...filters });
  const selectedCoverage = await inspect(selector);
  const emptyCoverage = await inspect(emptySelector);
  assert.deepEqual(selectedCoverage, { scannedCount: 260, matchingCount: 2, indexedCount: 0, truncated: false });
  assert.deepEqual(emptyCoverage, { scannedCount: 260, matchingCount: 0, indexedCount: 0, truncated: false });

  const pending = await matchingLiveRevisions(selector);
  const trulyEmpty = await matchingLiveRevisions(emptySelector);
  assert.equal(pending.length, 2);
  assert.equal(trulyEmpty.length, 0);
  const targetRevision = pending.find(({ id }) => id === target.id);
  const secondRevision = pending.find(({ id }) => id === second.id);
  assert.ok(targetRevision && secondRevision);

  const receipt = await index(targetRevision);
  assert.deepEqual(await index(targetRevision), receipt);
  assert.equal(receipt.revision, targetRevision.revision);
  const partial = (await semantic(selector)).items;
  assert.deepEqual(partial.map(({ id }) => id), [target.id]);

  await client.update({ userId, id: second.id, patch: { ifRevision: secondRevision.revision, text: "Synthetic revised rebuild note" } });
  await assert.rejects(index(secondRevision), { status: 409, code: "revision_conflict" });
  const current = (await matchingLiveRevisions(selector)).find(({ id }) => id === second.id);
  assert.ok(current);
  assert.notEqual(current.revision, secondRevision.revision);
  assert.deepEqual(await index(current), current);
  const rebuilt = (await semantic(selector)).items;
  assert.deepEqual(new Set(rebuilt.map(({ id }) => id)), new Set([target.id, second.id]));

  await client.delete({ userId, id: second.id });
  await assert.rejects(index(current), { status: 404, code: "not_found" });
  assert.deepEqual((await semantic(selector)).items.map(({ id }) => id), [target.id]);
  assert.deepEqual(await inspect(selector), { scannedCount: 259, matchingCount: 1, indexedCount: 1, truncated: false });
  console.log(JSON.stringify({ coverage, selectedCoverage, emptyCoverage,
    partialResults: partial.length, rebuiltResults: rebuilt.length }));
} finally {
  for (const id of added) await client.delete({ userId, id });
}
JS
```

Both initial filtered searches return zero results. Filtered coverage reports two unindexed matches for one selector and confirms that the other selection is empty. The scoped list audit identifies the two live revisions to reconcile. Successful guarded receipts bring the first selector to two results after the edit is reconciled. The 256-candidate limit applies after filtering to current compatible projections. List reads full records, so keep memory content out of logs and checkpoint only the selected IDs and revisions, their receipts, and the service configuration identity. Each page observes current state. Reconcile against a fresh traversal before relying on coverage while writes continue. [Operator procedure](../../docs/operations.md#diagnose-empty-filtered-semantic-results).

## Preview scoped retention

Use the existing environment settings and a dedicated synthetic user. Two reviewers select overlapping batches. The first approval commits and the example drops its response before the client can read the receipt. A second client replays the saved request, then previews fresh revisions after an edit and a separate deletion. The example holds one candidate and approves the other eligible records. It prints counts and removes its synthetic live records.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createMemoryClient } from "@lucidllm/memory";

const userId = process.env.MEMORY_USER_ID;
const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const client = createMemoryClient(options);
const sourceRef = "Fixture.Retention-" + randomUUID();
const metadata = { "Fixture.Class": "temporary" };
const added = [];
async function add(fields) {
  const receipt = await client.add({ userId, text: "Synthetic retention note", sourceRef, metadata: fields });
  added.push(receipt);
  return receipt;
}
const item = ({ id, revision }) => ({ id, revision });

try {
  const reclassified = await add({ "Fixture.Class": "keep" });
  for (let count = 0; count < 4; count += 1) await add(metadata);
  const cutoff = () => added.map(({ createdAt }) => createdAt).sort().at(-1);
  const selector = { userId, sourceRef, createdThrough: cutoff(),
    metadataEquals: { key: "Fixture.Class", value: "temporary" } };
  const review = await client.previewRetention(selector);
  assert.equal(review.items.length, 4);
  const [first, shared, edited, removed] = review.items;
  const approval = { ...selector, items: [first, shared].map(item) };
  const overlappingApproval = { ...selector, items: [shared, edited].map(item) };

  // In a worker, persist the approved request before sending it.
  const checkpoint = JSON.stringify(approval);
  let committedStatus;
  const interrupted = createMemoryClient({ ...options, fetch: async (...args) => {
    const response = await fetch(...args);
    committedStatus = response.status;
    await response.body?.cancel();
    throw new TypeError("Simulated loss of the apply response");
  } });
  await assert.rejects(interrupted.applyRetention(approval), { kind: "network" });
  assert.equal(committedStatus, 200);
  await assert.rejects(client.applyRetention(overlappingApproval), { status: 404, code: "not_found" });
  assert.equal((await client.get({ userId, id: edited.id })).revision, edited.revision);

  const resumed = createMemoryClient(options);
  const receipt = await resumed.applyRetention(JSON.parse(checkpoint));
  assert.deepEqual(receipt.deletedIds, [first.id, shared.id].sort());
  const updated = await resumed.update({ userId, id: edited.id, patch: {
    text: "Synthetic correction during review", ifRevision: edited.revision,
  } });
  await assert.rejects(resumed.applyRetention({ ...selector, items: [edited, removed].map(item) }),
    { status: 409, code: "revision_conflict" });
  assert.equal((await resumed.get({ userId, id: removed.id })).revision, removed.revision);
  await resumed.delete({ userId, id: removed.id });

  const newlyMatching = await resumed.update({ userId, id: reclassified.id, patch: {
    metadata, ifRevision: reclassified.id,
  } });
  assert.deepEqual(new Set((await resumed.previewRetention(selector)).items.map(item)),
    new Set([item(updated), item(newlyMatching)]));
  const newlyCreated = await add(metadata);
  const next = { ...selector, createdThrough: cutoff() };
  const fresh = await resumed.previewRetention(next);
  assert.deepEqual(new Set(fresh.items.map(item)), new Set([
    item(updated), item(newlyMatching), { id: newlyCreated.id, revision: newlyCreated.id },
  ]));

  const [held, ...selected] = fresh.items;
  const narrow = { items: [held], hasMore: true };
  assert.deepEqual(await resumed.previewRetention({ ...next, limit: 1 }), narrow);
  assert.deepEqual(await resumed.previewRetention({ ...next, limit: 1 }), narrow);
  const nextReceipt = await resumed.applyRetention({ ...next, items: selected.map(item) });
  assert.deepEqual(nextReceipt.deletedIds, selected.map(({ id }) => id).sort());
  assert.deepEqual(await resumed.previewRetention(next), { items: [held], hasMore: false });
  console.log(JSON.stringify({ replayed: receipt.deletedIds.length, reviewedAgain: fresh.items.length, deferred: 1 }));
} finally {
  await Promise.all(added.map(({ id }) => client.delete({ userId, id })));
}
JS
```

The [retention contract](../../docs/api.md#preview-scoped-retention) defines scope, ordering, retries and limits. Apply requires schema revision 10. The [operator procedure](../../docs/operations.md#resume-recurring-retention-reviews) explains what a worker should record and how to handle deferred candidates.

## Review retention past a full batch of deferred records

Use a dedicated synthetic user on the local schema-10 service. This example holds the first 100 eligible records and follows the preview cursor to review two more. It compares the transfer with two full-record list pages. It changes one record between review and approval and checks that the stale batch leaves both records live. A fresh continuation then finds the one still eligible. The example prints counts and response body byte sizes and removes its fixtures.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createMemoryClient } from "@lucidllm/memory";

const userId = process.env.MEMORY_USER_ID;
const otherUser = userId + "-other";
const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const client = createMemoryClient(options);
const sourceRef = "Fixture.Retention-" + randomUUID();
const metadataEquals = { key: "Fixture.Class", value: "temporary" };
const metadata = { [metadataEquals.key]: metadataEquals.value, padding: "x".repeat(1024) };
const keptMetadata = { ...metadata, [metadataEquals.key]: "keep" };
const fixtures = [];
async function add(scope = userId, source = sourceRef, fields = metadata) {
  const receipt = await client.add({ userId: scope, sourceRef: source, metadata: fields,
    text: "Synthetic retention note" });
  fixtures.push({ userId: scope, id: receipt.id });
  return receipt;
}
const item = ({ id, revision }) => ({ id, revision });
const bytes = { list: 0, preview: 0 };
const reader = createMemoryClient({ ...options, fetch: async (url, init) => {
  const response = await fetch(url, init);
  const path = new URL(url).pathname;
  if (response.ok && path === "/v1/memories") {
    bytes.list += (await response.clone().arrayBuffer()).byteLength;
  }
  if (response.ok && path === "/v1/memories/retention/preview") {
    bytes.preview += (await response.clone().arrayBuffer()).byteLength;
  }
  return response;
} });

try {
  const eligible = [];
  for (let count = 0; count < 102; count += 1) eligible.push(await add());
  await add(userId, sourceRef + "-other");
  await add(userId, sourceRef, keptMetadata);
  await add(otherUser);
  const deleted = await add();
  await client.delete({ userId, id: deleted.id });
  const createdThrough = deleted.createdAt;
  const selector = { userId, createdThrough, sourceRef, metadataEquals };
  const preview = await reader.previewRetention({ ...selector, limit: 100 });
  assert.equal(preview.items.length, 100);
  assert.equal(preview.hasMore, true);
  assert.deepEqual(await client.previewRetention({ ...selector, limit: 100 }), preview);
  const deferred = new Set(preview.items.map(({ id }) => id));
  const expected = eligible.map(({ id }) => id).filter((id) => !deferred.has(id)).sort();
  const previewBytes = bytes.preview;
  const head = await reader.previewRetention({ ...selector, limit: 100, cursor: null });
  assert.deepEqual(head.items, preview.items);
  assert.equal(typeof head.nextCursor, "string");
  const tail = await reader.previewRetention({ ...selector, cursor: head.nextCursor });
  assert.equal(tail.nextCursor, null);
  assert.deepEqual(tail.items.map(({ id }) => id).sort(), expected);
  const pagedBytes = bytes.preview - previewBytes;

  // The list fallback uses the same selector and skips the reviewed, deferred IDs.
  async function reviewRemaining() {
    const candidates = [];
    let cursor;
    let pages = 0;
    do {
      const page = await reader.list({ userId, limit: 100, cursor });
      for (const record of page.items) {
        if (record.createdAt <= createdThrough && record.sourceRef === sourceRef &&
            Object.hasOwn(record.metadata, metadataEquals.key) &&
            record.metadata[metadataEquals.key] === metadataEquals.value && !deferred.has(record.id)) {
          candidates.push(item(record));
        }
      }
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor !== undefined);
    return { candidates, pages };
  }

  const listed = await reviewRemaining();
  const listBytes = bytes.list;
  assert.deepEqual(listed.candidates.map(({ id }) => id).sort(), expected);
  assert.equal(listed.pages, 2);
  const candidates = tail.items.map(item);
  const [changed, unaffected] = candidates;
  const updated = await client.update({ userId, id: changed.id,
    patch: { metadata: keptMetadata, ifRevision: changed.revision } });
  await assert.rejects(client.applyRetention({ ...selector, items: candidates }),
    { status: 409, code: "revision_conflict" });
  await assert.rejects(client.applyRetention({ ...selector, items: [item(updated), unaffected] }),
    { status: 409, code: "retention_conflict" });
  assert.equal((await client.get({ userId, id: unaffected.id })).revision, unaffected.revision);
  assert.equal((await client.get({ userId, id: changed.id })).revision, updated.revision);

  const refreshed = await client.previewRetention({ ...selector, cursor: head.nextCursor });
  assert.equal(refreshed.nextCursor, null);
  assert.deepEqual(refreshed.items.map(item), [unaffected]);
  const approval = { ...selector, items: refreshed.items.map(item) };
  const receipt = await client.applyRetention(approval);
  assert.deepEqual(receipt.deletedIds, [unaffected.id]);
  assert.deepEqual(await client.applyRetention(approval), receipt);
  assert.deepEqual(await client.previewRetention({ ...selector, limit: 100 }),
    { items: preview.items, hasMore: false });
  console.log(JSON.stringify({ deferred: deferred.size, pages: listed.pages, deleted: receipt.deletedIds.length,
    previewBytes, pagedBytes, listBytes }));
} finally {
  for (const fixture of fixtures) await client.delete(fixture);
}
JS
```

Both list requests return full records. The example reports the response bytes for the first single-batch preview, the two paged previews and the two list pages. Each page has its own read snapshot. [Operator procedure](../../docs/operations.md#resume-recurring-retention-reviews).

## Keep application-held records out of retention

Use the same local schema-10 service and a dedicated empty synthetic user. The example stores a positive eligibility label alongside the app's record class. It compares a compact review with an audit of the same cohort, places a hold between preview and approval, and releases an older record before starting a new sweep. It prints synthetic counts and response body sizes and removes the records it creates. [Operator procedure](../../docs/operations.md#exclude-application-held-records).

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createMemoryClient } from "@lucidllm/memory";

const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const writer = createMemoryClient(options);
const userId = process.env.MEMORY_USER_ID;
const otherUser = userId + "-other";
const sourceRef = "Fixture.RetentionHold-" + randomUUID();
const classKey = "Fixture.Class";
const policyKey = "Fixture.RetentionPolicy";
const eligible = "temporary:eligible";
const held = "temporary:held";
const transfer = { classPreview: { requests: 0, bytes: 0 }, list: { requests: 0, bytes: 0 },
  eligiblePreview: { requests: 0, bytes: 0 } };
function measuredClient(counts) {
  return createMemoryClient({ ...options, fetch: async (url, init) => {
    const response = await fetch(url, init);
    if (response.ok) {
      counts.requests += 1;
      counts.bytes += (await response.clone().arrayBuffer()).byteLength;
    }
    return response;
  } });
}

const fixtures = [];
const metadata = { [classKey]: "temporary", padding: "x".repeat(1024) };
async function add(fields, source = sourceRef, scope = userId) {
  const receipt = await writer.add({ userId: scope, sourceRef: source,
    metadata: { ...metadata, ...fields }, evidenceRefs: ["Fixture.HoldEvidence"],
    text: "Synthetic retention hold note" });
  fixtures.push({ userId: scope, id: receipt.id });
  return receipt;
}
const item = ({ id, revision }) => ({ id, revision });
const ids = (records) => records.map(({ id }) => id).sort();
async function setPolicy(record, value) {
  return writer.update({ userId, id: record.id,
    patch: { ifRevision: record.revision, metadata: { ...record.metadata, [policyKey]: value },
      evidenceRefs: record.evidenceRefs ?? [], retainHistory: true } });
}

try {
  const initiallyHeld = [];
  for (let count = 0; count < 100; count += 1) {
    initiallyHeld.push(await add({ [policyKey]: held }));
  }
  const racing = await add({ [policyKey]: eligible });
  const unaffected = await add({ [policyKey]: eligible });
  const unlabeled = await add({});
  const otherClass = await add({ [classKey]: "durable", [policyKey]: "durable:eligible" });
  const otherSource = await add({ [policyKey]: eligible }, sourceRef + "-other");
  const other = await add({ [policyKey]: eligible }, sourceRef, otherUser);
  const base = { userId, sourceRef, createdThrough: other.createdAt };
  const byClass = { ...base, metadataEquals: { key: classKey, value: "temporary" } };
  const byEligibility = { ...base, metadataEquals: { key: policyKey, value: eligible } };

  const classReader = measuredClient(transfer.classPreview);
  const head = await classReader.previewRetention({ ...byClass, limit: 100, cursor: null });
  assert.deepEqual(ids(head.items), ids(initiallyHeld));
  assert.equal(typeof head.nextCursor, "string");
  const tail = await classReader.previewRetention({ ...byClass, cursor: head.nextCursor });
  assert.equal(tail.nextCursor, null);
  assert.deepEqual(ids(tail.items), ids([racing, unaffected, unlabeled]));

  const listReader = measuredClient(transfer.list);
  const locallyEligible = [];
  let cursor;
  do {
    const page = await listReader.list({ userId, limit: 100, cursor });
    for (const record of page.items) {
      if (record.createdAt <= base.createdThrough && record.sourceRef === sourceRef &&
          record.metadata[classKey] === "temporary" && record.metadata[policyKey] === eligible) {
        locallyEligible.push(item(record));
      }
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);

  const reader = measuredClient(transfer.eligiblePreview);
  const reviewed = await reader.previewRetention({ ...byEligibility, cursor: null });
  assert.equal(reviewed.nextCursor, null);
  assert.deepEqual(ids(reviewed.items), ids([racing, unaffected]));
  assert.deepEqual(reviewed.items.map(item).sort((a, b) => a.id.localeCompare(b.id)),
    locallyEligible.sort((a, b) => a.id.localeCompare(b.id)));
  const anchor = await writer.previewRetention({ ...byEligibility, limit: 1, cursor: null });
  assert.equal(typeof anchor.nextCursor, "string");

  const beforeHold = await writer.get({ userId, id: racing.id });
  const newlyHeld = await setPolicy(beforeHold, held);
  assert.deepEqual(newlyHeld.evidenceRefs, beforeHold.evidenceRefs);
  const { items: [prior] } = await writer.history({ userId, id: racing.id });
  assert.equal(prior.revision, beforeHold.revision);
  assert.deepEqual(prior.evidenceRefs, beforeHold.evidenceRefs);
  const approval = { ...byEligibility, items: reviewed.items.map(item) };
  await assert.rejects(writer.applyRetention(approval), { status: 409, code: "revision_conflict" });
  const stillLive = await writer.get({ userId, id: unaffected.id });
  await assert.rejects(writer.applyRetention({ ...byEligibility, items: [item(newlyHeld), item(stillLive)] }),
    { status: 409, code: "retention_conflict" });

  const fresh = await writer.previewRetention({ ...byEligibility, cursor: null });
  assert.deepEqual(fresh.items.map(item), [item(stillLive)]);
  assert.deepEqual((await writer.applyRetention({ ...byEligibility, items: fresh.items.map(item) })).deletedIds,
    [unaffected.id]);
  assert.deepEqual((await writer.previewRetention(byEligibility)).items, []);

  const oldestHeld = await writer.get({ userId, id: initiallyHeld[0].id });
  const released = await setPolicy(oldestHeld, eligible);
  const continued = await writer.previewRetention({ ...byEligibility, cursor: anchor.nextCursor });
  assert.deepEqual(continued.items, []);
  const nextSweep = await writer.previewRetention({ ...byEligibility, cursor: null });
  assert.deepEqual(nextSweep.items.map(item), [item(released)]);
  assert.deepEqual((await writer.applyRetention({ ...byEligibility, items: nextSweep.items.map(item) })).deletedIds,
    [released.id]);
  assert.equal((await writer.get({ userId, id: racing.id })).metadata[policyKey], held);
  for (const { id } of [unlabeled, otherClass, otherSource]) await writer.get({ userId, id });
  await writer.get({ userId: otherUser, id: other.id });

  console.log(JSON.stringify({ initiallyHeld: initiallyHeld.length, heldAfterReview: 1, released: 1, transfer }));
} finally {
  for (const fixture of fixtures) await writer.delete(fixture);
}
JS
```

## Refresh a derived profile

With the same local service on schema revision 10 and the same `MEMORY_*` variables, run this from the repository root. Two SDK clients stand in for a session reader and a writer. They use a unique field to check what happens when a source is superseded, corrected or deleted. Success prints `{"verified":true}` after cleanup.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createMemoryClient } from "@lucidllm/memory";

const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const reader = createMemoryClient(options);
const writer = createMemoryClient(options);
const userId = process.env.MEMORY_USER_ID;
const key = "meeting_format_" + randomUUID();
const input = { userId, keys: [key] };
const added = [];
async function save(value, source) {
  const record = await writer.add({
    userId, text: "Synthetic meeting format preference",
    metadata: { profile: { [key]: value } }, evidenceRefs: [source],
  });
  added.push(record.id);
  return record.id;
}
function expected(value, id, revision, source) {
  return { attributes: [{ key, value, evidence: { id, revision, evidenceRefs: [source] } }] };
}

try {
  let sessionProfile = await reader.refreshProfile(input);
  assert.deepEqual(sessionProfile, { attributes: [] });

  const fallbackId = await save("outline", "Fixture.Original-Note");
  const fallback = expected("outline", fallbackId, fallbackId, "Fixture.Original-Note");
  sessionProfile = await reader.refreshProfile(input);
  assert.deepEqual(sessionProfile, fallback);

  const winnerId = await save("agenda", "Fixture.Newer-Note");
  const agenda = expected("agenda", winnerId, winnerId, "Fixture.Newer-Note");
  const savedEvidence = sessionProfile.attributes[0].evidence;
  assert.equal((await reader.get({ userId, id: savedEvidence.id })).revision, savedEvidence.revision);
  sessionProfile = await reader.refreshProfile(input);
  assert.deepEqual(sessionProfile, agenda);

  const corrected = await writer.update({ userId, id: winnerId, patch: {
    metadata: { profile: { [key]: null } }, ifRevision: winnerId, retainHistory: true,
    evidenceRefs: ["Fixture.Correction"],
  } });
  const reviewed = sessionProfile.attributes[0].evidence;
  assert.notEqual((await reader.get({ userId, id: reviewed.id })).revision, reviewed.revision);
  sessionProfile = await reader.refreshProfile(input);
  assert.deepEqual(sessionProfile, fallback);

  const restored = await writer.update({ userId, id: winnerId, patch: {
    metadata: { profile: { [key]: "brief" } }, ifRevision: corrected.revision,
    evidenceRefs: ["Fixture.Replacement"],
  } });
  sessionProfile = await reader.refreshProfile(input);
  assert.deepEqual(sessionProfile, expected("brief", winnerId, restored.revision, "Fixture.Replacement"));

  await writer.delete({ userId, id: winnerId });
  const deletedEvidence = sessionProfile.attributes[0].evidence;
  await assert.rejects(reader.get({ userId, id: deletedEvidence.id }),
    (error) => error.status === 404 && error.code === "not_found");
  sessionProfile = await reader.refreshProfile(input);
  assert.deepEqual(sessionProfile, fallback);

  await writer.delete({ userId, id: fallbackId });
  sessionProfile = await reader.refreshProfile(input);
  assert.deepEqual(sessionProfile, { attributes: [] });
} finally {
  await Promise.all(added.map((id) => writer.delete({ userId, id })));
}
console.log(JSON.stringify({ verified: true }));
JS
```

Use a refresh to replace the session's selected-field projection, including when the result is empty. A matching evidence revision confirms that source version at the time of the lookup. A more recent qualifying source may already have taken its place in the profile. See [profile freshness and evidence inspection](../../docs/api.md#refresh-a-derived-profile).

## Withdraw one field from personalization

Use the same local setup, schema revision 10 and a dedicated synthetic scope. Two SDK clients simulate a reviewer and another writer. This example withdraws one field from the application's session profile, then removes that key from reviewed live metadata. It leaves a digest preference and each record's other metadata intact. Success prints counts for the paginated review and reports that the field was hidden before cleanup finished.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createMemoryClient } from "@lucidllm/memory";

const options = { baseUrl: process.env.MEMORY_BASE_URL, apiKey: process.env.MEMORY_API_KEY };
const reader = createMemoryClient(options);
const writer = createMemoryClient(options);
const userId = process.env.MEMORY_USER_ID;
const otherUser = "fixture-profile-control-" + randomUUID();
const field = "meeting_format";
const digest = "send_digest";
const keys = [field, digest];
const fixtures = [];
const suppressed = new Set();
let reviewPages = 0;

async function save(profile, scopedUser = userId) {
  const { id } = await writer.add({
    userId: scopedUser, text: "Synthetic session settings.",
    metadata: { category: "settings", profile },
    evidenceRefs: ["Fixture.Settings"],
  });
  fixtures.push({ userId: scopedUser, id });
  return id;
}
async function refresh(scopedUser = userId, requested = keys) {
  const { attributes } = await reader.refreshProfile({ userId: scopedUser, keys: requested });
  return Object.fromEntries(attributes.map(({ key, value }) => [key, value]));
}
async function refreshSession() {
  const requested = keys.filter((key) => !suppressed.has(key));
  return requested.length === 0 ? {} : refresh(userId, requested);
}
async function reviewContributors(afterFirstPage) {
  const contributors = [];
  let cursor;
  do {
    const firstPage = cursor === undefined;
    const page = await reader.list({ userId, limit: 100, cursor });
    reviewPages += 1;
    contributors.push(...page.items.filter(({ metadata }) =>
      metadata.profile && typeof metadata.profile === "object" &&
      !Array.isArray(metadata.profile) && Object.hasOwn(metadata.profile, field)));
    cursor = page.nextCursor;
    if (firstPage && cursor) await afterFirstPage?.();
  } while (cursor);
  return contributors;
}
function edit(record, metadata, client = reader) {
  return client.update({ userId, id: record.id, patch: {
    metadata, ifRevision: record.revision,
    evidenceRefs: record.evidenceRefs ?? [], retainHistory: true,
  } });
}
function removeField(record) {
  const profile = { ...record.metadata.profile };
  delete profile[field];
  return edit(record, { ...record.metadata, profile });
}

try {
  const older = await reader.get({ userId, id: await save({ [field]: "outline", [digest]: true }) });
  const winner = await reader.get({ userId, id: await save({ [field]: "agenda" }) });
  for (let index = 0; index < 100; index += 1) await save({});
  await save({ [field]: "control" }, otherUser);
  let session = await refreshSession();
  assert.deepEqual(session, { [field]: "agenda", [digest]: true });

  // Replace the cached projection as soon as this application withdraws the field.
  suppressed.add(field);
  delete session[field];
  assert.deepEqual(session, { [digest]: true });
  session = await refreshSession();
  assert.deepEqual(session, { [digest]: true });

  await edit(winner, { ...winner.metadata, profile: { [field]: null } });
  assert.deepEqual(await refresh(), { [field]: "outline", [digest]: true });

  let late;
  const reviewed = await reviewContributors(async () => {
    late = await save({ [field]: "roundtable" });
  });
  assert.deepEqual(new Set(reviewed.map(({ id }) => id)), new Set([older.id, winner.id]));
  const concurrent = await edit(older, { ...older.metadata, label: "reviewed elsewhere" }, writer);
  await assert.rejects(removeField(reviewed.find(({ id }) => id === older.id)),
    { status: 409, code: "revision_conflict" });
  const edited = await removeField(concurrent);
  assert.deepEqual(edited.metadata, {
    category: "settings", label: "reviewed elsewhere", profile: { [digest]: true },
  });
  assert.deepEqual(edited.evidenceRefs, older.evidenceRefs);
  const { items } = await reader.history({ userId, id: older.id });
  assert.equal(items[0].metadata.profile[field], "outline");
  await removeField(reviewed.find(({ id }) => id === winner.id));

  assert.deepEqual(await refresh(), { [field]: "roundtable", [digest]: true });
  session = await refreshSession();
  assert.deepEqual(session, { [digest]: true });

  const remaining = await reviewContributors();
  assert.deepEqual(remaining.map(({ id }) => id), [late]);
  await removeField(remaining[0]);
  assert.deepEqual(await refresh(), { [digest]: true });
  assert.deepEqual(await refresh(otherUser), { [field]: "control" });
  suppressed.add(digest);
  assert.deepEqual(await refreshSession(), {});
  assert.equal(reviewPages, 4);
} finally {
  for (const fixture of fixtures) await writer.delete(fixture);
}
console.log(JSON.stringify({ reviewPages, contributorsEdited: 3, staleGuardRejected: true, hiddenDuringReview: true }));
JS
```

Store the withdrawn keys with your application's authorized workspace and user before rebuilding session context. Apply the policy to every profile request and discard those fields from previously assembled context. When all keys are withdrawn, use an empty projection locally. This covers your application's personalization even when another writer adds supporting memory. A cleanup sweep can still miss a concurrent addition. See the [profile withdrawal rules](../../docs/api.md#withdraw-a-profile-field).
