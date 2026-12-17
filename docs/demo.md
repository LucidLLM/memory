# Full dashboard demo

Run the Phase 1C dashboard with Node.js 24, npm, PostgreSQL 16 and synthetic input. The browser calls a dedicated application host, which uses the public TypeScript SDK to reach Memory.

For a local assistant using the same service, try the [read-only MCP search example](../examples/mcp/README.md) or [run its LangGraph workflow](../examples/mcp/README.md#run-the-langgraph-example). Run either example on its own or [enable the dashboard assistant](#enable-the-dashboard-assistant).

## Host, service and storage

```mermaid
sequenceDiagram
  participant Browser as React dashboard
  participant Host as Express demo host
  participant API as Memory service
  participant DB as PostgreSQL
  Browser->>Host: Save memory in active session
  Host->>Host: Resolve session identity
  Host->>API: Public TypeScript SDK add
  API->>DB: Commit record and searchable state
  DB-->>API: Record committed
  API-->>Host: Public API response
  Host-->>Browser: Scoped result
  Browser->>Host: Search from a fresh session
  Host->>API: Public TypeScript SDK search
  API->>DB: Query within scope
  DB-->>API: Scoped matches
  API-->>Host: Public search response
  Host-->>Browser: Scoped matches
```

The dashboard is a React 18.3.1 application with Vite 6.4.4. The demo host is its Express backend for session identity and SDK integration. The production-path Memory service under `services/memory` owns API authorization, validation, storage and retrieval. The demo uses those facilities in the same way another host would.

| Capability | Dashboard | Demo host | Memory service |
| --- | --- | --- | --- |
| Select a local demo identity | Display available aliases and current session | Resolve fixture aliases into stable host identities | Receive authenticated workspace and scoped user |
| Add, edit and delete | Form state and user feedback | Delegate the request through the public client | Validate data, enforce scope and persist the change |
| List and search | Render memory records and typed empty or error states | Preserve public list and search semantics | Query the scoped dataset with defined ordering |
| Recover after browser or host restart | Start a fresh host session | Issue fresh host session state | Serve existing memory from the retained database |
| Display request failure | Show sanitized message and actionable state | Preserve the documented code and useful request identifier | Produce the canonical error |

## Install and configure

Use the repository root as the npm install and build context. Commit one lockfile. The full demo must resolve the authoritative service and sibling packages from the same checkout.

1. Follow the repository's self-hosted setup to install locked workspace dependencies, start a dedicated PostgreSQL 16 database, apply explicit migrations and configure a service API key. Keep local database data in a dedicated volume if testing persistence.
2. Configure the demo backend with the Memory service URL, its server-side API key and the exact approved frontend origin when the development setup needs one. Use a separate local demo workspace or key where the service provisioning flow supports one.
3. Configure the Vite development proxy for the demo backend. Use same-origin browser requests to `/api/memory` and the host session endpoints. Static or production-style builds may use a same-origin reverse proxy.
4. Use one of the provided synthetic identities. Define stable IDs server-side so aliases keep resolving to the same identity after the browser or the demo host restarts.

| Configuration owner | Required values | Visibility |
| --- | --- | --- |
| Memory service | `MEMORY_DATABASE_URL`, `MEMORY_PORT`, `MEMORY_WORKSPACE_ID`, `MEMORY_API_KEY` and `MEMORY_CURSOR_SECRET` | Private process environment |
| Demo host | `DEMO_MEMORY_BASE_URL`, `DEMO_MEMORY_API_KEY`, `DEMO_PORT` and `DEMO_FRONTEND_ORIGIN` for local browser requests | Private process environment |
| Dashboard | Relative host API path or a public display setting when necessary | Public browser bundle |

Set private values in the service or BFF process environment. The frontend proxy reads `DEMO_BFF_URL` in its Vite process, defaults to `http://127.0.0.1:3001`, and forwards only `/api` to an exact loopback target. Proxy outage logs omit scoped request URLs. The browser bundle contains public frontend code. The service and BFF keep the bearer and database configuration in their own processes.

## Start the demo

The local configuration binds the Memory service to `127.0.0.1:8787` and the Express demo host to `127.0.0.1:3001`. Configure `DEMO_MEMORY_BASE_URL` as `http://127.0.0.1:8787`. Open the frontend at the exact default origin `http://127.0.0.1:5173`. A same-origin Vite proxy lets the browser use that single origin for the local journey. Follow the [service setup](operations.md) for the service's private configuration.

| Root command | Behavior |
| --- | --- |
| `npm run build:demo` | Build SDK prerequisites and both demo workspaces using root lockfile dependencies |
| `npm run demo:dev:server` | Run the local Express host and check its own configuration |
| `npm run demo:dev:web` | Run the React dashboard with browser requests proxied through the demo host |
| `npm run test:demo` | Run fixtures and integration checks without live provider credentials |
| `npm run test:demo:ui` | Run the documented browser journey through a standalone Chrome or Chromium runner against an isolated local stack |

Run `npm ci --include=dev --ignore-scripts --no-audit --no-fund` and `npm run build:demo` at the repository root. Use the [service setup](getting-started.md#install-and-start-from-source) to configure the database, apply `npm run db:migrate` and start `npm run service:start`. Verify `GET /ready`. In the BFF terminal, set `DEMO_MEMORY_BASE_URL=http://127.0.0.1:8787`, supply `DEMO_MEMORY_API_KEY` from the same server-side workspace configuration, and run `npm run demo:dev:server`. In a third terminal run `npm run demo:dev:web`. A different loopback frontend address requires the matching `DEMO_FRONTEND_ORIGIN` in the BFF. Load the dashboard and check that host readiness reports the downstream service state safely. Browser-facing failures should include a documented error code and request identifier when available. Keep raw downstream bodies, stack traces, credentials and memory contents out of routine logs.

The synthetic aliases are for a private loopback demo. The host issues a 30-minute opaque HttpOnly cookie scoped to `/api` with SameSite Strict. It rotates state and CSRF on identity changes, sets Secure when the configured origin uses HTTPS, and keeps sessions in memory. Non-GET Memory calls require the exact Origin and the active session's CSRF token. An anonymous selection requires the exact Origin and JSON. The service derives workspace authority from the BFF credential, and the BFF derives user scope from the session.

The demo host also serves the [exact-duplicate preview route](api.md#preview-exact-duplicate-consolidation) for browser SDK consumers. A preview uses the active session and the standard same-origin and CSRF checks for JSON requests. The [TypeScript example](../examples/plain/README.md#preview-exact-duplicates) demonstrates the read-only workflow.

For a standalone host example that correlates an audited lexical recall with a model invocation and checks an erased revision, see the [Node receipt walkthrough](../examples/plain/README.md#correlate-a-lexical-recall-receipt-with-a-model-invocation).

The [reviewed extraction walkthrough](../examples/plain/README.md#review-an-extracted-fact) saves a synthetic proposal with evidence and model provenance after explicit approval. It also demonstrates denial of a proposal whose source was withdrawn before the save. The [restart walkthrough](../examples/plain/README.md#resume-a-saved-proposal-in-a-new-process) keeps a fixture or [local Ollama proposal](../examples/plain/README.md#review-a-proposal-from-local-ollama) in a private host file so a later process can display the same payload and request approval without running inference. The [offline fixture evaluation](../examples/plain/README.md#evaluate-the-fixture-extractor-offline) reports precision and recall on labeled synthetic sources. The [Ollama evaluation](../examples/plain/README.md#evaluate-a-local-ollama-model) scores the same corpus using a selected local model.

## Enable the dashboard assistant

The optional **Memory Assistant** panel runs a local LangGraph search through MCP and the installed Python SDK. It searches saved text by keyword and never calls a model. The default dashboard needs neither Python nor assistant settings. For corrections, use the dashboard edit form. See [why the assistant stays read-only](decisions/0002-assistant-writes.md).

1. Use the standalone Linux service with a [credential file](operations.md#rotate-bearers-with-a-credential-file). Provision a separate credential with role `read` in the **same synthetic workspace** as the dashboard writer. The host trusts this mapping. A credential from another workspace would search that workspace instead.
2. In the demo backend terminal only, keep the regular host settings and supply the reader through `DEMO_ASSISTANT_API_KEY` using private environment injection. Never put either credential in frontend settings. From the repository root, use uv and Python 3.12 to install the [locked graph](../examples/mcp/README.md#run-the-langgraph-example) and start the host.

```sh
uv sync --project examples/mcp --locked --group graph --python 3.12
export DEMO_ASSISTANT_PYTHON="$PWD/examples/mcp/.venv/bin/python"
npm run demo:dev:server
```

Use only a trusted interpreter and checkout. With the frontend running, sign in as **Mira** and save “Use Azure for deployment” with source reference `Project.1`. Enter `deployment` in **Assistant query** and choose **Search with assistant**. After the loading message, expect up to five matches in service order with text, record IDs and available revisions and sources. Switch to a fresh **Riley** scope and repeat the query to see **No assistant matches.** Return to Mira and submit again to recall her saved decision. The panel clears after a successful dashboard change or session switch. Search again after an external edit.

Each search starts a fresh graph with the active session's user ID, the configured Memory URL and the reader credential. The host accepts only a nonblank query of up to 1,024 UTF-8 bytes. It allows two concurrent graph runs and stops each after 25 seconds. An unavailable interpreter, a failed read or a busy host shows an error. Restore service readiness, check the interpreter and reader, then resubmit. [Lexical receipts](operations.md#enable-lexical-recall-receipts) may be recorded for successful searches.

Stop the local processes with Ctrl+C. To return to the regular dashboard, unset any preference settings and both assistant settings, then restart the host.

### Check response style

For this optional read, follow the [host configuration steps](../demo/server/README.md#read-the-current-preference) on a synthetic workspace. Sign in as **Mira** and choose **Check response style** under **Memory Assistant**. Older hosts and search-only sessions omit this button. The host checks the active user's preference directly without starting the graph.

- On a fresh key, expect **No response style saved.** A regular dashboard save does not assign the key.
- A live preference shows the saved text, record ID and revision at the time of the check. A retired preference cannot reuse its key. The graph and MCP reader cannot confirm or apply changes.
- If the record changed during lookup or the service lacks support, check the service version and try again. For an unavailable read, verify the host configuration and restore service access before retrying. Neither failure establishes that the key is unused.

Switch to **Riley** and check again to read a separate preference. Each check clears the previous result. Switching sessions, signing out or saving a dashboard change also clears it. Check again after an external edit.

### Prepare a response style review

To try a proposal without saving it, [enable preparation on the host](../demo/server/README.md#prepare-and-cancel-a-response-style-review) and sign in as **Mira**. Read-only sessions omit the proposal controls.

1. Under **Memory Assistant**, enter “Use short paragraphs.” in **Proposed response style** and choose **Prepare review**. The host checks the current preference again. Compare the exact proposal with the saved text, ID and revision, or look for **No response style saved.** on a fresh key.
2. Check the UTC deadline. Reviews last up to five minutes and end with the session. Choose **Cancel review** and expect **Review cancelled. No changes saved.** Use **Check response style** to verify the original state. Leave `DEMO_PREFERENCE_CONFIRM` unset for this walkthrough. The dashboard then omits confirmation.

Editing the draft, saving another dashboard change or reloading clears the displayed review and drops its handle. Only **Cancel review** explicitly cancels it on the host. If cancellation is unconfirmed or the page closes, the host may retain the review until another valid proposal replaces it, the session ends or the deadline passes. Expiry clears the displayed comparison. Prepare a new review to check the latest revision.

For an unchanged proposal, edit the draft. For a preference with sources, check **Source reference at creation** in **Memory details**. Use [Inspect evidence](#inspect-a-match) on the matching assistant result to review evidence IDs. The ordinary editor can clear those IDs. If you cannot verify the sources, consult the operator before editing. If preparation fails, check the current preference and the host configuration before retrying. A failed lookup never establishes absence. To return to read-only access, stop the host with Ctrl+C, unset both principal settings and any confirmation setting, then restart.

### Confirm and recover a response style

Use a private loopback demo with disposable data. Follow the [host confirmation setup](../demo/server/README.md#confirm-a-reviewed-response-style), restart with `DEMO_PREFERENCE_CONFIRM=true` and sign in again. The host uses the selected alias as a synthetic reviewer. The graph has no write access.

1. [Prepare a review](#prepare-a-response-style-review). Verify the signed-in alias, saved text and revision or absence, exact proposal and UTC deadline. Cancel if anything differs.
2. Choose **Confirm response style** once. The dashboard sends the review handle to the host and locks other writes and identity changes while waiting. A successful save shows **Response style created.** or **Response style corrected.** under **Last response style receipt** with the record ID, committed revision and audit sequence. **Check response style** reads the current value separately. Another edit may have followed the receipt.
3. If the review expired or no longer matches, check the latest value before preparing a new review. If the outcome is uncertain, keep this page open. Choose **Reconcile response style** in the same session. This can still apply the approved change before expiry. After expiry it can recover an existing receipt. There is no automatic retry. A current value alone cannot establish which request saved it.

If **Prepare review** reports a pending confirmation in another tab or after a reload, wait for the earlier request to finish. Return to the original page and choose **Reconcile response style** if offered. A new page cannot recover the handle. If you closed or reloaded the original page, consult the operator before approving another change.

**Refresh memories** and ordinary dashboard saves preserve pending recovery. Reloading the page, switching identity, signing out, session expiry or restarting the host loses access to recovery without cancelling a dispatched write. If the review is unavailable, check the current value and consult the operator before another approval. Never use a new review to retry an uncertain save. Stop the host with Ctrl+C and unset `DEMO_PREFERENCE_CONFIRM` to disable confirmation.

### Preview response style deletion

Use a synthetic user with a saved response style. For a fresh key, first [save a response style](#confirm-and-recover-a-response-style). The preview needs only [review preparation](../demo/server/README.md#prepare-and-cancel-a-response-style-review). You can stop the host with Ctrl+C, unset `DEMO_PREFERENCE_CONFIRM`, restart and sign in again.

1. Under **Memory Assistant**, choose **Check response style**. Verify the signed-in alias, saved text, ID and revision. Older hosts, missing or retired preferences and pending save recovery omit the preview button.
2. Choose **Preview response style deletion**. The [host](../demo/server/README.md#preview-response-style-deletion) checks the same revision again. The warning explains that deleting it would remove its text, evidence and retained history and permanently retire its key. The preview cannot authorize deletion, reserve a revision or check history holds.
3. Choose **Check response style** again. The warning clears and the saved style should still be present. If a preview fails or the record changes, check the latest style before trying again. Editing the proposal, saving a dashboard change or switching users also clears the warning.

### Prepare and cancel a deletion review

Use a private demo with a synthetic response style and [review preparation enabled](../demo/server/README.md#prepare-and-cancel-a-deletion-review). Leave `DEMO_PREFERENCE_DELETE_CONFIRM` unset. The dashboard can prepare and cancel a deletion review even when saving is disabled. It offers no approval for this deletion.

1. Choose **Check response style** and then [**Preview response style deletion**](#preview-response-style-deletion). While the warning is visible, choose **Prepare deletion review**. Older hosts may support preview alone. Preparation replaces any earlier review in this session, including one open in another tab.
2. Verify the alias, saved text, ID, revision, deletion warning and UTC deadline. Deletion would remove the text, evidence and retained history and permanently retire the key. The review neither checks holds nor reserves the revision.
3. Choose **Cancel review**. Expect **Review cancelled. No changes saved.** Choose **Check response style** to verify that the saved revision remains intact.

If preparation fails or the record changes, check the latest style before previewing again. For a pending confirmation, return to the original page or consult the operator. Reviews last at most five minutes. Editing the proposal, saving another dashboard change or reloading drops the local review without cancelling it on the host. If cancellation is unconfirmed, the review may remain until replacement, session loss or expiry. Stop the demo processes with Ctrl+C.

### Inspect a match

Choose **Inspect evidence** beside Mira’s deployment decision. The host uses the assistant reader and the TypeScript SDK to check the live revision and fetch its [bounded history](api.md#bounded-revision-history). A result without a revision has no inspection button. Expect **No evidence IDs.** for the decision above. The source reference `Project.1` is separate from the [evidence IDs](api.md#revision-evidence) attached to each revision.

To see evidence on a retained revision, use a separate [Python SDK writer](sdk-python.md#trace-a-revision-to-its-evidence) in the same synthetic workspace. Save another decision for `demo-mira` with text “Schedule deployment on Friday” and `evidence_refs=["Ticket.42", "Message.13"]`. Open that record on the dashboard, change Friday to Monday, check **Keep the current text and metadata as the previous version** and save. Search for `deployment` again and inspect the edited result. The current revision has no evidence IDs. Its predecessor shows both IDs in order.

The panel shows up to five available predecessors in service order. **No retained revisions.** means the history read returned none. Inspection displays only revision and evidence IDs. It does not open sources, show older text or retrieve audit receipts. The results describe the time of inspection. If another session changes or removes the match before inspection, search again. For an unavailable read, restore service access and choose **Inspect evidence** again.

### Check an assistant search receipt

After any successful assistant search, **Memory request ID** identifies the Memory service response. **Ordered revisions** lists the returned revision IDs in result order, including `{}` for an empty search. A request ID appears even with auditing off. The dashboard has no access to receipts. If a legacy result lacks a revision or the graph omits the request ID, **Receipt comparison unavailable.** means the operator cannot compare the full result.

To try the check, [enable lexical recall receipts](operations.md#enable-lexical-recall-receipts) on the synthetic service, restart it and repeat Mira’s search. In a separate operator terminal, use a private libpq service profile named `memory_recall_operator` with read access to the receipt table. Keep this connection out of the demo host and assistant.

Set `RECALL_WORKSPACE_ID` and `RECALL_PRINCIPAL_ID` from the assistant reader’s credential configuration and `RECALL_USER_ID` to `demo-mira`. Copy **Memory request ID** and **Ordered revisions** from the same search into `RECALL_REQUEST_ID` and `RECALL_REVISION_IDS`. Quote the complete array, including its braces. Use the search revisions, even if an inspection shows older revisions.

```sh
psql -X 'service=memory_recall_operator' -v ON_ERROR_STOP=1 \
  -v workspace_id="$RECALL_WORKSPACE_ID" -v user_id="$RECALL_USER_ID" \
  -v principal_id="$RECALL_PRINCIPAL_ID" -v request_id="$RECALL_REQUEST_ID" \
  -v revision_ids="$RECALL_REVISION_IDS" <<'SQL'
SELECT occurred_at, revision_ids
FROM lucid_memory.lexical_recall_receipts
WHERE workspace_id = :'workspace_id'
  AND user_id = :'user_id'
  AND principal_id = :'principal_id'
  AND request_id = :'request_id'::uuid
  AND revision_ids = :'revision_ids'::uuid[];
SQL
```

One row confirms the exact scoped receipt and revision order. Repeat with Riley’s empty search, `demo-riley` and `{}`. Using Mira’s user ID for Riley’s request returns zero rows. Treat zero rows or a failed check as unverified. The receipt identifies results by revision ID. It omits record IDs, query text and model input. If a search response is lost, its receipt may already exist. Retry as a new search with its own request ID.

## Walkthrough

Use the optional **Source reference** field to associate a saved fact with an application identifier such as `Notebook.Page-12`. The detail view shows it as plain text under **Source reference at creation**. Edits preserve it. Switching to another identity and deleting the original record remove it from the visible detail. Use the [context preview](#assemble-an-agent-context-preview) to inspect the selected text and IDs.

Under **Recall memories**, enter text and optionally an exact **Search source reference** to limit the matches. The displayed source filter applies to the submitted search. Clear the field and submit again to recall from all sources in the active scope. Choose **Created on or after (UTC, optional)** to include memories from midnight UTC on the selected date onward. The displayed date applies to the submitted search. Clear the date and submit to remove the cutoff. Select **Match metadata text** to match one literal top-level metadata key and string. Leave the value empty to match an empty string. The dashboard uses single-line fields. Use an SDK for a key or value containing a line break. Clear the checkbox and submit to search without that condition. Select **Explain matches** and submit to see the lexical criteria reported by that search. The explanation identifies live text matching and whether the exact source filter applied. It is also available on empty results.

Use a fresh disposable database or fresh dedicated demo workspace. Record the generated ID and use it in API checks if needed.

| Step | Interaction | Expected result |
| --- | --- | --- |
| 1 | Start a session as **Mira** | Dashboard shows **Mira**, an empty memory list and an enabled add form |
| 2 | In **Memory text**, enter `Mira orders espresso before morning meetings.` and activate **Save memory** | The details show the record ID. Search `espresso`, open that result, select **Include in context**, and choose **Assemble context** to see the same ID and text |
| 3 | End the session and open a fresh browser context or private window | App asks for a demo identity. A search requires an active host session |
| 4 | Start a fresh session as **Mira** and search for `espresso` | The same record ID appears. Its source is the Memory service's data |
| 5 | Switch to **Riley** and search for `espresso` | Riley's result set is empty. Opening Mira's record by ID returns the same public response as a missing record |
| 6 | If desired, save `Riley orders mint tea.` | Riley can find `mint`. Mira's search for `mint` has no Riley record |
| 7 | Switch back to **Mira** and edit the original to `Mira orders oolong before morning meetings.` | The original ID now appears for `oolong`. It disappears from `espresso` results after the documented write boundary |
| 8 | Stop Memory while the dashboard stays open and select **Refresh memories**. Restart Memory with the same database and select **Retry reading memories** | The dashboard distinguishes service failure from an empty result, and `oolong` still finds the original ID |
| 9 | Restart the BFF and select **Refresh memories** | The session expires. Sign in again as Mira and recall the same ID |
| 10 | Open the record, activate **Delete memory** and **Confirm deletion** | Both list and search reflect deletion. A subsequent scoped lookup reports the documented missing outcome |

Use Tab and Enter to select an alias, save, search, inspect and confirm deletion. Keyword search uses PostgreSQL text retrieval. On an uncertain write, recall the draft before retrying. Submitting the identical draft again in the same active session reuses its create key. While a write is in flight, the dashboard keeps its fields and identity fixed.

If two sessions inspect the same memory, an accepted save changes its revision. A save from the older view shows an edit conflict and retains the draft. Choose **Review latest** or reselect the current record to load the latest text beside the draft. Use **Save changes** if you still want to apply your edit.

The edit form lets you request retention of the current text and metadata as one previous version. Use **Show previous version** to read it separately from the live record. Under the default service policy, an ordinary edit clears the retained version. Deletion clears it under every policy. Selecting another record or switching identity clears the displayed predecessor. Reviewing a newer version after a conflict keeps the draft and clears the previous retention choice.

## Use previous text in a draft

Open **Show previous version** and choose **Use previous text in draft**. The action is available when the displayed predecessor has different text and the draft matches the saved text. The dashboard rechecks the displayed revision and its retained predecessor through the current session, then puts the confirmed text into the edit field. Review or edit it and choose **Save changes** to commit a text-only guarded edit. Choose the retention checkbox again if you want to keep the currently saved text and metadata.

A changed or unavailable record leaves the draft intact. If the current revision changed, choose **Review latest** before trying again. If the previous version changed or disappeared while the current revision stayed the same, choose **Show previous version** again. A concurrent edit in the same scope between preparing and saving the draft triggers the ordinary conflict flow. The source reference, live metadata and committed context stay intact while preparing the draft. Switching identity ends the draft and its pending reads.

## Assemble an agent context preview

Inspect a live memory and select **Include in context** to approve its displayed revision. The context panel keeps up to three approvals in selection order. Remove an approval from the panel or uncheck it in the record details to free a slot. Re-adding a memory puts it at the end.

Choose **Assemble context** to re-read the selected records through the host in the active session. The preview appears after every read confirms the approved revision. It shows only the IDs and literal committed text. A changed, missing or unavailable record clears the previous preview and prevents partial output. Inspect the current version and approve it again, remove the selection, or retry when the service returns.

Selection changes and selected-record edits or deletes in this tab clear the preview. Switching identity or signing out clears both the approvals and the preview. Each read reflects its own point in time. Edits in another tab can make the displayed preview obsolete until you assemble it again. Three is a record limit. Text can still reach the [per-record size limit](api.md#validation-and-ordering). The demo keeps the result in the current view and makes no model request.

## Checks and troubleshooting

Use the [test plan](testing.md) for suites and release evidence.

| Symptom | Check |
| --- | --- |
| Page loads and requests fail to connect | Check the relative browser route, Vite proxy target and whether the Express host is running |
| Proxy responds with an auth error | Verify an active demo session first, then verify the demo host credential was provisioned for the expected workspace |
| Host reports Memory service unavailable | Verify service URL, port and service health, then inspect the service's private migration and database readiness output |
| A record is visible to the wrong demo identity | Stop the demonstration and capture the identity, route, returned ID and request identifier in a sanitized reproduction. Treat the result as a release blocker |
| Previously saved data disappears after restart | Verify the service retained the same PostgreSQL volume and workspace mapping. Check that the host alias resolves to the same user ID |
| Search misses a known memory | Confirm scope and successful commit. Use a simple token from saved content, then inspect the expected indexing boundary and the record lookup |
| Browser build contains an API key | Remove leaked configuration, rotate the exposed credential and add a build regression before making another artifact |

Stop the local dashboard, BFF and Memory processes with Ctrl+C. Use the dashboard deletion flow for individual sample records. Keep the configured database volume for persistence checks. The automated browser suite owns and removes its isolated database.
