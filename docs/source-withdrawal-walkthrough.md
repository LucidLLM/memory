# Review and verify a source withdrawal

This example uses the TypeScript SDK to show what happens when a source no longer supports the facts LucidLLM Memory recalls. You review the proposed changes before applying them, then verify which facts and profile fields remain.

## Run the example

Use Node.js 24, npm, and a disposable LucidLLM Memory 1.1.1 service backed by PostgreSQL 16 on schema 11. Follow the [self-hosted setup](getting-started.md) or the [v1.1.1 Compose instructions](https://github.com/LucidLLM/memory/blob/v1.1.1/docs/operations.md#local-compose-install). The example runs in a trusted terminal and uses keyword search.

Check out the same release in the terminal where you will run the example. Set `MEMORY_BASE_URL` to the service address and supply its bearer as `MEMORY_API_KEY` through your terminal environment. Keep the bearer out of source files and browser code.

```sh
git clone --branch v1.1.1 https://github.com/LucidLLM/memory.git
cd memory
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm run build:examples
export MEMORY_BASE_URL=http://127.0.0.1:8787
node examples/plain/dist/withdraw-evidence.js
```

Adjust the example address if your service uses a different loopback port. See the [runnable TypeScript source](https://github.com/LucidLLM/memory/blob/v1.1.1/examples/plain/src/withdraw-evidence.ts).

## Review the proposed changes

The example generates a fresh synthetic user. It saves both facts with `client.add` and associates each fact with its evidence IDs.

| Synthetic fact | Evidence before withdrawal | Proposed action |
| --- | --- | --- |
| Route invoices to the temporary red queue. | `Synthetic.Ticket-24` | Delete because its only evidence is withdrawn. |
| Customer updates require a one-page summary. | `Synthetic.Ticket-24`, `Synthetic.Approved-Policy` | Keep with `Synthetic.Approved-Policy`. |

The example calls `client.previewEvidenceWithdrawal({ userId, evidenceRef })` for `Synthetic.Ticket-24`. It displays the proposed actions and verifies that both records are still searchable. Press Enter to cancel or type `WITHDRAW` to apply the reviewed changes.

## Verify what remains

After approval, the example sends the preview’s reviewed IDs, revision guards, and opaque token using the same user and evidence ID.

```ts
const items = preview.items.map(({ id, revision }) => ({ id, revision }));
const receipt = await client.applyEvidenceWithdrawal({
  userId,
  evidenceRef,
  items,
  reviewToken: preview.reviewToken,
});
```

The receipt identifies the removed record in `deletedIds` and the independently supported record in `keptIds`. The example then checks that:

- `client.search` finds nothing for “invoices” and still recalls the one-page summary with its independent evidence.
- `client.refreshProfile` retains `update_summary: "one page"` and drops `invoice_route`.
- `client.lookupEvidence` returns an empty result for `Synthetic.Ticket-24`.

Successful verification prints these two lines.

```text
Verified withdrawn-only fact is absent from recall and profile.
Verified independently supported fact is still recalled with its remaining evidence.
```

The example cleans up its synthetic records after either approval or cancellation. An approved withdrawal also leaves a durable marker scoped to the synthetic user, so run it on a disposable service. See the [TypeScript SDK reference](sdk-typescript.md) and the [HTTP contract](api.md#preview-and-apply-an-evidence-withdrawal) for the full request and response behavior.

For a development service on schema 13 or later, use the [independently held checkpoint procedure](operations.md#verify-a-withdrawal-against-an-independently-held-checkpoint) to verify an audit event against the original receipt.
