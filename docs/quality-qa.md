# Quality assurance runbook

## Fixture setup

Use a clean checkout, Node.js 24, npm, Python 3.12, uv, Docker Engine with Compose, and a local Docker Unix socket. PostgreSQL 16 and Chromium run on disposable fixtures. The cumulative gate selects the rootless Docker socket if present and can fetch the locked Playwright Chromium. Registry access is required for fresh installs. A compatible local Chrome or Chromium can be selected with an absolute `CHROME_BIN`.

Use only synthetic data. The automated suite creates its own loopback service, database, roles, browser contexts and credentials. For manual checks, set `QUALITY_PROJECT` to a unique Compose project name and `QUALITY_ENV_FILE` to the absolute path of its new, restricted environment file. Follow the [local Compose setup](operations.md#local-compose-install) with a free `MEMORY_PUBLISHED_PORT`. Use the fixture project and file for each Compose action.

```sh
quality_compose() {
  docker compose --project-name "${QUALITY_PROJECT:?Set the fixture project}" \
    --env-file "${QUALITY_ENV_FILE:?Set the fixture environment file}" "$@"
}
quality_compose port service 8787
```

Use the published loopback address returned by the command for `/ready` and `DEMO_MEMORY_BASE_URL`. Start the BFF and dashboard as described in the [demo setup](demo.md#start-the-demo). Give the BFF the generated fixture service key through its private environment. The dashboard uses the same-origin BFF routes.

## Repeatable checks

Run `bash scripts/autodev-verify quality` for the fast Node, pytest, coverage baseline, contract, documentation, notices and strict-runner checks. Expect zero skipped tests and the `Fast quality checks passed` marker. This stage uses loopback and needs no Docker or browser. The PR workflow continues through the existing 1C browser gate after this stage.

Run the cumulative check from a clean checkout at the intended commit.

```sh
git status --short
git rev-parse HEAD
bash scripts/autodev-verify E12
```

Expect the workspace, Python, installed SDK, live PostgreSQL, Chromium and Compose verification stages to succeed without skipped tests. The final success line starts with `Phase E12 verified`. The Compose stage checks migration before readiness, preservation across restart, and recovery into a second project before staging local archives. See [testing and release evidence](testing.md).

For focused checks in a development checkout after setting up the tools, run the following commands. Set `LUCID_TEST_DOCKER_SOCKET` to the local Docker Unix socket path for the database and Chromium checks. Run `node node_modules/playwright-core/cli.js install chromium --only-shell` when a local browser override is unavailable.

```sh
npm ci --include=dev --ignore-scripts --no-audit --no-fund
uv sync --project packages/python --python 3.12 --locked
npm run build
npm test
uv run --project packages/python --locked pytest packages/python/tests
npm run test:demo:db
npm run test:demo
npm run test:acceptance:strict
npm run test:acceptance:service
npm run test:acceptance:scope
npm run build:web --workspace demo/frontend
npm run test:acceptance:browser
npm run build:web --workspace examples/react
npm run test:demo:ui
```

The focused database and Chromium checks share a PostgreSQL fixture harness. Run the cumulative gate for installed-package exchange, the complete report validation, and Compose restore.

## Risk checklist

| Priority | Behavior and oldest supported state or caller | Executable evidence and remaining work |
| --- | --- | --- |
| P0 | HTTP v1 workspace and user isolation across reads, mutations, search, history, and cursors | [Live service tests](../tests/integration/service.test.mjs) and the [scope feature](../tests/acceptance/service.feature) compare foreign workspace and same-workspace foreign user outcomes. [Scope controls](#scope-and-redaction-controls) prove the ownership assertion detects each independent fixture fault. |
| P0 | Safe signals on invalid credentials, unavailable database and downstream failure through HTTP v1 and the BFF | [Service tests](../tests/integration/service.test.mjs), [BFF tests](../tests/demo.test.mjs) and the [Chromium harness](../tests/integration/browser-demo.mjs) assert public error envelopes and diagnostic redaction. The PostgreSQL regression checks persistence and recovery after a held-row timeout. [Scope and redaction controls](#scope-and-redaction-controls) cover an upstream page with mixed owners and successful retry. |
| P0 | The bundled PostgreSQL stderr diagnostics preserve the primary constraint error and protect rejected row values | [PostgreSQL diagnostic redaction](#postgresql-diagnostic-redaction) checks a failed HTTP create and durable retry with the pinned Compose database. The default-verbosity control fails the row-value assertion. |
| P0 | A malformed PostgreSQL connection URL leaves credentials out of the standalone settings error | The [native configuration and CLI cases](../tests/contract.test.mjs) check parser input and cause, exact stderr and clean exit 1 for all three commands. The [live service fixture](../tests/integration/service.test.mjs) verifies startup, migration and readiness with valid settings. |
| P0 | Durable create keys and original content-free receipts across concurrent calls, interrupted transactions and restart | [Live service tests](../tests/integration/service.test.mjs) prove one linked memory and receipt for different payloads contending on the same key. The [service feature](../tests/acceptance/service.feature) checks exact replay across restart. [Chromium](../tests/integration/browser-demo.mjs) discards a committed BFF response, recalls the existing row, and confirms one row and original receipt after explicit retry. [Malformed upstream create receipt](#malformed-upstream-create-receipt) verifies the separate post-commit error at the Node SDK and BFF boundary. |
| P0 | An empty scoped reread after a receipt collision ends the create with rollback | The [native storage test](../tests/transaction.test.mjs) verifies the exact workspace, owner and key on both receipt operations, then immediate rollback without a memory insert or commit. |
| P0 | Readiness and memory operations require writable PostgreSQL sessions with compatible grants and schema | [Writable PostgreSQL readiness](#writable-postgresql-readiness) checks liveness, refusal, zero writes, and exactly one linked pair after reconnecting and replaying. |
| P0 | Invalid principal settings and incomplete requests fail before database work | The [server startup and request guard checks](#server-startup-and-request-guards) exercise configuration, scoped query handling, empty JSON and redacted error adaptation. |
| P1 | The default page size bounds an ordinary list and its scoped continuation | The [live pagination check](#server-startup-and-request-guards) compares exact 20-record and terminal pages and verifies fixture removal. |
| P1 | The standalone CLI keeps migration and listener lifetime explicit and reports fixed diagnostics | The [standalone command matrix](#standalone-cli-command-matrix) checks live status, occupied bind, single-signal shutdown and the private deadline and failure adapters. |
| P0 | Demo readiness distinguishes a live upstream from a ready one. Invalid ingress cannot start an upstream request. | [Native BFF readiness and ingress](#demo-bff-readiness-and-ingress) checks correlated failure and recovery, credential-free probes, fixed ingress errors and exact scoped forwarding after correction. |
| P0 | A guarded DELETE stores one timestamp for the scoped tombstone and preserves the latest committed update time | [Shared guarded-delete timestamp](#shared-guarded-delete-timestamp) checks the stepped database clock, a waiting delete, existing timestamps and content-free replay. |
| P0 | Migration requires PostgreSQL 16 with UTF-8 | The [native tests](../tests/transaction.test.mjs) check the engine probe, rollback, client release and absence of later SQL. The [live fixture](../tests/integration/service.test.mjs) verifies that LATIN1 refusal leaves no application schema and that UTF-8 reaches readiness after migration. |
| P0 | A checksum mismatch prevents a partial ledger from advancing | The [native migration test](../tests/transaction.test.mjs) checks the immediate rollback and client release after the ledger read. The [live revision-1 fixture](../tests/integration/service.test.mjs) verifies CLI refusal, unchanged ledger, records and receipts, and no revision-2 column before a successful upgrade with the original checksum. |
| P0 | A connection error during commit acknowledgement discards the affected PostgreSQL session | The [native transaction tests](../tests/transaction.test.mjs) check the exact result or error, query order, discarded release and retained caller listener. The [live service fixture](../tests/integration/service.test.mjs) separately checks replay after a lost HTTP response and recovery after backend loss before commit. |
| P0 | An interrupted PostgreSQL write rolls back both staged rows and the existing HTTP v1 process can recover | [Database connection loss during create](#database-connection-loss-during-create) verifies correlation, readiness, empty durable state before retry, and one linked pair after replay. |
| P0 | A standalone HTTP v1 create already in flight finishes after one SIGTERM and can be replayed after restart | [Graceful shutdown and replay](#graceful-shutdown-and-replay) verifies the PostgreSQL wait, clean exit, and the exact stored record and original receipt before and after retry. |
| P0 | A coordinated standalone bearer rotation retires the former key and preserves scoped data, receipts and cursor continuation | [Bearer rotation across restart](#bearer-rotation-across-restart) checks the new process and the unchanged PostgreSQL fixture. |
| P0 | Guarded edits, single predecessor, deletion and scrubbed tombstones for legacy unguarded callers and guarded HTTP v1 callers | [Live service tests](../tests/integration/service.test.mjs) assert one winning guard, predecessor state, rollback and content-free tombstones. [Compose verification](../tests/integration/compose-release.mjs) checks the restored state. The [deletion feature](../tests/acceptance/service.feature) runs both verified commit orders and checks public absence, the unchanged receipt and the persisted tombstone. |
| P0 | Retained-text reuse prepares a draft. Only explicit Save persists text through the existing BFF session and guard. | The [browser feature](../tests/acceptance/browser.feature) checks focus, the draft, live and retained state before Save, and the guarded persisted result. The [Chromium journey](../tests/integration/browser-demo.mjs) and [native dashboard tests](../tests/integration/dashboard-save.test.mjs) verify the correlated conflict, read-only review and explicit resubmission. Chromium checks stored state in a second context. Follow the [manual keyboard and recovery checks](#manual-keyboard-and-recovery). |
| P0 | Previous text stays out of the draft when its re-read reports a changed current revision or an absent or changed predecessor. | The [native dashboard tests](../tests/integration/dashboard-save.test.mjs) check the exact scoped GET, hidden history, unchanged draft and distinct recovery actions. The [Chromium journey](../tests/integration/browser-demo.mjs) exercises refusal and independently reads stored state through the BFF. |
| P1 | Signed-out and stalled session requests defer scoped reads until an authenticated recovery | The [native dashboard checks](#dashboard-session-deadline-and-retained-history) verify the chooser, timeout cancellation, already-revoked sign-out and exact scoped dispatch. |
| P1 | An empty history or dirty draft never triggers an implicit retained-text copy | The [native dashboard checks](#dashboard-session-deadline-and-retained-history) prove the empty state, handler guard, draft hint and no memory write. |
| P0 | Context preview shows only explicitly approved IDs and committed text after every scoped read completes | The [native dashboard tests](../tests/integration/dashboard-save.test.mjs) verify ordering, complete output, refusal of missing, stale and mismatched records, and reapproval. The [Chromium journey](../tests/integration/browser-demo.mjs) confirms the visible output and independently reads the stored source and metadata through the BFF. |
| P0 | Switching the dashboard identity cancels an in-flight assembly of approved context | The [native dashboard test](../tests/integration/dashboard-save.test.mjs) holds both scoped GETs until both signals abort. It then releases the old replies and checks the new scope, empty draft and context, and exact request sequence. The [Chromium journey](../tests/integration/browser-demo.mjs) exercises a late reply from the real BFF. |
| P0 | Demo session rotation and expiry clear the workspace and cancel the old scoped list | The [native dashboard test](../tests/integration/dashboard-save.test.mjs) holds the previous list until the next session has loaded. The [Chromium journey](../tests/integration/browser-demo.mjs) verifies a correlated 401 after BFF restart, a cleared workspace, and the same stored record after explicit sign-in. |
| P0 | A session that expires while its ordinary request body is read cannot dispatch upstream work or receive a replacement cookie | The [BFF expiry check](#demo-bff-session-expiry-and-response-handling) uses an issued session and two controlled clock reads over a scoped search and an identity rotation. |
| P1 | The demo host limits active sessions and recovers capacity at expiry | The [native cap check](#demo-bff-session-expiry-and-response-handling) issues 256 distinct loopback sessions and checks the exact deadline of the first slot. |
| P0 | An expired workspace stays closed after a late session refresh | The [native dashboard test](../tests/integration/dashboard-save.test.mjs) delivers and parses an old session reply after its refresh aborts and checks that it triggers no new scoped read. The [Chromium journey](../tests/integration/browser-demo.mjs) revokes the subject session, verifies a correlated list 401 and confirms the saved record through a separate authorized session. |
| P0 | An expired session on the current BFF search clears the workspace and draft until explicit sign-in | The [native dashboard test](../tests/integration/dashboard-save.test.mjs) checks the scoped 401, sign-in prompt, cleared controls and absence of automatic requests. The [Chromium journey](../tests/integration/browser-demo.mjs) observes a correlated search 401 from the restarted BFF, then verifies the original stored record after explicit sign-in. |
| P0 | A guarded BFF edit refused after session expiry clears the draft and sends no automatic retry | The [native dashboard test](../tests/integration/dashboard-save.test.mjs) checks one revision-backed PATCH, the pending identity controls and explicit sign-in. The [Chromium journey](../tests/integration/browser-demo.mjs) checks the live correlated 401 and independently compares the stored record, revision and previous version before and after refusal. |
| P0 | A cold session failure leaves scoped reads idle until explicit recovery. Identity changes cancel a held detail read and clear the old workspace. | The [native dashboard tests](../tests/integration/dashboard-save.test.mjs) check the request order, safe guidance and old signal. The [Chromium journey](../tests/integration/browser-demo.mjs) checks recovery through the live BFF and keeps a genuine late detail reply out of the new scope. |
| P0 | Session expiry during context assembly clears the workspace even when an earlier approved read returns 503 | The [native dashboard test](../tests/integration/dashboard-save.test.mjs) stages a healthy read and both errors without showing partial context. The [Chromium journey](../tests/integration/browser-demo.mjs) releases the controlled 503 after a real BFF 401 and independently verifies the persisted records. |
| P0 | A missing approved detail withdraws its approval and preserves another record's unsaved edit. Stale card review reads without writing. | The [native dashboard test](../tests/integration/dashboard-save.test.mjs) checks the preview, remaining approval, exact requests and retained draft. The [Chromium journey](../tests/integration/browser-demo.mjs) uses a genuine deletion and reads the saved revision independently. |
| P0 | Reopening a clean card after a committed edit withdraws its old context approval | The [native dashboard test](../tests/integration/dashboard-save.test.mjs) checks that the earlier preview clears, the unrelated approval stays, and explicit reapproval previews committed text while the draft stays editable. The [Chromium journey](../tests/integration/browser-demo.mjs) checks the saved revision through a separate session and observes its guard on explicit Save. |
| P1 | Multiline metadata transfers prevent recall until the input is corrected | The [native dashboard test](../tests/integration/dashboard-save.test.mjs) exercises paste, drop and direct submission. The [Chromium journey](../tests/integration/browser-demo.mjs) verifies one exact scoped search after correction and reads the original stored record. |
| P1 | A new dashboard search supersedes the previous read, and search failure preserves the query for explicit retry | The [native dashboard test](../tests/integration/dashboard-save.test.mjs) checks exact scoped filters, a late response kept out of the results, and safe correlated feedback. The [Chromium journey](../tests/integration/browser-demo.mjs) checks the visible search refusal, request ID, and persisted record after service recovery and retry. |
| P1 | Demo BFF shutdown bounds an incomplete create and keeps it from the upstream service | [Demo BFF deadline](#demo-bff-deadline-on-an-incomplete-create) checks the active socket, stopped event, zero upstream dispatch and a clean restart. |
| P1 | Repeated stored-memory refresh stays in the current dashboard scope | [Same-scope refresh](#repeated-refresh-in-one-dashboard-scope) checks late success, stale session refusal, draft and loading state, and unchanged persisted data. |
| P1 | The dashboard keeps keyboard focus usable during reads, deletion and recovery | The [Chromium harness](../tests/integration/browser-demo.mjs) checks real Tab, Shift+Tab, Enter and Space with a visible focus indicator. A delayed delete prevents repeated confirmation or dismissal. Separate authenticated reads verify Keep preserves the record and Confirm deletes it. The [React handler tests](../tests/integration/dashboard-focus.test.mjs) check a failed deletion and preserve focus already moved outside the detail. |
| P0 | Revisions 1–3 upgrade to 4 with scoped data and receipts, recover after a real outage, and restore independently | [Live service tests](../tests/integration/service.test.mjs) exercise upgrades, incompatible ledgers and outage/restart. [Compose verification](../tests/integration/compose-release.mjs) restores a checksummed archive. The [transactional restore check](#transactional-restore-recovery) proves withdrawal of partial state and retry from the original bytes. The [earlier-image rollback drill](#earlier-image-rollback) repeats recovery using the exact historical source and independent storage. The [post-backup deletion drill](#post-backup-deletion-reconciliation) proves the operator can reconcile a deletion after the archive without changing its create receipt. |
| P1 | TypeScript, React and Python callers retain HTTP v1 parity and can install the real packages | [Shared request fixtures](../tests/fixtures/contracts/sdk-http.json), the [Unicode matrix](../tests/fixtures/contracts/unicode-v1.json), [TypeScript tests](../tests/sdk.test.mjs), [React tests](../tests/react-sdk.test.mjs), [Python tests](../packages/python/tests/test_sdk.py) and the [installed SDK exchange](../tests/integration/installed-sdks.mjs). [Deterministic pagination](#deterministic-pagination) covers restart, ties and exact continuation across the three installed distributions. |
| P0 | A failed TypeScript key generator sends no create. A search without opt-in refuses an unsolicited explanation. | The [native SDK controls](../tests/sdk.test.mjs) check the exact request and safe error, then exercise a caller-supplied key and an explicitly requested explanation. |
| P0 | The Node SDK refuses an invalid base URL before it can send a request | The [native SDK tests](../tests/sdk.test.mjs) check the fixed diagnostic and the absence of parser details or object coercion. The existing real redirect case verifies the valid constructor and confirms no follow-up request. |
| P0 | The browser SDK rejects an invalid host path or CSRF source before fetch | The [native SDK tests](../tests/sdk.test.mjs) check zero path method calls, zero requests on failed token retrieval, and the exact same-origin create after correction. |
| P1 | React hooks explain a missing provider and keep the selected search result and failure state accurate | The [native React SDK tests](../tests/react-sdk.test.mjs) render the actual hooks, replace a held request when only its limit changes, and verify safe current error and cancellation states with explicit recovery. |
| P1 | Create validates nested metadata without silently converting unsupported values | The [runtime contract matrix](../tests/contract.test.mjs) checks numeric bounds, nested values, and object prototypes. The [native SDK test](../tests/sdk.test.mjs) observes zero fetch calls on validation failure and an exact scoped create with the same explicit key after correction. |
| P1 | Node and browser SDK callers see the same public error class, messages, defaults, and correlation | The [public SDK test](../tests/sdk.test.mjs) compares both exports, creates default and correlated errors, and checks that no cause is exposed. The locked compiler byte comparison and native source-map evidence preserve the class behavior and its measured initializer. |
| P1 | SDK transport timeouts and cancellation leave no request timers or listeners, and classify interrupted reads and writes safely | The [native TypeScript tests](../tests/sdk.test.mjs) verify exact post-failure cleanup, one dispatch, bounded deadlines, and first-interruption behavior with controlled callbacks. |
| P1 | The compiled demo reports safe startup failures and stops after one SIGTERM | The [native demo tests](../tests/demo.test.mjs) check exact loopback configuration, clean failure output, a local health round trip, and a bounded child exit. |
| P1 | The plain TypeScript example rejects invalid local inputs before dispatch and prints bounded JSON diagnostics | The [compiled plain CLI tests](../tests/plain-cli.test.mjs) check exact child stdout, stderr and exit with an owned request recorder. A one-process check runs both command outcomes and validates the same formatter against actual SDK failures, known local messages and unexpected failures. |
| P1 | CLI export keeps data private and atomic. Offline verification rejects invalid and unsafe inputs. | [CLI tests](../packages/python/tests/test_export_example.py) and [installed CLI checks](../tests/integration/export-example.mjs) cover working-tree and clean-wheel entry points. Exercise partial failure and recovery assumptions when CLI code changes. |
| P1 | Fresh source or archive consumers receive a compatible contract, public imports and usable packages | [Contract tests](../tests/contract.test.mjs), [npm artifact checks](../scripts/check-npm-packages.mjs) and [Python artifact checks](../scripts/check-python-packages.py) run in the cumulative verifier. Track exact per-package and changed-code coverage, bounded mutation results and package inventory drift. |

## Repeated refresh in one dashboard scope

The [native dashboard case](../tests/integration/dashboard-save.test.mjs) holds two pairs of stored-memory requests in one active session. The newer result wins over a late list success. A superseded session-required response leaves the session and draft present and the newer loading indicator active. Each explicit refresh sends one scoped read.

Run the [headed Chromium suite](testing.md#demo-and-browser-checks) to see the newer real list succeed while Chromium cancels an older held response. Confirm the draft and stored card remain visible. The fixture compares an independent scoped detail read before and after the refreshes to verify unchanged PostgreSQL-backed state.

In a disposable compiled dashboard, remove only the stored-list effect's cleanup that aborts its owned request. The overlapping reads must fail at `Superseded success cannot replace the latest scoped list`. Retain the fixed assertion and restore the artifact.

## Superseded dashboard session refresh

The native dashboard cases hold a Mira session refresh, explicitly switch to Riley and wait for Riley's list and draft. The older GET then delivers either HTTP 503 or HTTP 200 with an invalid session value. The replacement session, record and unsaved draft stay visible. The delayed response sends no further request. These cases use a deferred transport that can deliver an old response after its signal is aborted.

In a disposable compiled dashboard, bypass only the GET session refresh catch guard for an aborted request. Both focused cases must fail at `A superseded session failure cannot erase the replacement identity or its records`. Confirm the emitted file is restored and both behavioral cases pass again.

Hold a valid identity-selection POST in the native fixture, unmount the dashboard and verify the POST signal aborts before delivering the late response. A separate ordinary failure requires an explicit session refresh before any scoped list read. For the list transport, reject before headers and check safe text without a correlation line, preservation of the list and draft, and a single explicit retry.

## Dashboard session deadline and retained history

Run the native [dashboard suite](testing.md#demo-and-browser-checks). An initial null session shows the chooser without a memory request. A held GET uses the eight-second limit. Advance only its test deadline, check that fetch aborts and the safe notice appears, then explicitly refresh and confirm exactly one scoped list. A current sign-out that returns HTTP 401 clears the visible workspace without dispatching another read or any memory write.

After a synthetic history-read refusal, recover the same saved revision using **Review latest**. Verify the draft and selected retention stay intact, the saved text stays visible, and the trace contains only scoped reads. Use the separate changed-revision case to check the retention reset and the explicit guarded Save.

Open a record with no predecessor and confirm that the history panel has an empty message and no copy control. Show a populated predecessor, then make an unrelated draft edit. Copy is disabled and a direct native handler call cannot reread or change the draft. Matching the saved text enables Copy again. Unchecking an approved context record clears its assembled preview without dispatch. The separate Chromium journey reads persisted state around the explicit Save.

In an owned compiled copy, remove the deadline composition, revoked sign-out handling, empty history message, dirty-copy check or checkbox deselection. Run the matching named native regression for each control and retain its intended assertion and byte restoration.

## Manual keyboard and recovery

1. In Chromium, start a new browser context with the fixture dashboard. Use Tab and Shift+Tab to move between the identity selector, create form, recall results, detail and edit controls. Verify a visible focus indicator, operability with Enter or Space as appropriate, and an understandable order in both directions.
2. As Mira, save a distinctive synthetic record with a source reference and optional JSON metadata. Edit it to distinct text and opt in to retaining the previous version. In a second browser context as Mira, open the saved record and confirm that the current text and its retained predecessor are both available.
3. In the first context, activate **Show previous version** from the keyboard. Its focus ring should remain during the read. Tab to **Use previous text in draft** and activate it. Focus should move to the edit field. The second context should still read the same saved record after a refresh. Tab through the retention setting to **Save changes**, activate it, and verify the second context now reads the restored text for the same ID. Check metadata and source are preserved and history follows the explicit retention setting.
4. Create a new retained predecessor by saving another distinct edit with the retention option selected. Prepare its draft, commit a competing edit from the second context, then activate **Save changes** from the first. The first context should keep the draft and expose its conflict and **Review latest** path. Review the latest version and use the deliberate Save action to finish. Check the fresh result in the second context. Switch identities and verify the draft, retained text and pending results no longer appear.
5. Return to Mira and open the saved record. Run `quality_compose stop service` and leave the dashboard and BFF open. Refresh memories and verify an actionable retry state. Run `quality_compose up -d --no-build --wait service` with the retained database, then tab from **Refresh memories** to **Retry reading memories** and activate Retry. Focus returns to Refresh. Verify the same record is visible in both contexts.
6. Activate **Delete memory**. The inline prompt focuses **Keep memory**. Activate Keep, check focus returns to Delete, and confirm the second context still finds the record. Open the prompt again, tab to **Confirm deletion**, and activate it. Confirm stays focused while the write is pending. After it succeeds, focus moves to Refresh if it was still in the removed detail. An independent refresh no longer finds the record.

## Changed source verification

Run the [changed-source command](testing.md#changed-source-coverage) from the clean candidate with the exact comparison SHA. Use `--live` for guarded write and error-mapping changes. Verify the reported source SHA, exact line and branch counts, and the named lock-timeout and neighboring SQLSTATE checks. A revised outcome without measured owner evidence fails the source gate. For the reviewed demo CLI startup decision, the absent pooled branch position is checked with separate native child profiles and opposite outcomes. Verify that removing an exact arm, source-map match or ordinary test identity fails the proof. The procedure preserves the native coverage counts. Pair reported SQL and Chromium boundaries with their observable integration and fault-injection evidence. The verifier removes its scratch build and the service fixture removes its database.

## Competing guarded edit and deletion

After the locked install and build, run `npm run test:demo:db` and `npm run test:acceptance:service` with the disposable Docker socket configured. The native output must show both `Guarded delete verified` lines. The feature must pass all five scenarios and 25 steps.

The fixture proves that the first request holds the record and the second is held behind it using PostgreSQL lock activity. Verify HTTP results of 200 and 204 for edit first, and 204 and 404 for delete first. Compare the live and retained content nullness, deletion timestamp and original receipt from the disposable fixture. GET, history, listing and search must still exclude the record after replay and repeated delete.

For a negative control in an isolated source copy, change the fixture receipt fingerprint after the competing HTTP writes complete. Expect the unchanged-receipt assertion to fail before replay. Capture the candidate SHA, the named assertion, the exit code and resource cleanup. Keep values from the changed row out of the report. The fixture releases its lock, waits for both requests, removes its temporary trigger, and closes its own service and database.

## Unicode and opaque cursors

Run the [Unicode matrix](testing.md#shared-fixtures-and-parity) through the native SDK tests and run `npm run test:demo:db` using the isolated PostgreSQL fixture. Expect both Unicode owner spellings to keep their exact independent records and original receipts through restart. A replay using a different normalization of the saved text conflicts within the same owner. In an isolated source copy, removing either cursor character check must fail the named SDK matrix case. Record case IDs and counts in evidence.

## Deterministic pagination

Run `npm run test:demo:db` after the workspace build with the local Docker socket configured. The fixture uses three fixed millisecond buckets, nearby records in unrelated scopes and a deleted record within the ordered set. Verify exact descending creation times and UUIDs, an explicit null cursor on the full last page, and the same continuation across service restart and a page-size change after the cursor's original record is deleted.

After the workspace build, run the native cursor contract cases in `tests/contract.test.mjs`. Verify the internal v1 reader returns the exact record ID and timestamp and that unsupported versions, wrong scope and invalid data yield no position. Observe that malformed JSON and unsupported versions do not consult the expected scope. Use an ordinary issued cursor to confirm authentication is checked before scope. In scratch, rethrow the internal parser failure and remove millisecond precision in separate controls. Require the malformed input and exact position assertions to fail before restoring and retesting the original bytes.

Run `bash scripts/autodev-verify 1B` for the [installed exchange](testing.md#installed-sdk-acceptance) or `bash scripts/autodev-verify E12` for the two required pagination results. In a disposable source copy, change the list continuation predicate to compare UUID alone. The earlier one-bucket check still passes and the mixed-time continuation assertion fails. In another isolated copy, allow a next cursor when the number of returned rows equals the page size. The terminal-null assertion must fail. Record the fixed assertion labels, exits and verified cleanup. Keep cursor values and raw test output from the injected faults private. The service fixture removes its own temporary database and child processes.

## Scope and redaction controls

Run `npm run test:demo` after the workspace build to check loopback record and predecessor reads. Confirm that an inconsistent upstream record and malformed history yield generic, correlated errors. The same session can read valid results afterward. The guarded edit path checks the exact revision forwarded after review and the absence of credentials and record content from diagnostic fields.

After the locked install and workspace build, set `LUCID_TEST_DOCKER_SOCKET` to the local Docker socket and run `npm run test:acceptance:service` followed by `npm run test:acceptance:scope`. Expect five scenarios and 25 passing steps for the regular service run. In each independent control the first scenario rejects its fourth step, skips its fifth step and finishes with 23 passes, one failure and one skip. The control runner reports its own success after both child exits and verifies each owned PostgreSQL container is gone. The service and its SQL run normally. Only the test observation is substituted, and the result still contains exactly one record. A worker exit that leaves its service running, or SIGINT or SIGTERM to the controller, fails the control. The controller stops the dedicated process group and removes a leftover database only after comparing its full ID, name and ownership label.

Run `npm run test:demo`. Expect the mixed-owner page to return a `503 unavailable` with a generic message and a request ID that matches the BFF header and its lone correlated log event. The authorized retry uses the original session. To check assertion sensitivity in a disposable source copy, substitute the error message in the test observation with the foreign text, or add that text as an extra field to the captured refusal event. Expect the exact envelope or bounded log assertion, respectively, to fail. Keep the assertion labels, counts, exits and cleanup result in evidence. The BFF test closes its loopback listener.

## Bounded mutation verification

Run the [mutation gate](testing.md#bounded-mutation-checks) from the clean candidate. Use the local Docker socket for the guarded-write and writable-readiness scopes. Expect two guarded-write kills, one writable-readiness kill, four checkout-listener kills, three TypeScript cursor kills, six focus helper kills, six Python correlation and retry kills, and three Python cursor kills. Verify pristine source exposure, the named outcomes, all six outcome counts and the kill fraction for each scope. The independent TypeScript cursor and focus tests use the native runner. The separate Python command needs no Docker or browser. Capture the sanitized summary and verify removal of the owned service fixture and scratch source. The [manual and Chromium checks](#manual-keyboard-and-recovery) cover visible focus through the dashboard.

## Transactional restore recovery

Run the [focused Compose command](testing.md#compose-and-release-checks) from the repository root with Node.js 24, a local Docker Compose daemon and the project's PostgreSQL 16 image. The fixture owns both local projects, creates the source data, verifies the custom-format archive and bootstraps the independent restore role. PostgreSQL rejects a post-data index only after the restored rows and receipts are visible to the migrator.

Expect pg_restore exit 1 and the fixed fault marker, a clean target schema, source readiness and a successful retry under the same migration role. Verify the terminal E12 marker after the restored migration ledger, usable scoped service, retained predecessor, replay and content-free tombstone checks. Retain only the markers, archive digest, exit status, exact commit and receiver durations. Both restore attempts keep raw command output out of the evidence. The fixture removes the trigger and disposes of both named Compose projects, volumes, images and scratch archive.

For an assertion sensitivity check, use a disposable source copy. Remove `--single-transaction` only from the faulted restore call, leaving `--exit-on-error` in place. The same diagnostic should appear, the partial-schema assertion should fail and the success marker should be absent. A separate disposable control that changes a byte in the loaded archive should fail at the checksum before restore begins. Keep the original archive private.

## Post-backup deletion reconciliation

Run the [focused Compose command](testing.md#compose-and-release-checks) with the PostgreSQL 16 fixture. Expect runtime status to progress from `unmigrated` to `unavailable` until the grants are applied, then to `ready`. The source must reject reads of the record deleted after the dump. The isolated restore must return the archived live record and retained previous version before reapplying the scoped delete. Afterward, both databases must have one scrubbed tombstone and the original linked receipt. The public API must return absence for current and previous reads, list and search even after replaying the original create.

For a sensitivity check in a disposable source copy, omit only the restored service's reconciliation DELETE. The subsequent scoped read must fail with HTTP 200 where 404 is expected. The successful reconciliation marker must be absent. Confirm both owned Compose projects are removed afterward. Keep only the exit status, fixed assertion, duration and cleanup result.

## Post-backup retention reconciliation

After the [locked workspace build](development.md#install-and-build), run the [focused Compose command](testing.md#compose-and-release-checks). Two eligible records with retained history and one held record go into the archive. Before approving on the source, a guarded edit changes one eligible revision. Approval and exact source replay return the same two IDs. The isolated restore lacks the newer revision and the source receipt. It returns `409 revision_conflict` and preserves all three archived records and their history.

The fixture reapplies only the two confirmed IDs through scoped DELETE on the restore. Check that both services return absence for the deleted records and their history, including after original create replay. List and lexical search return only the held record. The original batch still replays on the source and is unavailable on the reconciled restore. Check that the verifier removes both disposable projects.

## Post-backup profile reconciliation

Run the [focused Compose command](testing.md#compose-and-release-checks). The public Node SDK creates two contributors with distinct source and evidence references and advances each to a new revision. Both supply one profile key. The newer contributor also supplies a second key. The source session projection caches both keys before the dump, and the source deletes the newer contributor afterward.

The isolated restore initially returns the archived winner for both keys. After scoped DELETE reconciles the confirmed ID, the current and history routes return `404` for that contributor. Refresh returns the fallback with the older contributor's current revision and references, and omits the key that lost its only contributor. The in-process session model keeps reads closed during reconciliation, observes the stale cached projection, then replaces it with the full refresh and exposes only the fallback upon reopening. The verifier removes both isolated projects. [Operator procedure](operations.md#refresh-profiles-before-reopening-traffic).

## PostgreSQL diagnostic redaction

Run the [focused Compose command](testing.md#compose-and-release-checks) after setting up Node.js 24 and a local Docker Compose daemon. The test owns its PostgreSQL 16 projects, generated credentials and synthetic data. A temporary constraint rejects an authenticated create for a separate fixture owner. Expect a generic correlated `500 internal_error`, zero records and receipts for that owner, and a named constraint error in privately captured database logs. Rejected values and generated secrets must stay out of those logs. The primary error remains available for diagnosis.

The harness drops the constraint, retries using the original key and checks one linked record and content-free receipt. The exact receipt replays after the service and database are recreated on the same volume. Expect terse stderr logging on both starts. For the negative control, remove the `log_error_verbosity=terse` command setting from a disposable source copy and run the same command. Expect exit 1 at `PostgreSQL diagnostics must omit rejected row values.` Retain the fixed assertion, exit status, durations, test SHA and cleanup result. The fixture checks removal of its own Compose resources. Keep raw logs and synthetic values out of evidence.

## Readiness request methods

Run the [live PostgreSQL suite](testing.md#service-and-postgresql-tests). On a healthy embedded loopback HTTP v1 application using on-demand validation, expect HEAD /ready to return a correlated 404 with no-store and an empty body. It must start zero database probes. GET /ready must return a correlated 200 with no-store and the ready JSON body after all started PostgreSQL probes complete. The fixture closes its listener and removes its owned database.

In a disposable compiled app, omit only the explicit method guard. The same HEAD request must fail at `HEAD readiness must return HTTP 404` with HTTP 200. Retain the fixed assertion and fixture cleanup.

## Server startup and request guards

Run the native server app tests after the workspace build. Empty or duplicate principal settings fail before pool access or diagnostics. The internal error adapter checks safe correlated responses for ordinary body dependency errors and delegates a fixed error when a response has already started. The public server entry also exports the optional readiness monitor.

Run the [live PostgreSQL suite](testing.md#service-and-postgresql-tests). A missing query value and a JSON request without a body return correlated 400 errors before PostgreSQL. Send a scoped GET with no `limit` and compare the first 20 ordered records. Continue with the issued cursor and no `limit`. The response contains the one remaining record and a null cursor. Neighboring scopes stay out of the page. The fixture removes all seeded rows and checks zero corresponding receipts.

## Standalone CLI command matrix

Run the [live PostgreSQL suite](testing.md#service-and-postgresql-tests). One owned child imports the compiled `main` and checks status on a fresh UTF-8 database, migration, repeat and ready status. The neighboring LATIN1 database remains without an application schema. A held loopback listener produces the fixed bind diagnostic. The child then starts the actual service, returns ready, drains after one SIGTERM and exits cleanly. The parent checks the exact status and lifecycle events, the migration ledger, zero memory writes and fixture removal.

Run `node --test tests/standalone-cli.test.mjs` after building. Use actual Node listener close and pg pool outcomes to check repeated stop, a failed close callback and an already-ended pool. The fixed failure is reported once and both timers are cleared. A controlled timer advances held cleanup to the five-second connection cutoff and seven-second hard limit. The live forced-drain and replay checks exercise the actual subprocess. The diagnostic table covers the expected fixed startup messages and the generic fallback.

## Malformed upstream create receipt

Run the [live PostgreSQL suite](testing.md#service-and-postgresql-tests). The native fixture opens a normal demo session and submits a scoped create through the real BFF and Node SDK. The standalone HTTP v1 service commits and returns HTTP 201. The test's fetch wrapper preserves its request ID and changes only the required creation timestamp before the SDK validates the receipt. Expect generic, non-cacheable HTTP 503 with that correlation ID and no receipt data in the refusal or BFF diagnostic.

Check for one linked memory and receipt in PostgreSQL before retry. Explicitly repeat the identical request and idempotency key once. The BFF must return HTTP 201 with the original receipt. The database must keep one linked pair.

In a disposable fixture copy, preserve the original timestamp in that first response. The same run must fail at `The BFF must reject a malformed committed create receipt with HTTP 503` with HTTP 201. Retain the fixed assertion, status and fixture cleanup. The Chromium lost-response test covers the separate browser-to-BFF delivery failure and its visible recovery.

## Graceful shutdown and replay

Build the workspaces and run the [focused PostgreSQL command](testing.md#service-and-postgresql-tests), then run the cumulative E12 gate. The native fixture locks a dedicated synthetic receipt in PostgreSQL 16, observes its waiting INSERT and observes the standalone service enter shutdown after one SIGTERM. The fixture releases the barrier within the database's 2.5-second lock timeout. Expect HTTP 201 for the original request and clean service exit within five seconds. A fresh TCP connection may be refused during shutdown.

Check the exact scoped row and its content-free receipt before any retry. Restart the service against the same database, read the same record, then replay with the original key and confirm one linked pair remains. On every path the fixture releases its session lock or discards the connection, and disposes of its child processes and database.

Use disposable copies for both negative controls. Force the compiled CLI to close active connections immediately after it starts closing its listener. Expect the `in-flight create must finish with HTTP 201 during shutdown` assertion to fail. Separately, remove only the dedicated fixture's receipt after the clean exit and before the pre-replay database assertion. Expect `drained create must persist one linked record and receipt before replay` to fail. For each fault, retain the exit, fixed assertion, elapsed time and confirmation that the fixture's owned container was removed. Keep raw diagnostics in scratch.

## Forced shutdown with an incomplete create

Run the [focused PostgreSQL suite](testing.md#service-and-postgresql-tests). The native test sends valid JSON over a synthetic authenticated create after HTTP 100 Continue and withholds one advertised trailing whitespace byte. After one SIGTERM, the service closes the active socket at the five-second drain deadline, before the seven-second hard exit. Expect no final response, the `service_stopped` event and exit status 1. A scoped SQL read confirms zero records and receipts. Restart against the same database and verify readiness, an empty list and the same zero SQL counts.

In a disposable compiled CLI, omit only the forced deadline's exit-status assignment. The same socket closes but the test must fail at `forced drain exits with status 1 after closing the incomplete create`. Retain scoped outcome counts, elapsed time, the fixed assertion and fixture cleanup.

## Demo BFF deadline on an incomplete create

Run the native compiled demo CLI checks. The fixture opens a normal demo session and waits for HTTP 100 Continue on an authenticated create. It sends valid synthetic JSON and withholds the final advertised whitespace byte. One SIGTERM closes the active socket near the five-second demo deadline and emits the normal stopped event. The client receives no final HTTP response and the owned upstream recorder sees zero requests during drain. The forced-stop diagnostics omit session tokens, the idempotency key and draft text.

Restart the demo on its loopback address. The old session no longer exists. A fresh session and real requests to the owned upstream health and readiness routes succeed.

In a disposable compiled demo, remove only the deadline's active-connection close. The test must fail at the deadline's socket-close observation. Confirm the fixture destroys its socket and reaps the child. Record observed timing and exit status separately from the standalone service's forced-exit contract.

## Bearer rotation across restart

Run `npm run test:demo:db` after the locked install and workspace build with the local PostgreSQL 16 Docker fixture socket. The standalone test stops one process and restarts with a separate synthetic bearer. It keeps the database process, workspace and cursor signing secret stable. Expect readiness, a generic `401 unauthenticated` for the retired bearer's read and create replay, an exact scoped read and original receipt with the replacement, and the same terminal continuation from a list cursor minted before rotation. PostgreSQL must keep one linked record and receipt. The service log must omit both bearer values.

For a sensitivity check in a disposable source copy, leave the old bearer configured for the restart. The retired-bearer assertion must receive HTTP 200 where it expects 401. The rotation success marker must be absent. Confirm the owned database fixture is removed. Retain the fixed failure, exit and cleanup result. Keep bearer values, cursors and record bodies in the disposable fixture.

## Demo BFF readiness and ingress

After a locked workspace build, run `npm run test:demo`. The owned loopback upstream keeps `/health` healthy while `/ready` fails. The demo summary returns a safe local 503, the session-protected health alias stays healthy, and the readiness alias returns a redacted error correlated to the upstream. Recovery succeeds without a session change. Confirm the exact credential-free SDK requests and bounded request logs.

Send absent, unsupported or malformed synthetic requests through the same host boundary. Confirm the exact status and safe correlation and that zero SDK requests leave the host. Send the corrected scoped search and check its exact filter fields. Check that metadata-only PATCH forwards explicit false retention with the optional text and revision fields omitted. The scratch controls swallow the readiness rejection, omit the media guard, drop the metadata filter and omit explicit false retention in separate runs. Require each named assertion to fail, then restore the compiled bytes and repeat the focused positives. These wire checks use the existing SDK and disposable fixtures. Replay and persisted-state evidence remain in the live service and browser lanes.

## Demo BFF session expiry and response handling

Run `node --test tests/demo.test.mjs` after building the workspaces. Issue a normal session, confirm the current-session response, then let a valid search body or identity rotation cross the session deadline on the host clock. Expect a correlated 401, no upstream request and no replacement cookie. Duplicate and empty session cookies must leave the same valid session usable through its single issued cookie.

Issue exactly 256 sessions in one disposable host. The 257th request fails safely. At the first session's default deadline, one new session succeeds and the later unexpired session remains active. Check that all these session operations produce zero upstream requests.

The native ingress checks cover HEAD, missing query values, disallowed queries and JSON without an object or body. The private terminal adapter checks exact status, safe message and permitted upstream correlation for real SDK error types and body dependency outcomes. When headers are already sent, it delegates one fixed error and leaves the response untouched.

## Shared guarded-delete timestamp

Run the [live PostgreSQL suite](testing.md#service-and-postgresql-tests). On the disposable database, the storage regression advances an isolated clock once per sample and checks identical deletion and update timestamps. A repeat must keep the deletion timestamp and leave the clock count unchanged, including when the stored tombstone starts with different values. In the real HTTP overlap, the committed guarded edit sets a later update time before releasing its row. Check that the waiting DELETE preserves that floor, clears content and keeps the original receipt. In a scratch build, restore the two clock samples and require the exact timestamp equality assertion to fail.

## Writable PostgreSQL readiness

Run the [PostgreSQL suite](testing.md#service-and-postgresql-tests) and E12. An independent fixture session verifies that the role keeps its required grants while `transaction_read_only` is on. Start the standalone service with those session options and use a dedicated synthetic scope and key. Expect liveness 200, readiness and authorized memory operations to return correlated 503, and CLI status to exit 1 with `unavailable`. Check PostgreSQL for zero scoped rows and receipts. Reconnect the service with writable transactions and the same role and database. Verify readiness 200, a successful status command, one persisted row linked to its receipt, and equality of the first successful receipt and its replay.

The [TypeScript mutation scope](testing.md#bounded-mutation-checks) removes only the writability predicate in a disposable copy. It requires the named readiness assertion to observe 200 where 503 is expected after verifying mode and grants, and confirms cleanup of the fixture. V8 measures the query and the existing capability branch. PostgreSQL evaluates the predicate and its two outcomes are covered by the live read-only and writable phases plus the deliberate regression.

## Database connection loss during create

Run the [focused PostgreSQL suite](testing.md#service-and-postgresql-tests) and the cumulative E12 gate. The isolated PostgreSQL 16.16 fixture stages the row and verifies the exact linked receipt in the same transaction before blocking the memory INSERT. An independent fixture connection locates the sole session waiting on its advisory lock and ends that session. Expect a generic correlated HTTP 503. Health remains available and readiness drops immediately on the same standalone process. Wait for successful background validation before retrying. PostgreSQL must have zero rows and receipts for the fixture scope before retry. Retry with the original key and verify the public row, the exact replayed receipt and one linked pair in PostgreSQL.

Use `bash scripts/autodev-verify mutation typescript` to check the exact native assertions for a missing client error listener, a listener that handles only the first error, and a listener retained after release. To reproduce the original HTTP failure, use an isolated source copy and remove the checkout listener registration while keeping the live regression. The fixture must reach the PostgreSQL connection-loss observation, and `interrupted create must return HTTP 503` must fail. Retain the fixed observation and assertion, command exit and verified fixture cleanup.

The native coverage report places a zero-hit count on the structural `finally` boundary. The full database review retains that count as a miss. Earlier isolated V8 profiles identified whitespace near the mapped boundary. The executable listener-removal line is covered on normal and failed paths. The named commit, rollback and connection-error tests verify the cleanup outcome, and the removal control checks listener reuse sensitivity.

## Earlier-image rollback

Run the [rollback command](testing.md#earlier-image-rollback-drill) with the pinned historical Git object and local Docker. The fixture builds both pinned source trees in scratch and sets up independent PostgreSQL 16 projects with private credentials. The historical service writes and edits synthetic data using HTTP v1 before the backup. The candidate upgrades that same volume, verifies old receipt replay and writes a distinct post-backup record.

The old binary must report an incompatible upgraded ledger, then become ready on an independent restore of its original schema. Verify that the recorded earlier image is the one the restored container runs. Expect stable live IDs, timestamps, scope, search and original receipts. The deleted item must remain scrubbed and the post-backup record must be visible only on the upgraded service. The terminal success marker follows cleanup of the owned services, databases, networks, images and scratch backups. If the upgrade is interrupted after retagging, remove both projects' containers before dropping the retained image tags. Retain the source and image IDs, archive checksum, elapsed times and fixed result messages.

To check image identity enforcement, use a disposable fixture copy. Retag only the rollback target's owned image alias to the candidate after the older binary has refused the upgraded ledger. The identity check should reject it before starting the rollback project.

## Evidence and cleanup

Record UTC, exact SHA and clean-checkout status, runtime versions, command and exit status, durations, pass/fail/skip/flaky counts, and the evidence path. Report per-package denominators and the coverage coordinate system. For a failure retain the original exit code, scenario name, assertion category, safe request ID if available, and sanitized error summary before retrying. Avoid transcripts, raw response bodies, traces, database dumps, secrets and memory content in retained evidence. Record the reason and disposition of any retry or exclusion.

The automated harness removes its own fixture resources. After an interrupted run, inspect only the unique projects, containers and paths listed by that run, then remove those fixtures by exact name. For manual QA, stop the Vite and BFF processes, close their browser contexts and run the cleanup command with the same dedicated project and private environment file used at setup.

```sh
quality_compose down --volumes --remove-orphans
docker image rm "${QUALITY_PROJECT:?Use the exact fixture project}-service:local"
```

Remove the separately created environment file, private browser profile and any scratch archives after retaining the sanitized evidence.
