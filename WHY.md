# Why LucidLLM Memory?

A support ticket tells an assistant where to route invoices and how to format customer updates. A week later, the team withdraws the ticket. **Which instructions should the assistant forget?**

Deleting both would lose a reporting requirement that still applies. Keeping both could send the next invoice to the wrong place.

LucidLLM Memory gives your application a way to answer that question. You link facts to the evidence that supports them, review the impact of a correction, and verify what changed. The memory lives in PostgreSQL under your control, so it can outlast a conversation, an agent, or a change of model.

## Withdraw one source without losing good information

In the [source withdrawal walkthrough](docs/source-withdrawal-walkthrough.md), the application saves two instructions for one user. The ticket supports both. An approved policy also supports the second.

| Saved instruction | Supporting evidence | After the ticket is withdrawn |
| --- | --- | --- |
| Route invoices to the temporary red queue. | Ticket only | Remove the instruction. |
| Include a one-page summary in customer updates. | Ticket and approved policy | Keep the instruction with the policy as its remaining source. |

Before you approve the withdrawal, you can preview how it will affect live records and retained revisions. If someone edits a reviewed record in the meantime, the service rejects the stale approval so you can review the new state.

After approval, a search for “invoices” comes back empty. The refreshed customer profile still calls for a one-page summary. The service also rejects attempts to attach the withdrawn evidence ID again for that user in that workspace.

## What you can verify

**Did the correction go through?** The service commits the withdrawal, its receipt, and one audit event in a single transaction. If the connection drops after approval, an authorized retry of the same request returns the original receipt without repeating the change.

**Who authorized it?** The audit event identifies the account or service whose credential authorized the change. If several people share an application, the application must record which person approved it. An auditor can [verify the withdrawal offline](docs/operations.md#verify-a-withdrawal-against-an-independently-held-checkpoint) against a signed checkpoint held outside the database, without reading the memory text. Verification covers events through that checkpoint.

**Which memories were in a search response?** A search might return ten results while your application sends only two to the model. With [lexical recall receipts](docs/operations.md#enable-lexical-recall-receipts) enabled, the service records all ten revision IDs in order before sending the response. The receipt omits the query and result text. Your application can [record which two it selected](examples/plain/README.md#correlate-a-lexical-recall-receipt-with-a-model-invocation) under the same request ID.

## What stays under your control

- **What gets saved.** Your application chooses the facts and supplies their evidence IDs. Saving, editing, and keyword search work without model credentials.
- **Who gets access.** The service derives the workspace from the credential. Your backend authenticates the user and supplies the authorized user ID. A [scoped auditor](docs/api.md#credential-roles) can inspect audit evidence without access to memory content.
- **How long history stays available.** You can configure [history windows and holds](docs/operations.md#configure-a-history-read-window). Copies in application caches, exports, and backups have their own [recovery and retention requirements](docs/operations.md#backups-restores-and-retention).

[Run the two-instruction example](docs/source-withdrawal-walkthrough.md) or [save and search your first memory](docs/getting-started.md).
