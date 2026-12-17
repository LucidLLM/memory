# Demo dashboard

Run the dashboard with `npm run demo:dev:web` after starting the BFF, or build its Vite assets with `npm run build:demo`. See [workspace verification](../../docs/development.md#install-and-build).

The React 18.3.1 and Vite 6.4.4 dashboard is the browser UI for the [full demo](../../docs/demo.md). It uses public React bindings and the browser transport through the [demo host](../server/README.md).

## Browser integration

- Construct the host transport with `createHostMemoryClient` from `@lucidllm/memory/browser` and the relative `/api/memory` base path. Use the host's existing same-origin session when sending requests.
- Supply that client through `MemoryProvider` from `@lucidllm/memory-react`. Use `useMemorySearch` for the retrieval view and `useMemoryClient` for direct access to documented operations.
- Use public host session endpoints for initialization, alias selection and session end. Persist app memory through the API. Keep local UI state for forms, routing and view preferences.
- Keep Vite public configuration limited to browser-safe values. The development proxy target is host configuration. Service credentials and database options live in the private process environments.
- Use the public contract's status and error vocabulary for user-facing behavior. Show concise human-readable text and the request identifier on a failure where available.

The [TypeScript SDK guide](../../docs/sdk-typescript.md) defines the exact imports, shapes and client options. The [API reference](../../docs/api.md) defines operations and error semantics.

## Screens and interactions

| Surface | Required experience |
| --- | --- |
| Session selection | Explain the local fixture identities. Show sign-in, sign-out and switch controls and always display the current alias during editing |
| Remember | Enter text and supported optional fields with visible validation. Disable accidental duplicate submission while pending and show the committed record on success |
| Recall | Search inside the current user scope. Provide a loading state, keyboard-accessible results and a clear empty state. Show the current query, any submitted creation date in UTC, the selected metadata filter, and selected records |
| Manage | List and inspect records with identified edit and delete controls. Keep the current record visible if a mutation fails. Confirm deletion and update the list, detail and search view on success |
| Context preview | If included, list the record IDs and excerpts used. Render preview text as text. Label the preview as a set of selected memories for a host LLM, with no implied model call |
| [Response style](../../docs/demo.md#check-response-style) | Show the read button only when the session enables both the assistant and preference lookup. Validate the host reply with the shared contract schemas and clear it on a new check, successful dashboard change or identity switch. |
| [Preview response style deletion](../../docs/demo.md#preview-response-style-deletion) | Require both review and deletion preview flags and a live result from **Check response style**. Show the warning only when the host returns the same ID, revision and text with the expected warning. The preview cannot approve or execute a deletion. |
| [Prepare and cancel a deletion review](../../docs/demo.md#prepare-and-cancel-a-deletion-review) | Require `preferenceDeleteReview: true` and an exact deletion preview. Verify the action, current record, warning and deadline. Keep the cancellation handle in component state. Never offer save confirmation for a deletion review. |
| [Review a proposed response style](../../docs/demo.md#prepare-a-response-style-review) | Require the additional review flag. Show the proposal beside a fresh lookup and the expiry time. Keep the cancellation handle in component state only. Preparing or cancelling never applies the proposal. |
| [Confirm and recover a response style](../../docs/demo.md#confirm-and-recover-a-response-style) | Require the host confirmation flag and a prepared comparison. Send only the handle. Keep uncertain outcomes available for explicit reconciliation in this session. Distinguish the committed receipt from a fresh lookup. If an earlier confirmation blocks preparation, direct users to the original page or the operator. Keep the handle on the original page. |
| Service state | Render invalid session, unavailable service and recoverable request failure distinctly. Offer retry for normal reads and route uncertain writes through the documented reconciliation path |

On identity change, clear identity-scoped lists, query results, selected record details and caches. Abort pending requests when possible and ignore stale completions. Bind pending writes to the initiating session. Render memory text and metadata safely as text. Form controls need visible labels. Keyboard operators must be able to reach all actions and remain oriented when a failure or confirmation dialog appears.

## Acceptance

- A fresh page opens with access to the local demo identity launcher.
- Saving, listing, searching, editing and deleting hit the public SDK path for each operation. Browser network requests resolve through the demo host on the frontend origin.
- A blank form and an empty result show distinct states. A failed read and a failed write show distinct recovery actions.
- Fresh browser context proves durable recall for the same alias. Interleaved requests across an alias switch cannot render data from the previous identity.
- Browser network traces and the built frontend contain zero Memory service bearer credentials or database connection settings.
- The demo adds no external provider setup to the first-run walkthrough.
