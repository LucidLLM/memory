# Testing and release evidence

The workspace tests run in Phase 0. The later gates add their test harnesses alongside each vertical slice and record exactly what ran. A passing mock test validates the part under test. Live service behavior needs a live service test.

## Test boundaries

| Layer | Target | Evidence |
| --- | --- | --- |
| Runtime contracts | Validate real requests, responses, errors and generated OpenAPI against shared fixtures | Deterministic test output and a clean regeneration diff |
| TypeScript SDK | Exercise public package entries, request formation, payload validation, safe errors, deadline and retry behavior | Native Node test runner with controlled transport plus installed-package smoke check |
| Python SDK | Exercise sync and async clients against matching HTTP fixtures | pytest with controlled transport plus installed-wheel smoke check |
| Service and storage | Use public HTTP routes against real PostgreSQL and migrations | Independent database run with CRUD, full-text recall, tenant isolation and restart persistence |
| Host/demo adapter | Test session identity, origin policy, request mapping, redaction and service outage behavior | Host tests using a deterministic upstream and a separate local integration run |
| Browser | Drive the shipping dashboard surface over the running host and service | Standalone Chrome or Chromium runner against a disposable stack |
| Checkout and docs | Install through lockfiles, build workspaces, validate links and run setup steps | Fresh directory or CI runner with no implicit sibling checkout |

Use the smallest boundary needed to reproduce a failure. Test the reference deployment path at least once from a fresh database and once after restarting with a retained database. Run provider-free checks in CI. Keep credentials, provider-dependent tests and hosted environments out of routine verification.

## Workspace gate

Run `bash scripts/autodev-verify 0` at the repository root. Credential-free CI runs the latest cumulative gate, including these checks. The gate includes native Node tests over compiled workspace entries, TypeScript declaration resolution, pytest metadata and import checks, documentation links, source inventory and package inventories. The clean npm consumer installs all five local tarballs, checks the public and browser imports and compiles against their types. A clean Python environment installs the wheel built from the source distribution. The gate rejects missing or skipped unit suites and requires coverage for the runnable modules. Both import checks run outside the workspace without service credentials and check for network and lifecycle side effects during initialization.

Node reports line and branch coverage for emitted JavaScript from runnable TypeScript workspace sources. Type-only declarations, the test harness, scripts and third-party packages are outside that inventory. The emitted JavaScript is the coverage target for TypeScript and TSX modules. Duplicate Vite production bundles in `web-dist/` and their JavaScript browser bootstraps are outside the Node coverage inventory. Their actual runtime paths are exercised by the Chromium acceptance suite. V8 counts executed top-level ranges as branches even when a module has no conditional logic. Python reports covered and total executable lines and branches for `lucidllm_memory` and reports a separate total for the standalone example. Python tests, build tools and third-party modules are excluded. The CLI coverage comes from focused tests of scoped HTTP requests through the public SDK, explicit content display, export and offline verification. The live CLI subprocess runs against the service from a clean wheel installation outside those coverage totals. `0/0` branches means there are no branch points.

The live PostgreSQL suite runs from Phase 1A. Phase 1B adds installed SDK and browser bundle checks. Phase 1C runs the browser journey through the real application host and service. Phase 1D adds the clean Compose and operational release gate. Requests for a later phase fail until its required suite is available.

## Software quality checks

The [QA runbook](quality-qa.md) maps the highest-risk behaviors to their live checks and describes disposable fixtures, keyboard acceptance, recovery and evidence capture.

Run the fast contributor gate from the repository root.

```sh
bash scripts/autodev-verify quality
```

The gate uses Node.js 24, Python 3.12, uv, package-registry access for locked installs, and loopback for the existing SDK and BFF tests. It ends before package creation and live fixtures, so it runs without Docker, PostgreSQL or Chromium. The [read-only browser verification workflow](../.github/workflows/lucid-memory-phase-zero.yml) runs the same checks inside 1C on pull requests and pushes to `main`, `automation/lucid-memory-subscription` or `roadmap/auditable-memory`, then continues through the installed consumers and Chromium using that build. E12 and the focused Gherkin commands provide the deeper checks.

For a behavior change, record the oldest supported caller or stored state, add a matching regression or acceptance check, and include the focused and cumulative results against the tested commit. Record coverage for changed executable code and name the test that proves each changed critical branch. Preserve first-failure evidence before retrying and record the reason for any exclusion and its compensating check.

Use Node's native LCOV reporter for exact emitted line and branch counts alongside TAP. Use pytest coverage JSON for executable Python source counts. After the locked install and build, run from the repository root.

```sh
mkdir -p coverage
LUCID_NODE_LCOV="$PWD/coverage/node-unit.lcov" npm test > coverage/node-unit.tap
python3.12 scripts/check-test-report.py node coverage/node-unit.tap
uv run --project packages/python --locked pytest -c packages/python/pyproject.toml \
  packages/python/tests --junitxml=coverage/python-unit.xml --cov=lucidllm_memory \
  --cov=examples/python --cov-branch --cov-config=packages/python/pyproject.toml \
  --cov-report=json:coverage/python-unit.json
python3.12 scripts/check-test-report.py python coverage/python-unit.xml coverage/python-unit.json
python3.12 -I scripts/check-package-coverage.py coverage/node-unit.lcov coverage/python-unit.json
```

The plain TypeScript CLI suite keeps the compiled child checks for exact stdout, stderr, exit and scoped dispatch. The same loopback recorder also calls the compiled main function directly in one process. That covers the paired command outcomes, local validation, UUID generation and exact safe diagnostic format without launching a child for each branch. Status and list retain their existing handling of surplus arguments.

The gate checks every emitted workspace `.js` file and every Python coverage target against the native report inventories. It groups hits and denominators by workspace and compares exact ratios with the [dev13 baseline](../tests/fixtures/dev13-package-coverage.json). It reports the hit and total counts for each package. A new workspace has no prior ratio. The standalone Python example's type-checking imports are the existing exclusion. The gate rejects added Node coverage directives and Python line or branch exclusions. Record the specific reason and compensating evidence before changing those rules. Chromium bundles and installed consumers retain their separate acceptance evidence. For TypeScript edits, use source coordinates for changed lines and branches. The package check uses emitted-file coordinates for the comparable unit baseline.

### Changed source coverage

From a clean Git checkout of the candidate, pass the full SHA of the comparison ancestor. For a service change, include the disposable PostgreSQL checks.

```sh
bash scripts/autodev-verify changed BASE_SHA --live
```

Omit `--live` for changes covered entirely by the native unit suites. The read-only PR job checks the GitHub merge result against its verified first parent and enables the service suite. The command prints the base, tested commit and tree, then applies 95% changed-line and 90% changed-branch thresholds to exact counts for each language. Git selects candidate coordinates before archiving the exact candidate into scratch. Renames are treated as removals and new source. A deletion within a surviving file includes adjacent candidate lines and the surviving Python logical statement when available.

The TypeScript check compiles source maps only in scratch and collects one Node coverage report from the selected suites. The TypeScript syntax tree identifies erased declarations and enclosing decisions. V8 LCOV reports one anchor per range. A source-mapped branch with an `undefined` coordinate contributes to the native summary and counts as uncovered whenever its file is measured. Emitted package coverage requires numeric coordinates. When a decision contains a changed line, record its owner, native anchors, expected counter counts and named checks in the [branch evidence fixture](../tests/fixtures/changed-coverage-branches.json). Bind the review to the file's SHA-256. Include the unchanged anchor when the body or a multiline condition changes. Missing source, counters or owner evidence and uncovered reviewed branches fail the check.

When different comparisons select different owners in a file with the same SHA-256, use a `reviews` list under that digest. Give each review its own `owners`, `anchors` and `checks`. The verifier requires exactly one review for the selected owner set, then checks its spans and native counters. A missing or duplicate owner set fails the check. The React example has separate reviews for the dev13 and starter `main` comparisons.

Record reviews for new source revisions in the [revision fixture](../tests/fixtures/changed-coverage-branch-revisions.json), keyed by source path and then the file's SHA-256. Each digest holds its own `reviews` list. The verifier selects the exact digest before checking owners and native counters. It rejects a digest recorded in both fixtures, so historical reviews remain tied to their original source.

The reviewed demo CLI startup diagnostic pairs three separately named native subprocess cases. When pooled LCOV has no branch position for that exact decision, the verifier checks the byte-identical compiled program and source map and compares the native branch ranges from the observed children. Every arm needs a positive case and an opposite case with an explicit zero. The proof supplies owner evidence only. The existing LCOV rows, uncovered entries and thresholds still determine coverage. A positioned counter in that decision's span still requires the ordinary anchor review.

For TypeScript files Git marks as added, the command also prints a diagnostic using every native branch row in each added file. Distinct rows on the same line each count. Zero and undefined-position rows are misses. An executable addition requires its native file report and selected line counters. The diagnostic reports the whole-file denominator while the official gate still requires the reviewed owner evidence and applies its thresholds to the measured changes.

The same Node invocation produces a test identity report next to TAP and LCOV. The verifier binds it to the changed-source manifest and reconciles its totals with TAP. When the dashboard is added, its [context cancellation requirement](../tests/fixtures/changed-dashboard-context.json) requires one ordinary passing result for the exact test file and name. A file wrapper, nested result, skip, todo or expected failure cannot satisfy that requirement. This proves one behavior alongside the existing branch review.

The full-file [canonical source review](../tests/fixtures/changed-coverage-branches.json) pairs the [contract test's literal v1 and v2 digests](../tests/contract.test.mjs) with PostgreSQL replay checks. The v2 assertion detects a missing domain or source reference. The live checks preserve old receipt field values across migration and verify that changing or removing the source on a fresh create conflicts on replay.

The storage addition review binds all 15 owners to the exact source digest and native report. The missing-receipt control checks the defensive guard. The live service checks cover normal receipt arbitration and replay, current and retained reads, scoped pagination and search, guarded edits and content-free deletion.

The full standalone configuration review binds all 11 owners to the source digest and retains the native catch counter. For a malformed PostgreSQL URL, the native configuration test verifies that the bounded error omits parser input and cause. The compiled `start`, `status` and `migrate` commands must exit 1 with only the fixed setting diagnostic on stderr. A scratch control rethrows the parser error and fails both diagnostic assertions. The live service fixture verifies startup and recovery with valid settings on disposable PostgreSQL 16.

The full TypeScript SDK client review binds all 17 owners to the exact source digest. A failed generator returns a safe validation error before fetch. A supplied key still sends one exact create. Omitted and false explanation settings send the same ordinary search and reject an unsolicited explanation with a correlated response error. The same response succeeds after explicit opt-in. The whole-file diagnostic retains the positive native closing-brace row at line 23. The approved owner selection has one fewer row because the brace is outside all executable lines and owner spans.

The full Node SDK constructor review covers seven owners. Native tests reject malformed base URLs with a fixed validation error that omits parser input and cause. A non-string value is refused before conversion to a string. Both checks observe zero fetch calls. The two scratch controls fail at the fixed-error and zero-coercion assertions. The existing valid-client and real loopback redirect cases exercise the working constructor.

The browser SDK factory review covers eight owners. Native cases verify that non-string paths are rejected before their methods run. A throwing CSRF callback and invalid token values return fixed validation errors before fetch. Correcting the token source produces one exact same-origin scoped create with the CSRF header and no bearer header. Three scratch controls independently check the path, callback and token assertions.

The full database review covers 18 owners across engine eligibility, migration ledgers, transaction cleanup and writable readiness. The native report retains the zero counter at the structural `finally` boundary on line 39 in the broad denominator. Earlier isolated V8 profiles located an unexecuted whitespace range there. The named native listener and release tests, mutation control and live PostgreSQL replay checks establish cleanup behavior. The dev13 comparison keeps its separate two-owner selection.

The full React SDK review covers 29 owners. The native renderer checks the public missing-provider diagnostic, exact limit forwarding on a limit-only rerender and suppression of the superseded result. A raw failure from the current HostMemoryClient request produces the fixed network error. A typed cancellation renders cancelled with no error or items. Explicit disable and re-enable retries the same input once and restores results. After building, run `node --test --test-isolation=none tests/react-sdk.test.mjs`. Separate scratch controls exercise the provider guard, both limit behaviors, the safe error and typed cancellation.

The full contract review covers 15 owners. Native `Add` validation preserves fractional numbers, both safe integer limits, and plain and null-prototype records. It rejects nonfinite and unsafe numbers, unsupported nested values, and non-JSON object prototypes. The TypeScript client sends zero requests for invalid metadata and sends one exact scoped create with the original key after correction. Four isolated controls fail at both the runtime contract and SDK dispatch assertions. The generated OpenAPI and JSON Schema are checked for drift.

The `MemoryApiError` review maps the executed instance initializer to the explicit `kind` field. The locked compiler emits byte-identical JavaScript and declarations for the parameter property and the explicit field. Compare the named V8 initializer and both source maps to locate the old backward range and the corrected forward range. The full-file diagnostic retains all four native rows, and the dev13 review retains the newly selected field and constructor. Native tests check the Node and browser exports with default validation and correlated HTTP failures.

The TypeScript transport review covers bounded timeout configuration, a callable fetch implementation, safe failures before headers, and cleanup of request timers and listeners. The native SDK tests compare retry eligibility for POST search and POST create, preserving exactly one request on each failure. They reject a successful response without a JSON media type before decoding. They stage a reentrant network interruption, cancellation while a completed response is being delivered, and a completed response that has reached its monotonic deadline before its timer runs. Nine isolated scratch controls reach the named assertions.

The native demo startup tests run the compiled CLI in a child process and inherit the V8 coverage directory. They confirm exact loopback configuration, fixed diagnostics for invalid configuration and an occupied port, and a generic diagnostic when a synthetic dependency fails during start. A healthy child serves its real health endpoint against an owned loopback upstream. The driver verifies both public upstream requests and observes one SIGTERM, the stopped event and a clean exit. After building, run `node --test --test-name-pattern='^demo configuration |^compiled demo CLI ' tests/demo.test.mjs`.

The full demo configuration review binds nine owners to its unchanged digest. The CLI tests exercise startup, ordinary shutdown and a [forced deadline on an incomplete create](quality-qa.md#demo-bff-deadline-on-an-incomplete-create). The demo fixture closes its own active socket, observes no upstream dispatch, and starts a fresh session after restart. The standalone service has a separate forced-exit status contract.

The plain TypeScript CLI acceptance uses real compiled subprocesses and an owned loopback request recorder. Empty or unknown commands and malformed arguments to the argument-taking commands produce one exact usage diagnostic and send no requests. Missing settings and invalid SDK configuration produce their fixed JSON error envelopes. A synthetic dependency bootstrap error produces only the generic example diagnostic. After building, run `node --test tests/plain-cli.test.mjs`.

The Python check measures executable source and outgoing arcs in touched logical statements, including multiline conditions. A standalone function-local annotation of a simple name without a value has no runtime statement in Python 3.12. The verifier recognizes that syntax and still requires native counters for executable statements on the same line. Name the tests that cover changed critical outcomes, including short-circuit operands that share a native branch coordinate. For removed source, migrations, and browser entry or style changes, add the source SHA-256, test path, acceptance assertion and fault control to the [integration evidence fixture](../tests/fixtures/changed-coverage-boundaries.json). Measure the named acceptance and fault controls in their owning gate. Missing evidence fails the source check. Real Chromium behavior and executable code in its bundle still need the browser gate. Review any syntax or instrumentation boundary together with compensating evidence.

The live PostgreSQL fixture verifies the HTTP v1 readiness method contract on a healthy embedded listener using on-demand validation. HEAD /ready returns a correlated, non-cacheable 404 with no body and zero PostgreSQL probes. GET /ready on the same listener returns ready JSON after its PostgreSQL probes complete. The standalone host's background monitor answers GET /ready from the same cached gate used by memory operations. The [readiness QA procedure](quality-qa.md#readiness-request-methods) records the method-guard control.

The same live fixture covers a malformed create receipt between the service and BFF. It validates the committed service receipt before replacing its creation timestamp for one response. The BFF sends a safe correlated 503 without automatic replay. An identical explicit retry returns the exact receipt, and SQL shows one linked memory and receipt before and afterward. See the [malformed receipt QA procedure](quality-qa.md#malformed-upstream-create-receipt).

The standalone service also exercises forced drain with an incomplete create in the [live PostgreSQL suite](#service-and-postgresql-tests). The client receives HTTP 100 Continue and sends valid JSON with one advertised whitespace byte withheld. One SIGTERM closes the active socket before the hard limit and produces exit status 1. The request leaves no scoped record or receipt before or after restart. The [forced shutdown QA procedure](quality-qa.md#forced-shutdown-with-an-incomplete-create) includes the opposing exit-status control. The separate graceful test proves HTTP 201 and durable same-key replay.

### Bounded mutation checks

Run from a clean Git checkout with the development toolchain.

```sh
bash scripts/autodev-verify mutation
bash scripts/autodev-verify mutation typescript
bash scripts/autodev-verify mutation python
```

The full gate reports seven scopes for the same candidate and tree. The TypeScript selection uses a locked workspace build and requires local Docker and PostgreSQL 16 for guarded writes and writable readiness. Cursor and focus checks run in the native Node runner. The Python selection uses the locked SDK development environment and public sync and async clients with `MockTransport`. It needs no Docker or Chromium.

| Scope | Variants | Evidence required for a kill |
| --- | ---: | --- |
| TypeScript guarded writes | 2 | The named live HTTP assertion and exact SQLSTATE status inversion |
| TypeScript writable PostgreSQL readiness | 1 | The named readiness status assertion after observing read-only sessions with valid runtime grants |
| TypeScript checkout connection errors | 4 | Named assertions for repeated errors, listener cleanup and early detachment before commit acknowledgement |
| TypeScript cursor characters | 3 | Exact malformed case IDs in both request and response assertions, with the unrelated error-response test passing |
| TypeScript dashboard focus helper | 6 | The named ownership or destination assertion in the native focus test |
| Python wire correlation and read retries | 8 | The exact selected request and retry cases and their assertion messages in JUnit |
| Python cursor characters | 3 | The exact affected request or response cases in JUnit, with opaque punctuation preserved |

Every scope requires a passing pristine suite and native source coverage at the targeted decision. The lock-timeout scope measures both outcomes of the standalone availability classifier. Its revert variant removes the timeout mapping from both the classifier and the compatibility error handler so a real timeout reaches the generic error response. The broader SQLSTATE variant changes only the classifier. The runner checks that each TypeScript mutation changes its compiled JavaScript and restores the sources, JavaScript, source maps and declarations. Python uses fresh bytecode paths. The runner verifies cleanup of each live test process group and its owned database.

Keep the candidate SHA and tree, runtime versions, sanitized `Mutation result` JSON and exit code. The JSON reports killed, survived, uncovered, equivalent, timeout and error counts. Divide killed by killed plus survived plus uncovered. Require at least 90% for each scope, with no critical survivors, tool errors or timeouts. All 27 variants have exact distinguishing assertions, including separate checks for search, evidence lookup and filtered coverage retries. There are no equivalence exclusions. Expand or rotate the scope when critical behavior changes.

## Shared fixtures and parity

Place language-neutral fixtures in `tests/fixtures/contracts`. Pin synthetic identifiers, timestamps, inputs and expected public outcomes. Use one representation of HTTP method, path, permitted parameter/header fields, status, and body or body absence. Keep language adapters small and load the same fixture source in the native Node test runner and pytest. Update the contract source, fixture and generated reference together when an API case changes.

| Case | Required checks |
| --- | --- |
| Add | `POST /v1/memories` sends the normalized user, text and optional metadata. A successful response is 201 with an ID and creation time |
| Add replay | The same scope, body and idempotency key produce the same recorded outcome. Concurrent identical submissions create one record. A conflicting reuse returns the documented error. New logical writes receive distinct keys |
| Read | A valid scoped ID yields the memory record shape. An absent ID and an inaccessible ID expose the same public missing outcome |
| List | Validate record projection, deterministic ordering, the request limit, the returned cursor and continuation. Reuse of a cursor outside its permitted scope fails safely |
| Search | Verify documented input normalization, response order, empty results and limits. A workspace or user filter applies before exposing any match |
| Modify | A supported partial update preserves the ID and unmodified fields. Request rejection and an interrupted transaction leave the stored and indexed record consistent |
| Delete | A success is 204 with an empty body. Clients skip JSON parsing. A later scoped get, list and search reflect deletion. Replaying an earlier add within its valid replay window returns the original receipt without recreating the record |
| Liveness and readiness | `/health` answers for a running process. `/ready` checks the declared service prerequisites and handles unavailable storage safely |
| Error envelopes | Validate documented codes, status mapping and correlation identifier. Malformed or non-JSON upstream failures become safe typed SDK errors |
| Host transport | Relative same-origin routes carry host cookies with the documented credential mode. Browser calls attach zero Memory service Authorization values |

Verify both languages send the same wire shape for equivalent public method inputs. Include optional field omission, unsupported fields under the API rules, invalid request encodings where applicable, Unicode, an empty result, unexpected response content type and request cancellation. Run error fixtures at least once through each language's public import. Commit fixture values safe for public distribution.

The versioned [Unicode matrix](../tests/fixtures/contracts/unicode-v1.json) constructs exact boundary sizes for one-, two-, three- and four-byte scalars and includes named literal cases. Run `node --test tests/unicode.test.mjs` after the workspace build and use `uv run --project packages/python --locked pytest packages/python/tests/test_unicode.py` for both Python facades. Accepted values must arrive unchanged in the decoded request. Invalid values must fail before transport, and malformed response cursors must fail during decoding. Cursor and error-envelope length cases count Unicode code points. Memory fields and metadata filters use their documented UTF-8 byte bounds.

## Service and PostgreSQL tests

The [server startup and request guard checks](quality-qa.md#server-startup-and-request-guards) exercise operator configuration before database access, native error adaptation and the oldest HTTP caller's omitted page limit. The live fixture checks safe 400 responses for a missing query value and absent JSON, the exact ordered PostgreSQL continuation, and removal of all seeded rows.

The [standalone command matrix](quality-qa.md#standalone-cli-command-matrix) calls the compiled CLI in one child process against owned PostgreSQL 16 databases. It verifies the unmigrated and ready states, repeated migration, incompatible storage, occupied bind and clean single-signal shutdown. Native adapter checks cover listener and pool failures, repeated stop, deadline boundaries and fixed diagnostics.

Run `bash scripts/autodev-verify 1A` from the repository root to run the workspace checks, independently validate generated contracts and exercise the compiled HTTP service through a real PostgreSQL 16 instance. Use a local Docker daemon. The verifier selects the user's rootless socket or the system socket and the harness owns the disposable database, generated credentials and loopback port. It does not use environment database URLs.

For a focused run after building, set `LUCID_TEST_DOCKER_SOCKET` to the local Unix socket path and run `npm run test:demo:db`. The startup, migration, restart and outage scenarios are in the same live suite. Node reports line and branch coverage for the compiled workspace, and reports the live suite's exercised code and acceptance groups separately.

The [native engine eligibility tests](../tests/transaction.test.mjs) use query doubles for the PostgreSQL 16 UTF-8 version boundaries, PostgreSQL 15 and 17, LATIN1 and a missing engine result. Status issues one probe for the unsupported engines and for a supported database with no migration ledger. Migration rejects unsupported results, rolls back and releases the client without attempting an advisory lock, schema write or ledger operation. The live PostgreSQL 16 fixture checks that a rejected LATIN1 migration leaves no application schema and that the UTF-8 database reaches readiness after migration.

For an eligible engine, the native status test checks the ordered migration ledger and runtime read probes. Invalid ledger rows are incompatible, a valid partial ledger is unmigrated and a read-only session is unavailable. A current ledger and writable session must pass all schema read probes before status reports ready.

The [assistant storage fixture](../tests/integration/assistant-storage.mjs) upgrades populated schema 26 with duplicate metadata, forces a failure during table creation, retries the migration and replays the original HTTP create receipts. It checks the runtime grant script, readiness on missing grants and columns, scope and namespace constraints, event uniqueness and key retention after deletion. It inserts synthetic bindings and receipts directly.

The [assistant apply fixture](../tests/integration/assistant-apply.mjs) sends shared write vectors through HTTP v1, revokes the bearer during an audit lock wait and verifies rollback. It checks concurrent replay, scoped denials, corrections, source and hold conflicts, deletion, log redaction and replay after expiry and rotation.

The [internal assistant create fixture](../tests/integration/assistant-create.mjs) races logical keys and request keys, checks ordinary recall and point-in-time reads, and verifies the event and receipt together. It injects failures at receipt insertion and commit, revokes a credential during an audit lock wait, and recovers a lost result through a new connection pool after expiry, rotation and ordinary deletion. The [transaction tests](../tests/transaction.test.mjs) also change the request and authorization during dispatch and suppress individual inserts.

The [internal assistant correction fixture](../tests/integration/assistant-correction.mjs) races two reviews and an ordinary guarded edit, checks metadata, retained versions, lexical recall and embedding invalidation, and joins the receipt to its attributed patch event. It verifies rollback on a suppressed receipt, exact replay after deletion and refusal of stale, unchanged, sourced and out-of-scope changes.

The [internal assistant deletion fixture](../tests/integration/assistant-deletion.mjs) checks hold and revision conflicts, rollback at commit, concurrent replay and a competing correction. It verifies the attributed deletion event, permanent key retirement, sibling survival and removal from history, evidence lookup, profile refresh and both lexical and semantic search.

After the [locked build](development.md#install-and-build), run the focused checks with Docker and PostgreSQL 16. For system Docker use `/var/run/docker.sock`.

```sh
LUCID_TEST_DOCKER_SOCKET="/run/user/$(id -u)/docker.sock" \
  node --test --test-name-pattern='assistant storage|assistant create|assistant correction|assistant deletion|assistant apply|assistant write limits' tests/integration/service.test.mjs
```

The supported migration comparison begins with every revision except the latest. It takes the transaction advisory lock, applies only the pending SQL, records its version and checksum, and commits.

The populated schema-11 fixture verifies ordered retained revisions after upgrade, including a change reason, evidence references and consolidation lineage. It checks the previous-revision view and the scoped lookup of evidence found only in an older snapshot. An edit with `retain_history` preserves the match, and a subsequent edit without retention clears the history and lookup result. The same upgrade check verifies original create and withdrawal receipt replay.

The checksum rejection case starts with the correct stored revision-1 version and a different checksum. Migration rolls back directly after reading the ledger and releases its client. The focused control omits only the checksum comparison and fails when the first pending SQL reaches the fixture. The live revision-1 database fixture checks that both status and migration reject the mismatch, the ledger and rows are unchanged and the revision-2 column remains absent. It then restores the original fixture checksum and checks normal upgrade and receipt replay.

The native transaction cases hold the `COMMIT` acknowledgement pending and deliver a connection error before the transaction resumes. An acknowledged commit returns the original work result without rollback. A rejected acknowledgement preserves the original error and attempts one rollback. Both discard the connection and preserve the caller's error listener. A scratch control detaches only the transaction listener before `COMMIT` and fails both discard assertions. The live tests separately check replay after a lost HTTP response and recovery from a PostgreSQL backend loss before commit.

The guarded-write lock-timeout regression holds a synthetic row from a separate PostgreSQL transaction and waits for the restarted standalone HTTP service to return a generic, correlated `503 unavailable`. The saved revision and retained predecessor survive the failed write. The same guard succeeds after release and retains the pre-edit record. An injected different PostgreSQL error in the same SQLSTATE class still produces a generic `500 internal_error`.

The concurrent create regression waits for two PostgreSQL connections to contend for the same key with different payloads. The committed winner and conflict can arrive in either order. Verify one scoped memory joined to its original receipt, then check the original replay and the losing conflict again after restart.

The native storage test makes both the receipt insert and its scoped reread return empty results. The store rejects the inconsistent result, rolls back without inserting a memory or committing, and releases the connection. The scratch control returns an ordinary conflict for the empty reread and fails the named rejection assertion. The live fixture separately verifies normal receipt arbitration and exact replay.

The graceful shutdown regression uses the standalone HTTP v1 process and a receipt advisory lock on a dedicated synthetic create. It proves the receipt INSERT is waiting in PostgreSQL, sends one SIGTERM, observes the shutdown event and releases the barrier within the 2.5-second lock timeout. The accepted request must return HTTP 201 and the process must exit cleanly within five seconds. Before any retry, the test checks the same scoped record and receipt in PostgreSQL. After restart it reads that record and replays its original receipt with the same key, then checks there is still one linked pair. E12 requires the named result. See [graceful shutdown and replay](quality-qa.md#graceful-shutdown-and-replay) for the deliberate controls.

The bearer rotation check runs at the end of the standalone suite. On the same PostgreSQL database and cursor-signing secret, it restarts with one replacement bearer, rejects the retired one, and proves exact record, receipt and cursor continuity with redacted diagnostics. See [bearer rotation across restart](quality-qa.md#bearer-rotation-across-restart) for the focused command and deliberate control.

The writable-readiness regression uses the same PostgreSQL 16 database and restricted role with the required grants in both modes. A connection-local setting makes the standalone service's transactions read-only. The process stays live while readiness and memory operations return a generic correlated `503 unavailable`. The CLI status reports `unavailable`, and the synthetic scope has no record or receipt. Reconnecting with a writable session restores readiness. The same key creates one linked record and content-free receipt and subsequent replay returns that receipt. E12 also requires this named result. See [writable PostgreSQL readiness](quality-qa.md#writable-postgresql-readiness).

The interrupted-create regression waits for the standalone HTTP v1 service to stage a synthetic receipt and memory row in one PostgreSQL 16 transaction. The fixture ends the single blocked connection. The original request must return a generic correlated `503 unavailable`, the same process must stay healthy and ready, and both staged rows must roll back. Retry with the original key must return one content-free receipt and one linked record, and replay must return the same receipt. E12 requires the named result. The [checkout tests](../tests/transaction.test.mjs) cover repeated client errors, successful commit, ordinary rollback and failed rollback. The [QA runbook](quality-qa.md#database-connection-loss-during-create) describes the live regression and its controls.

The guarded edit and delete regression runs both commit orders on separate fixture records with retained text. PostgreSQL must show the first HTTP write holding the row and the second blocked by it before the test releases the barrier. An edit that wins returns the updated record and a new revision. An edit that waits behind a delete returns `404 not_found`. Both orders leave one scrubbed tombstone and the original create receipt. E12 requires both named outcomes.

The Unicode persistence check creates under two exactly distinct but canonically equivalent user identifiers. It uses the same create key in each scope, checks distinct records, and rejects a changed text normalization under either original key. Both scopes read the original exact text, metadata keys and receipts after restart. E12 requires this named outcome.

The pagination fixture fixes three millisecond timestamps and orders synthetic UUIDs across those timestamps. A full traversal checks exact IDs and creation times, excludes a deleted item and foreign scopes, and requires a null cursor on a full terminal page. An opaque cursor still continues at the same position after its anchor is deleted and the service restarts. Resuming with a different page size returns the same remaining sequence.

The native cursor contract checks the exact internal v1 record position and millisecond timestamp. Unsupported versions, wrong internal scope bindings and malformed or invalid data yield no position. The public codec checks authenticity before consulting scope, and the installed server keeps the parser internal. The live PostgreSQL fixture uses cursors issued by the service to verify scope boundaries, timestamp order and continuation across restart.

The guarded-delete regression uses a transaction-local stepped clock to prove that one sample populates both stored timestamps. Repeated deletion preserves the first timestamp, including when an older tombstone contains a split pair. The real HTTP overlap also holds a guarded edit with a later stored update time, then verifies that the waiting delete includes the latest committed time in the content-free tombstone.

Use an isolated PostgreSQL 16 database for tests that create, migrate or remove data. The harness must reject database destinations that fail its explicit disposable-database checks and keep fixture identities unique. Use a fresh test database or schema for each parallel suite when the safety and isolation rules allow it. Retain only synthetic values in CI snapshots and logs.

1. Check startup and readiness against a fresh database before migrations. Apply explicit migrations using the documented migration flow. Confirm the migration manifest and status, then verify liveness and readiness without a browser.
2. Exercise each documented route with an authorized key and required user scope. Add a malformed input, missing scope, absent key and invalid key. Verify no invalid request writes data.
3. Create **workspace A, user A** and **workspace A, user B**, plus **workspace B, user A** with the same user ID string. Ensure every data operation respects the complete workspace and user boundary. Try a known record ID and cursor in another scope. Search for tokens deliberately reused across scopes.
4. Create records with distinct fixture terms. Search after commit, update one record, then search for the prior and replacement terms. Delete it and verify it disappears. Exercise empty, Unicode and punctuation cases and deterministic tie ordering per contract.
5. Repeat create with the same idempotency key after simulating a lost response. Test concurrent writes, the documented conflict for mismatched input and transaction rollback. Confirm no orphaned state survives a failed write.
6. Restart the service against the same database. Confirm a fresh authorized client sees the original record ID and neighbors in the proper scope. Separately test startup behavior with an unavailable or incompatible database.
7. Force a controlled temporary unavailability and verify readiness, bounded connection behavior and operator-safe diagnostics. Check for redaction of bearer credentials, DSNs and memory text in logs and normalized errors.

Use simple fixture terms and a documented text-search configuration so tests do not depend on stemming, locale or a changing provider. Record search query plan and timing only alongside corpus size, configuration and hardware when collecting local benchmark evidence.

### Concurrent readiness benchmark

Run from the repository root with Node.js 24.24.0, the locked dependencies and a local Docker socket. Use the same local PostgreSQL 16 image for both revisions. Each invocation creates and removes its own PostgreSQL container, binds the service and database on loopback, applies the real migration chain, and uses synthetic HTTP fixtures with lexical retrieval. The service source and the shared fixture must match the reported commit. Build the checkout just before measuring.

```sh
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm run build
LUCID_TEST_DOCKER_SOCKET="/run/user/$(id -u)/docker.sock" \
  node tests/integration/readiness-benchmark.mjs > /tmp/lucid-readiness-baseline.json
```

For system Docker use `/var/run/docker.sock`. The corpus has 1,024 primary records and 64 neighboring records across two other scopes. Point reads rotate through known IDs. Lexical search returns eight of 32 eligible matches. Guarded edits give each client its own record and use the returned revision for the next edit. Withdrawal preview checks eight exact matches, four found only in retained revisions. All four workloads run at one and 16 closed-loop clients. Each of the three rounds has four unmeasured warmup requests per client and 1,024 measured attempts.

The JSON identifies the Git revision, source tree, harness hash, machine, PostgreSQL image and settings. Save every round for both revisions. Latency is the client-observed time through reading and parsing the response, reported with nearest-rank percentiles. Throughput counts verified successes over elapsed wall time. Query histograms count client query submissions inside the HTTP request, including transaction control. The readiness histogram counts the engine, ledger, privilege and shape probes within those requests. Pool acquisition covers the time to receive a driver client, including initial connections. The queued subset records acquisitions that began with no idle client and the pool at its connection limit. Both service and load generator share the Node.js process, so compare runs on the same host under similar load.

Keep the harness hash, fixture, PostgreSQL image and runtime constant for the before-and-after comparison. Copy the same benchmark file into the older source checkout before building and running both revisions. The harness uses the readiness monitor when the server exports it. The measured current host validates on its background cadence during the benchmark. Use an idle reference host and separate JSON files for repeated invocations. Run the correctness tests separately from timing and establish latency ceilings, throughput floors and an error budget from the observed variance before evaluating a readiness change.

### Evidence lookup and withdrawal benchmark

Use the locked dependencies, Node.js 24.24.0 and a local Docker Unix socket. From the repository root on the revision you want to measure, run:

```sh
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm run build
LUCID_TEST_DOCKER_SOCKET="/run/user/$(id -u)/docker.sock" \
  node tests/integration/evidence-benchmark.mjs > /tmp/lucid-evidence-baseline.json
```

Use `/var/run/docker.sock` for system Docker. Each invocation provisions its own PostgreSQL 16 container, applies the committed migration chain and starts the HTTP app on loopback with background readiness validation and no inference provider. It uses the schema and default history policy of the built service. The seed uses ordinary creates and guarded edits. It then assigns the same creation timestamp to the eight oldest matching rows in each scope to exercise UUID ordering. The harness vacuums and analyzes the affected tables before timing and removes its own container and volumes on exit.

The two study scopes begin with 512 and 4,096 live records. Each has a group of eight sparse matches, four live-only and four retained-only, plus references that match exactly 100 and 101 records. Approximately one quarter of the remaining filler records have a retained revision. Matching fixtures in a different user and a different workspace check scope on both axes. The harness verifies exact inspected-row pages at a limit of 100, stable ordering, retries and empty continuing pages. It checks the complete 100-record preview and checks that preview and apply return a scope error at 101. [Evidence lookup and withdrawal API](api.md#find-records-that-reference-a-revoked-evidence-id).

The single-client workloads run from smaller to larger scope. Before any apply in a scope, they measure the first empty lookup page, three sparse traversals and a dense 100-match traversal, and sparse and 100-record withdrawal previews. The two scopes run six and 41 lookup pages per full traversal. Each workload has three rounds of two unmeasured warmups and eight measured samples. In each write round, fresh applies use disjoint sets of four records, with a durable deletion, one live keep and two retained-only keeps. Each round then repeats the same approvals to measure committed receipt replay. Afterward, the harness checks withdrawal and audit counts, removal of a withdrawn reference, and neighboring scope results.

Keep the JSON reports and compare runs with the same harness hash, PostgreSQL image, settings and host. Latency uses nearest-rank percentiles through HTTP and response parsing, including all pages for a full traversal. For eight samples both p95 and p99 are the maximum in the round. Fixture creation, fresh approval preparation and semantic assertions are outside the sample durations. Operations per second use the sum of measured durations. The SQL histogram counts query submissions in the measured HTTP operations, including transaction control. The report includes result counts with no memory contents, evidence IDs, approvals or credentials. A failed assertion or request exits nonzero. These warm-cache, single-client measurements characterize this fixture. Run the [service and PostgreSQL tests](#service-and-postgresql-tests) separately for broad behavior and failure coverage.

## Point-in-time reads

The [PostgreSQL integration suite](#service-and-postgresql-tests) checks the current schema, earlier schema upgrades, and default-disabled time selection. Its synthetic timeline checks exact interval boundaries, disabled-write gaps, scope, the invalid interval constraint, reviewed withdrawal and deletion. The runtime and both SDKs also check shared timestamps through the contract vectors. [Point-in-time API](api.md#read-one-memory-at-a-point-in-time)

The live erasure fixtures cover guarded admin authorization, unavailable historical reads, projection cleanup, scoped replay and rollback on receipt and audit faults. [Erasure API](api.md#erase-a-reviewed-memory)

The expired history pruning tests cover the 100-row cap, deadline and UUID ordering, both scope boundaries, pending withdrawal freshness and authorized receipt replay after a hold and service restart. The rollback fixture suppresses a selected delete, audit insert and receipt insert in turn and verifies a retry can still commit. Run the focused PostgreSQL cases with the local Docker socket configured.

```sh
node --test --test-name-pattern='history pruning' tests/integration/service.test.mjs
```

To run just the opt-in history window fixture, use the following after building and configuring the local Docker socket. It verifies unflagged capture, deadlines, the five-item view, scope, restart and withdrawal of an expired reference.

```sh
node --test --test-name-pattern='operator history retention' tests/integration/service.test.mjs
```

## Lexical recall receipts

The standalone test compares opt-in and default-off lexical search, with filtered and limited results, both scope boundaries and an empty response. It verifies receipt lookup by the server request ID, exact revision order, request failures, durable-write failure at commit, restart and evidence retained after active-storage erasure. The embedded app verifies the persisted receipt before injecting a permission failure, both with a managed readiness gate and with direct database readiness checks. Apply the standard [local Docker configuration](#service-and-postgresql-tests) and build before running the focused fixture.

```sh
node --test --test-name-pattern='opt-in lexical recall receipts' tests/integration/service.test.mjs
```

After recording successful searches, the fixture restarts the standalone service on the same database with `MEMORY_LEXICAL_RECALL_RECEIPTS=false`. Searches with and without matches must succeed without writing receipts, even when a trigger rejects inserts. With the trigger still active, the fixture restarts the service with receipts enabled and expects a correlated `503 unavailable` for the matching query. All earlier receipts, including their timestamps, must stay unchanged. After the trigger is removed, the retry must add exactly one receipt.

The embedded app also uses a local embedding stub to index one of two matching revisions. The same query returns both revisions in lexical mode and only the indexed revision in semantic mode. A trigger then rejects receipt inserts. Lexical search must return a correlated `503 unavailable`, while semantic search still succeeds. Both semantic searches and the failed lexical search leave all earlier receipts unchanged. Removing the trigger lets the lexical retry commit exactly one new receipt.

The compiled service test enables receipts for a restricted PostgreSQL role with only `INSERT` on the receipt table. A separate operator connection checks the server request ID, scope, `legacy` principal, timestamp and two ordered revisions. After revoking `INSERT`, the test waits for readiness to return 503 and checks that the same search returns a correlated `503 unavailable` without a new receipt. Restoring the grant brings the same service back to readiness. Retrying creates a separate receipt and leaves the original unchanged. All three searches have distinct request IDs. Starting with phase 1A, the live report checker requires the compiled service test to pass and exactly one `Lexical recall verified` result confirming receipt persistence before and after grant recovery.

```sh
node --test --test-name-pattern='compiled service and migration commands' tests/integration/service.test.mjs
```

## Executable Gherkin

Run the [service feature](../tests/acceptance/service.feature) after the locked npm install and workspace build. Use Node 24 and a local Docker Unix socket. Set `LUCID_TEST_DOCKER_SOCKET` to `/run/user/<uid>/docker.sock` for rootless Docker or `/var/run/docker.sock` for system Docker.

```sh
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm run build
npm run test:acceptance:strict
npm run test:acceptance:service
```

The root lockfile pins Cucumber.js. The runner executes scenarios serially with zero retries and publishing disabled. It checks the expected scenario and step counts and requires every step and fixture hook to pass. The strict control command checks that undefined, pending and ambiguous steps, an empty selection, a step-free scenario and a skipped hook each produce exit 1. The service command expects five scenarios and 25 passing steps.

The service scenarios share the native suite's disposable PostgreSQL 16 and service lifecycle. Cross-workspace searches and competing writes use the live scoped HTTP listener. The replay scenario restarts the compiled CLI against the retained fixture database. The deletion scenarios verify the public read and recall outcomes, the original create receipt and content-free tombstones.

Run `npm run test:acceptance:scope` with the same local Docker socket to check the scope assertion itself. Each control first obtains authorized live search responses. It then substitutes one fixture observation with a single valid result from either another user or another workspace. Each child must reject the same ownership step with exit 1, finish all five scenarios, and remove its own database. The outer command passes only when both rejections match. The normal service command runs without substitutions.

The [browser feature](../tests/acceptance/browser.feature) shares the native Chromium and BFF harness over a disposable Memory service. Use the same Docker socket setting and build the demo assets after building the workspace. Install the locked Chromium or set `CHROME_BIN` to an absolute executable path for a compatible local browser.

```sh
npm run build:web --workspace demo/frontend
node node_modules/playwright-core/cli.js install chromium --only-shell
npm run test:acceptance:browser
```

The browser command expects one scenario and five passing steps. Reusing previous text changes the focused edit field and sends no write. An independent authenticated browser context reads the unchanged record and predecessor. Explicit Save sends one guarded text edit. The visible record updates, the persisted revision advances, and the predecessor clears when retention was left unchecked. The runner reports aggregate outcomes and numeric failure locations. See the [risk checklist](quality-qa.md#risk-checklist).

The scenario uses the keyboard to show the retained version, traverse to and from its reuse button, prepare the draft, and explicitly save. The native browser gate also checks visible focus during read recovery and deletion. A source-mapped [React test](../tests/integration/dashboard-focus.test.mjs) covers the handler outcomes with controlled responses. Run it after the workspace build with `node --test tests/integration/dashboard-focus.test.mjs`. The changed-source gate runs it alongside the existing Node suite.

## Installed SDK acceptance

Run `bash scripts/autodev-verify 1B` from the repository root. It preserves the workspace and PostgreSQL gates. TypeScript and Python public methods consume the same [wire fixtures](../tests/fixtures/contracts/sdk-http.json). Local HTTP receivers test redirect containment and deadlines with slow response bodies. A controlled TypeScript response stream fails after validated headers to check safe HTTP correlation and retry eligibility for reads and writes. React tests exercise query and session changes and ignored cancellation without a browser.

The gate installs the client and contracts tarballs without React or PostgreSQL packages, builds a browser bundle from separately installed browser and React exports, and installs the wheel and source distribution into separate Python environments with runtime dependencies from the lockfile. Installed Node and Python processes share the same live service and verify matching record IDs in both directions, scoped denial, pagination, replay and deletion. Unit coverage includes the SDK code. Live workspace coverage excludes the separately installed artifact paths.

After the workspace build, run `node --test tests/plain-cli.test.mjs`. The test launches the compiled TypeScript example as a child process against a disposable loopback service. It checks the scoped wire requests, supplied and generated create keys, the ID-only `get` and explicit `show` outputs, and safe stderr on correlated errors. The installed CLI checks exercise persistence against PostgreSQL.

For ordered continuation, the installed TypeScript client obtains a one-item page and the installed Python wheel continues it with a two-item page. Its cursor then goes to both the Python source distribution and the TypeScript client. Each must return the same two terminal positions and a null cursor. Worker pipes carry the opaque tokens privately. E12 requires the separate HTTP and installed pagination results. The [QA runbook](quality-qa.md#deterministic-pagination) describes the SQL and terminal-page controls.

## Demo and browser checks

The [superseded session refresh cases](quality-qa.md#superseded-dashboard-session-refresh) check that a failed or malformed old GET cannot clear a newer identity, record or unsaved draft. The deferred native transport delivers these replies after cancellation.

The [BFF session expiry and response checks](quality-qa.md#demo-bff-session-expiry-and-response-handling) cover a normal request whose issued session crosses its deadline during body reading, the exact 256-session cap and the safe response adapter. The native fixture verifies no upstream dispatch on refusal. The separate Chromium journey verifies the live host and persisted behavior.

The [session deadline and retained-history checks](quality-qa.md#dashboard-session-deadline-and-retained-history) exercise a stalled bootstrap, explicit refresh, a normal signed-out result and an already-revoked sign-out. They also check empty history, a blocked copy into a dirty draft and context deselection. The native fixture checks each scoped request and verifies these actions send no memory write.

The [same-scope refresh regression](quality-qa.md#repeated-refresh-in-one-dashboard-scope) exercises deferred older successes and session refusals in the native dashboard. The headed suite holds a real older list response through another refresh, then checks visible draft and list state and the exact PostgreSQL-backed record before and afterward.

Run `bash scripts/autodev-verify 1C` from the repository root. It builds the Vite assets, verifies the BFF ingress and session policy, and runs the production dashboard and independent React example in Chrome or Chromium. The browser uses the exact Vite origin and reaches the actual Express BFF, Memory process and disposable PostgreSQL database. The gate runs the shipped Node and Python examples in clean SDK installs.

The native Node suite also mounts the compiled React example with the public browser SDK and staged synthetic HTTP responses. It checks session loading and recovery, same-key save retry, the active identity's search results, and cancellation on unmount. Chromium acceptance verifies the built bundle, live host and persisted records.

After the workspace build, run `node --test tests/integration/dashboard-save.test.mjs` to exercise the compiled dashboard through the same browser SDK. The native cases check that drafting and invalid inputs send no create, pending submissions stay locked, and a failed scoped confirmation read after HTTP 201 preserves all fields. An explicit retry sends the original payload and key. Changing text, metadata or the source reference creates a new key. The fast and E12 gates run these cases separately from the unit suite used for the dev13 package comparison. The changed-source gate measures them alongside the dashboard focus integration.

The Chromium gate drops one genuine committed create response, then returns a correlated 503 for the first scoped confirmation read after an explicit replay receives HTTP 201. It verifies the visible warning and preserved draft during both failures. An explicit retry confirms the original record through the live BFF and clears the draft. PostgreSQL checks prove that the uncertainty and retries leave one linked row and one receipt with their original identities.

The same native dashboard suite checks retained-text edits. Preparing the draft sends no write. A re-read that finds a changed current revision or an absent or changed predecessor hides the previous version and leaves the draft intact. The test checks that a current-revision mismatch requires **Review latest** and that an unavailable predecessor requires a fresh history read before reuse. It also checks that a stale guarded PATCH blocks another Save. **Review latest** reads the scoped record and preserves the draft. A changed revision clears the stale retention choice. A separate synthetic history-read failure checks that review of the same saved revision preserves the retention choice. Only a later explicit Save sends the draft text and the reviewed revision. Older records without a revision remain viewable with edits disabled. Chromium observes the refusal, the correlated 409 and the review GET through the live BFF. A second browser context reads the record and predecessor before and after review, then verifies the same record after Save.

The dashboard tests also hold a POST selecting an identity through teardown, verify its abort before delivering a late response, and confirm there is no memory request. A simulated transport failure before response headers leaves the stored list and draft visible, shows a fixed read error without a request ID, and waits for an explicit retry. Direct native calls to the disabled identity and approval callbacks verify that pending or tokenless operations cannot start another action. Duplicate approval and a fourth selection leave the original three IDs intact without another request.

The guarded edit expiry case stages one scoped PATCH, verifies identity controls are disabled while it is pending, then receives a correlated `401 session_required`. The workspace and draft clear and sign-in becomes available without a retry. Chromium requests previous-version retention in the refused PATCH, verifies the exact stored record and history through a separate authorized context, and opens the saved text after explicit sign-in.

The native dashboard suite holds a scoped list read while switching identities. It verifies that the old request aborts before either response settles, and that a late response cannot restore the old record or draft. A correlated session expiry clears the workspace until an explicit sign-in provides a valid session. Chromium checks the actual 401 and verifies that the original record is still stored after signing in again.

The session refresh expiry case holds a session GET while the signed-in workspace still contains a draft and approvals. A separate scoped list returns `401 session_required` and aborts the refresh. The native fixture delivers and parses the old success after abort and checks that it produces no workspace or new read. Chromium revokes the subject session through the live BFF before its list request, releases the older refresh reply, and independently compares the saved record across expiry and sign-in.

The cold dashboard session check stages a 503 before the first session resolves. It verifies safe guidance, no scoped request or automatic retry, and a clean workspace loaded only after explicit **Refresh session**. Chromium controls the initial 503 on reload and recovers through the live BFF. A separate case holds the ordinary record-detail GET during an identity switch. Native tests verify cancellation before release and both test layers verify that the old record and draft stay hidden after release. Chromium also verifies the old record is unavailable in the new scope and can still be read after switching back.

During context assembly, a session-expiry 401 takes precedence over a 503 on an earlier approved read. Native coverage also delivers a healthy approved record while the 503 is held and checks that no partial preview appears. Chromium delivers a real BFF 401 before releasing the controlled 503. It checks that the workspace clears without another request and that a separate session reads the same persisted records. Explicit sign-in opens a workspace with empty selections and draft.

Reopening a clean card after another session edits the record clears the prior preview and withdraws only that record's old approval. The native test checks the exact scoped reads, an unrelated approval, and a new draft that stays editable through reapproval. Chromium reopens the exact record saved by the other session and compares the persisted revision before and after reapproval. The preview shows the committed text. Only explicit Save sends the draft with the reopened revision guard.

Opening a missing approved record withdraws its approval and clears the assembled preview while preserving another record's edit. A fresh dirty record keeps its draft when reselected. Reselecting that record after it becomes stale performs the scoped review GET and displays the latest saved text with the same draft. Chromium verifies the actual deletion, the detail 404 and the persisted revision through a separate session.

Multiline metadata paste and drop preserve the field value, show the single-line warning and block recall even when the form handles submission directly. The native renderer separately exercises an accepted single-line paste and both CR and LF drop input. Chromium verifies the canceled transfers, the exact scoped search after correction and the unchanged saved record. An empty filter value remains an exact empty-string match.

The native recall case checks the trimmed query, exact source reference, UTC date, empty metadata string and opt-in explanation in the scoped request. A new submission aborts the previous search and keeps a late record and its explanation out of the current result. A correlated read failure preserves the form for an explicit retry. Chromium searches while the disposable Memory service is stopped, observes the warning and request ID, and verifies that retry after restart recalls the same persisted record and displays its explanation.

A separate native recall case delivers a correlated `401 session_required` to the current scoped search after a prior search displayed a record and explanation. It checks that the workspace and unsaved draft are cleared, no request follows expiry automatically, and explicit sign-in restores a clean workspace. Chromium observes the same 401 from the restarted BFF in a separate signed-in context and reads the original stored record after signing in again.

The native dashboard detail cases independently vary the optional source reference and stored metadata. The scoped detail read shows the record ID, a literal source reference when supplied, and stored metadata as plain JSON when it has keys. Separate history cases keep the same predecessor present and vary only its metadata. The history panel shows its own JSON when populated and preserves the current metadata and draft in both cases.

For a focused browser run after building both applications, set `CHROME_BIN` to an absolute Chrome or Chromium binary path and run `npm run test:demo:ui`. With no override, install the locked browser with `node node_modules/playwright-core/cli.js install chromium --only-shell` when running this focused command. The cumulative verifier can install that browser itself. The test uses disposable browser profiles and separate contexts. See the [walkthrough](demo.md#walkthrough) for a manual check.

`npm run test:demo` verifies the BFF response to an upstream page containing an authorized row and a foreign row. The BFF sends a generic, locally correlated `503 unavailable` for the entire page. The response and request log omit both rows' private values and the cursor. The same session reads an authorized page on retry.

The loopback BFF suite also checks exact session scope on record and predecessor reads, including an empty predecessor and a malformed upstream reply. It checks the generic correlated response and bounded logs, then verifies recovery through the same session. An edit conflict preserves its safe correlation. An explicit retry forwards the reviewed revision, text, metadata and retention setting using the public SDK. The live Chromium suite separately reads the persisted record after Save.

The same native suite separates the demo health summary from the session-protected SDK health and readiness endpoints. A real loopback upstream keeps liveness healthy through a readiness outage, then recovers. The suite checks the locally correlated summary, the safe readiness error on the alias, and the exact credential-free upstream probes. Absent sign-out, a missing create key, unsupported media and invalid JSON send zero SDK requests. A corrected scoped search forwards its exact limit, source reference, creation cutoff and metadata filter. A metadata-only PATCH forwards explicit `retain_previous: false` with text and revision omitted. The SDK forwarding fixtures check the wire and response. The live Chromium suite provides the separate persisted edit evidence.

On a local graphical session, install the full pinned Chromium with `node node_modules/playwright-core/cli.js install chromium` and run `LUCID_TEST_HEADFUL=1 npm run test:demo:ui` for the same automated assertions in a visible window. The [manual QA runbook](quality-qa.md#manual-keyboard-and-recovery) describes what to observe in a separate manual pass.

The create-replay journey drops the browser response after the real BFF confirms the original write. Before retrying, recall the saved record while the draft and identity remain active. Explicit Save must send the same key and return the same receipt. The browser checks the visible record and the fixture queries PostgreSQL to count the scoped row and receipt before and after retry. E12 requires both replay acceptance groups.

| Browser or host scenario | Assertion |
| --- | --- |
| Remember and recall | Saving persists to the live Memory service. A fresh browser context as the same identity finds the same ID through the host |
| Switch scope | A separate identity cannot see the record. A slow request from the previous identity cannot reinsert its cached or pending data into the new view |
| Lifecycle | Edit and deletion reconcile the record detail, list and retrieval views. A failed mutation keeps known data visible |
| Session | Anonymous and expired sessions give a clear recovery path. Invalid origin and expected-user mismatch are rejected on protected browser routes |
| Failure | A stopped upstream produces a visible retryable read state. Invalid body and missing record are distinguishable without leaking stack traces |
| Secrets | Inspect build output, browser request headers, test traces and logs. The browser never receives a service API key or database setting |
| Usability | Complete identity selection, search, editing and confirmation from the keyboard. Loaders and empty/error states have meaningful labels |

Host mapping tests can use synthetic upstream responses to trigger errors. Run at least one browser suite with both real host and Memory API processes and a disposable database. UI fixture success alone cannot establish migrations, authorization or persistence.

## Compose and release checks

E12 also exercises failed restore rollback and retry. The disposable restored target uses an archive at the current schema revision generated by the Compose fixture. PostgreSQL rejects a post-data Memory index after the migrator can see archived memory rows and receipts. The verifier requires the fixed diagnostic, checks that the entire schema is absent and confirms that the source service is still ready. It removes the fault fixture and restores the same checksummed bytes. The existing grant, migration ledger, scoped HTTP, receipt and tombstone checks run before the terminal acceptance marker. The E12 report requires the fault and recovery markers once and in order.

E12 also rejects one synthetic HTTP create through a temporary database constraint. The rejection returns a generic correlated error and leaves no memory or receipt. The test reads both database log streams privately and checks for the named error and absence of row values and credentials. After the constraint is removed, retry creates one record and receipt. The exact receipt replays after database recreation on the retained volume. The E12 report requires one exact diagnostic redaction result.

The Compose fixture also checks the runtime role's status before migration, before runtime grants, and after readiness. Its post-backup deletion drill creates and edits a synthetic record before the dump, deletes it on the source afterward, and confirms that the isolated restore still contains the archived record and predecessor. It reapplies the scoped deletion, then verifies HTTP absence, persisted scrubbing and an unchanged replay receipt on both databases.

The same disposable dump includes an already committed [reviewed erasure](operations.md#reconcile-reviewed-erasures-after-a-logical-restore) in a separate user scope. The restored service accepts concurrent exact replays and a replay after restart. It rejects a mismatched revision with the original key and returns `404 not_found` for a fresh key. The archived receipt and every scoped audit event stay unchanged, including the original principal, sequence and hash. The erased record and its history stay absent, and the sibling record stays readable and unchanged.

In another scope, the source sets a [history hold](operations.md#set-or-release-a-scoped-history-hold) before the dump, then confirms its release and the reviewed erasure afterward. The isolated restore passes `/ready` while the reviewed record and its predecessor are still readable. The original erasure returns `409 history_hold` and leaves the records, receipts and audit chain unchanged. The drill replays the confirmed release with its original key and verifies one linked release event. Replaying the earlier hold request returns its historical receipt and leaves the scope released.

A stale revision then returns `409 revision_conflict` without consuming the erasure key or changing the released state. Concurrent requests with the original key and reviewed revision commit one receipt and one new target audit event. A retry after restart preserves both. Current and historical reads return `404`, lists and lexical search return only the surviving sibling, and the source evidence stays unchanged. Keep application and worker traffic closed until reconciliation is verified.

Both erasure scopes use the same two [evidence references](api.md#find-records-that-reference-a-revoked-evidence-id). Before erasure, one matches only the retained predecessor and the other matches the live target and its sibling. The restored hold and stale revision rejections preserve those matches. After erasure on the source and after replay and restart on the restore, the first lookup is empty and the second returns only that user's unchanged sibling. The drill checks the current revisions, live and retained flags, and terminal cursor on each lookup.

The [post-backup retention drill](quality-qa.md#post-backup-retention-reconciliation) uses the public TypeScript SDK to check atomic rejection of a source approval on an older restore, then reconciles the exact confirmed IDs through scoped DELETE. The held control stays live and the original create receipts replay on both databases.

The [post-backup profile drill](quality-qa.md#post-backup-profile-reconciliation) uses the built public Node SDK to show an archived winner before scoped reconciliation. The next refresh returns the surviving value with its current revision and evidence. An in-process session model replaces the cached projection and verifies that a key omitted by refresh is absent when reads reopen.

After the [workspace build](development.md#install-and-build), run the focused Compose fixture without staging release archives using the local Docker Unix socket.

```sh
socket="/run/user/$(id -u)/docker.sock"
if [ ! -S "$socket" ]; then socket=/var/run/docker.sock; fi
node tests/integration/compose-release.mjs "$socket" --verify-restore-rollback
```

Earlier release phases use the historical restore path. The non-publishing PR suite runs the native unit and report controls. Run E12 for the real Compose faults and recovery. See the QA runbook for [transactional restore](quality-qa.md#transactional-restore-recovery) and [PostgreSQL diagnostic redaction](quality-qa.md#postgresql-diagnostic-redaction).

Run `bash scripts/autodev-verify 1D` to retain all prior suites and run the [Compose install and recovery procedure](operations.md#local-compose-install) against two isolated projects. The operational check builds the pinned image without a build cache, verifies loopback exposure and migration readiness, and stops and recreates the service and database on the retained volume. It restores a checksummed PostgreSQL dump into an independent fresh project. The live checks compare scoped reads, search and original replay receipts. Database assertions confirm schema compatibility and content-free tombstones. The script reports observations and checksums from synthetic fixtures. JavaScript harness code, image layers and PostgreSQL SQL are outside the TypeScript and Python coverage counts. The same compiled service and SDK paths already report coverage in the earlier gates.

The gate stages the seven archives exercised by the clean consumers after all checks finish. See [release and distribution](releasing.md#prerelease-verification).


### Earlier-image rollback drill

Run the independent deep check from a clean Git checkout with the pinned earlier commit in its history. Use Node.js 24, Python 3.12, uv and a local Docker Compose daemon.

```sh
bash scripts/autodev-verify rollback
```

The verifier checks the exact schema-1 rollback witness `56dcefb9c88ee8d47b48f9ab058eb53e38d069a6` and builds both images from verified Git archives. The old service uses schema 1 and unguarded HTTP v1 calls. The candidate upgrades the original database to its current schema revision and records a new fixture write. The historical image refuses the upgraded ledger. It becomes ready after restoring the original checksum-verified archive into a separate PostgreSQL 16 project. The drill checks actual image IDs, source readiness, scoped record identity, edited content, create receipts and scrubbed deletion, and verifies that the post-backup write stays on the upgrade.

To rehearse an upgrade from the prior LucidLLM dev14 snapshot, use `57fbeb3b6671ef4ce3bf7aca91b4e2bd3ce05117` (tree `e6ede5ddad745ce58cde9408b7ca15e4985a5e4a`).

```sh
bash scripts/autodev-verify rollback campaign-seed
```

This mode starts at schema 4 and checks all four original migration files, the retained revision and predecessor, source filtering, and the original create receipts. It restores the pre-upgrade archive separately under the schema-4 image.

The command uses only its own projects and scratch data. It rejects a checkout missing the pinned object before using Docker. It is separate from the short pull request path. See the [QA runbook](quality-qa.md#earlier-image-rollback) for expected outcomes and evidence.

## E01 source reference acceptance

Run `bash scripts/autodev-verify E01` at the repository root. The gate repeats the entire 1D suite before staging and requires evidence of the following live cases.

- Upgrade a disposable revision 1 database with original live and deleted receipts. Keep their IDs, old fingerprints and omission behavior. Refuse a gapped ledger.
- Round-trip a scoped opaque reference through raw HTTP, installed TypeScript and Python clients, and the actual Chromium dashboard and Express BFF. Preserve it through a text edit, reject reference edits and conflicts on replay, and clear it on deletion.
- Restore a Compose backup into an independently credentialed target. Verify the retained live reference, cleared tombstone, original receipts and restored migration ledger.

## E02 guarded-edit acceptance

Run `bash scripts/autodev-verify E02` from the repository root. It retains 1D and E01 and requires the following new outcomes.

- Upgrade live revision 2 storage with original records, source references and receipts. Confirm the migration adds the edit field without a row rewrite.
- Hold a synthetic record lock until two scoped edits are waiting with the same revision. Exactly one succeeds. The loser sees a safe conflict, and a different scope sees the existing missing-resource response.
- Retain the current token across a service restart and Compose restore. Clear the stored token on deletion. Verify independent post-restore edits produce different revisions.
- Exercise matched and stale writes through installed SDKs. Two Chromium contexts verify that a competing session can change the record and that a stale draft survives until explicit review and resubmission.

The [PostgreSQL service suite](../tests/integration/service.test.mjs) also verifies direct deletion auditing. It upgrades a populated schema-15 ledger with an existing tombstone, verifies its earlier withdrawal checkpoint and appends a new direct delete. It checks concurrent deletes, both orderings of a racing guarded edit and delete, denied requests, and suppressed deletes and audit inserts. Those assertions verify the committed revision, original receipt, tombstone timestamp and rollback of history and the semantic projection. The [offline verifier tests](../tests/withdrawal-audit-verifier.test.mjs) check signed ranges with direct delete events and reject malformed or replaced effects.

## E03 previous-version acceptance

Run `bash scripts/autodev-verify E03` from the repository root. The gate retains 1D, E01 and E02 and requires these additional checks.

- Upgrade a revision 3 database with existing edit tokens and receipts. No predecessor is invented for old rows.
- Verify the opt-in requires a current guard, the one predecessor reflects the previous live contents, stale and failed writes preserve it, and an ordinary edit or deletion clears it.
- Use installed npm and Python clients to read a retained version through the same service. Chromium verifies opt-in, explicit loading, scoped absence for another identity and clearing after an ordinary edit.
- Verify retained history survives restart and Compose backup and restore. A deleted record has a scrubbed tombstone and replay returns the unchanged receipt.

## E04 exact source-filter acceptance

Run `bash scripts/autodev-verify E04` from the repository root. The gate retains the full 1D and E01–E03 suites and adds these checks.

- Reject invalid source values and verify that omitted and supplied filters encode correctly in the shared contract and both SDKs.
- Use PostgreSQL 16 to check case-sensitive eligibility, both scope predicates, lexical matching and sorting before the result limit. Deleted records stay absent after create replay.
- Use the installed TypeScript and Python clients on the same live service. Chromium exercises changing and clearing the filter through the real BFF and hides results from superseded searches and other identities. The React hook test changes only the filter on a mounted component and delivers the older result after the current one.
- Check exact-source retrieval after isolated Compose restore. The database ledger stays at revision 4 and the gate prepares seven freshly built and tested archives.

## E05 bounded context preview acceptance

Run `bash scripts/autodev-verify E05` from the repository root. It retains 1D and E01–E04 and checks the dashboard through its actual BFF, Memory API and PostgreSQL.

- Prove that the fourth approval is disabled, that the three unique approvals keep selection order, and that removing one frees a slot. Assembly requests only the approved IDs in the active scope. A pending read keeps the entire output hidden.
- Verify literal committed text and IDs in the preview. Exercise a draft, source reference, metadata and retained prior text in the fixture. Changed or deleted records, service outage and a delayed response from a previous identity produce no assembled output.
- Reapprove an inspected current revision and retry an unavailable assembly after service recovery. Confirm own edits and deletes clear the preview. The baseline Compose backup and restore checks still run. Context is a browser view without a storage migration or a separate restore path.
- The [native dashboard tests](../tests/integration/dashboard-save.test.mjs) settle replies in reverse order and verify that a changed revision, missing record, wrong returned record ID or correlated read failure withholds the entire preview. Chromium checks the displayed IDs and text and reads the persisted source and metadata in a separate session.

## E06 lexical explanation acceptance

Run `bash scripts/autodev-verify E06` from the repository root. It retains 1D and E01–E05 and requires the explanation checks.

- Verify shared request/response vectors for omitted, false, true and invalid flags. Reject missing, inconsistent and descriptors with extra fields through both clients. Check that an older service's validation response sends no retry.
- Compare the same ordered item arrays with and without explanations across filtered and ordinary PostgreSQL searches. Validate empty, denied and predecessor-only cases. Only the requested search criteria are eligible for disclosure.
- Exercise both clean installed SDKs, the mounted React hook and real Chromium through the BFF. Confirm that expired or superseded results cannot supply the displayed explanation.
- After isolated Compose restore, compare exact source-filtered queries for live and deleted records. The cumulative gate stages seven freshly built and tested archives.

## E07 scoped export acceptance

Run `bash scripts/autodev-verify E07` from the repository root. It retains 1D and E01–E06 and requires the installed CLI file-boundary cases.

- Use the Python program with a clean installed wheel against PostgreSQL 16. Verify exact ordered live records and metadata, separate user and workspace scopes, an empty scope, invalid credentials and refusal over the 100-record bound. Filter deleted and prior versions out of the resulting file.
- Verify mode `0600`, a private parent, atomic exclusive publication and preservation of existing files and symlinks. Race two installed processes for the same output. A failed service read leaves the destination absent and emits a fixed error without memory contents.
- Exercise wrong user and duplicate IDs, failed file and directory sync and late destination races independently. Measure SDK and example lines and branches separately. The full isolated Compose restore still runs with the prior service assertions.

## E08 lexical retrieval evaluation

Run `bash scripts/autodev-verify E08` from the repository root for the full 1D and E01–E08 gate. For a focused run, build the npm workspaces and run `npm run test:demo:db` with the documented local Docker socket. Both runs seed a versioned [synthetic fixture](../tests/fixtures/retrieval/lexical-v1.json) into the disposable PostgreSQL 16 harness and run the compiled HTTP service. The fixture records expected order and relevance judgments separately from observed results. Start a new fixture version when changing the corpus or judgments to preserve comparability.

The service must return the exact ordered labels at a limit of three in every round. Equal-ranked fixture rows get stable test-only timestamps so recency assertions are repeatable. Separate credentials and users demonstrate that records are searchable in their own scope and invisible to the requested scope. An immediate read after a guarded edit excludes old text even when a predecessor remains retained. An immediate read after delete or create replay excludes the retired record. The test report gives a fixture SHA-256, seeded and live row counts, and the backing table's row counts so focused and cumulative runs can be distinguished.

- **Supported lexical cases** contribute to macro Recall@3 and MRR@3. Recall divides the number of returned gold labels by the case's total gold labels. Reciprocal rank is one divided by the first gold match's one-based position, or zero when no gold label appears. Each metric averages across lexical cases.
- **Expected-empty cases** report the number of empty searches out of their separate case count, including tokenless queries, exact source mismatch, obsolete versions and foreign scopes.
- **Semantic-only diagnostic** reports hits for a hand-labelled paraphrase with no lexical overlap. This cohort stays outside the lexical averages. The contradictory-facts case records both live candidates because deciding which fact to use belongs to the application.

Latency is a local observation from one warm-up round and five measured rounds over the full stable case sequence, with one request in flight at a time. A monotonic timer measures loopback HTTP through response decoding, including the service and PostgreSQL. The report gives nearest-rank p50 and p95, measured sample count, Node and PostgreSQL versions and coarse hardware context. No time threshold determines acceptance. Interpret the result for this synthetic corpus and runtime configuration. There are no model calls or provider costs in the exercise. The stricter gate requires the report and the actual fixture assertions before packaging. The JavaScript harness and SQL fixtures stay outside product coverage totals.

### Bounded English lexical evaluation

After the [workspace build](development.md#install-and-build), configure the [local Docker socket](#service-and-postgresql-tests) and run this separate PostgreSQL 16 experiment from the repository root.

```sh
node --test --test-name-pattern='bounded English lexical evaluation' tests/integration/service.test.mjs
```

The [labelled challenge](../tests/fixtures/retrieval/lexical-challenge-v1.json) compares default HTTP search with two [test-only English queries](../tests/integration/bounded-lexical.mjs) on 30 synthetic records. English search requires either all or any of the remaining terms after stemming and stop-word removal. Both experiments rank matches with `ts_rank_cd`. The eight natural-language and inflection cases each have one relevant record. Recall and reciprocal rank are macro averages. Off-target results count all other records returned in the top five across those eight searches.

| Search | Recall@5 | MRR@5 | Off-target results |
| --- | ---: | ---: | ---: |
| Default HTTP, all terms | 0.125 | 0.125 | 0 |
| English, all terms | 0.625 | 0.625 | 0 |
| English, any term | 1.000 | 0.552 | 19 |
| English, any term only after an all-term miss | 1.000 | 0.760 | 10 |

The fallback simulation uses the any-term list only when an admitted all-term search returns no results. It never fills a short list or treats a capacity refusal as a miss. It reuses the two measured lists on a fixed corpus and does not measure latency or consistency under concurrent writes.

Any-term search found every target but ranked six below first place. Fallback preserved five first-place hits and recovered the other three targets at ranks 2, 4 and 3. It returned nine fewer unrelated results than always using any-term search.

Of the 15 separate controls, seven triggered fallback. Five stayed empty. An expected-empty query returned two unrelated records, and a paraphrase returned two unrelated records while still missing its target. Fallback avoided the four extra results that any-term search added across two exact queries. User and workspace isolation, edits, deletion, source and time filters retained the expected results. The E08 fixture and its scores remain separate. Hybrid weighting would require a combined lexical and semantic evaluation.

The experiment checks up to 65 live rows after applying workspace, user, exact source and inclusive creation filters. At 64 it ranks the full eligible set and returns no hits for a stop-word-only query. At 65 it reports capacity without vectorizing documents or returning partial hits. A narrower filter restores eligibility. This cap bounds document vectorization only. Scanning and filtering may still cost more. The service keeps its existing search configuration and schema. A public option would need representative scale, deadline and compatibility checks.

#### Separate test of the fallback rule

The same command evaluates a [second synthetic corpus](../tests/fixtures/retrieval/lexical-holdout-v1.json) under a separate user. The 16 records, questions and relevance labels were fixed before scoring. Each of eight questions has one answer. A record that repeats the question without answering it counts as unrelated. Four further questions have no answer despite sharing terms with the records. Only the last column counts results for those four questions.

| Search | Recall@5 | MRR@5 | Off-target results on answerable questions | Results on unanswerable questions |
| --- | ---: | ---: | ---: | ---: |
| Default HTTP, all terms | 0.250 | 0.250 | 2 | 0 |
| English, all terms | 0.500 | 0.500 | 2 | 0 |
| English, any term | 1.000 | 0.875 | 10 | 10 |
| English, any term only after an empty all-term result | 0.750 | 0.750 | 6 | 10 |

Fallback recovered two answers at rank one. It missed two more because all-term search returned an unanswered question about kiln gloves or the rehearsal hall. Any-term search ranked the answer second in both cases. All four unanswerable questions triggered fallback and returned unrelated records. The rank advantage over always using any term on the first corpus did not carry over to this one. These small synthetic sets do not establish which rule works best for application traffic.

### Filtered English ranking and default recall receipts

Run this [separate comparison](../tests/integration/filtered-lexical.mjs) with the same build and Docker setup.

```sh
node --test --test-name-pattern='filtered English ranking' tests/integration/service.test.mjs
```

The test seeds 64 eligible records with 32,768 ASCII bytes and over 3,000 distinct tokens each. It compares the first five current revisions from test-only English SQL with an independently expected order, the default HTTP response and its stored lexical receipt. The query term matches both configurations. A retained edit, an inclusive creation boundary, case-sensitive source, literal metadata key and string value, a boolean lookalike and neighboring scopes exercise filtering before the 65-row probe limit. A separate control counts live rows without source or metadata filters to detect a deleted row entering the probe.

Adding a 65th eligible record that does not match the term leaves the default response and receipt order unchanged. The English experiment reports capacity and skips document vectorization even for stop words. Only the default HTTP search writes receipts here. This fixture makes no general claim that the two ranking methods agree.

### Bounded English concurrency benchmark

Use the same build and local Docker setup on an idle host. Repeat the [benchmark](../tests/integration/bounded-lexical-benchmark.mjs) with a separate output file for each run. Keep the source revision, PostgreSQL image, host and query hashes with the results.

```sh
node tests/integration/bounded-lexical-benchmark.mjs > /tmp/lucid-bounded-lexical.json
```

The disposable PostgreSQL 16 fixture seeds three users through HTTP. At 64 records of 32,768 ASCII bytes each, the queries match all records, one record or no records after stop-word removal. At 65 records, both matching and stop-word-only queries must report capacity. A case-sensitive source filter selects one of 512 records. Each attempt checks the probe count, vectorized count and exact ordered IDs at a limit of five. The experimental `skipEmpty` variant skips document vectorization when the English query has no remaining terms. It still checks capacity.

Each workload alternates variant order across three rounds. Four concurrent clients run one warm-up batch and two measured batches per variant per round. Each report separates warm-up and measured results. Nearest-rank p50, p95 and maximum include all attempts from pool submission through result decoding or failure. Throughput counts correct results per wall-clock second. The benchmark exits nonzero for mismatches, database errors or timeouts, including during warm-up. The statement and client query timeouts are 3,000 and 3,500 ms. These loopback SQL measurements exclude HTTP and service overhead. Repetitive text and small sample counts limit generalization. No latency threshold qualifies a public search mode.

## E09 inclusive creation-time cutoff acceptance

Search uses the persisted creation timestamp and combines the optional inclusive cutoff with scope, exact source and live text before ranking and limiting. A PostgreSQL fixture sets adjacent creation times around the cutoff. It verifies the exact boundary, a higher ranked older record edited after the cutoff, separate user and workspace positives, and excluded predecessors and tombstones.

Shared contract vectors cover canonical UTC millisecond strings and rejection of malformed values. Installed TypeScript and both Python distributions prove inclusion and exclusion on adjacent milliseconds through the same service. Chromium uses a non-UTC timezone to prove the submitted UTC date, delayed-response suppression, clearing and scope through the real BFF. Compose verifies the same persisted cutoff after restart and isolated restore. The cumulative verifier requires the E08 evaluation and these E09 checks.

## E10 offline export verification

The focused Python suite checks fixed v1 bytes, a large escape-heavy 100-record export, strict JSON decoding, UUID order and uniqueness, bounded reads, and private filesystem behavior. The real E07 harness passes genuine zero-, two- and 100-record exports from PostgreSQL to the copied CLI in the clean wheel consumer directory. The verifier subprocess runs with no Memory environment and disables Python site packages. It returns only the version and count or a fixed error code. The harness compares input bytes, timestamps, modes and inodes, and verifies safe refusals for a scope mismatch, duplicate JSON fields, a symlink and an oversized file.

Run `bash scripts/autodev-verify E10` from the repository root. The gate requires the offline outcomes and retains the complete E01–E09 and 1D checks, including the existing browser and independently restored database suites.

## E11 exact metadata string acceptance

Shared contract vectors and both SDKs prove closed request shape, literal keys, exact empty values, UTF-8 bounds and rejection before transport. The PostgreSQL suite checks exact metadata with lexical, workspace, user, source and creation-time predicates before rank and limit. It distinguishes text from other JSON types and Unicode variants, and checks that guarded replacement and deletion change live membership without searching retained versions.

Both installed SDKs use the same live service. React checks equality by submitted key and value and suppresses a stale request when only the filter changes. Chromium submits, changes and clears the filter through the real BFF and tests denied scope. The independent Compose restore proves the same string semantics and delete behavior. Run `bash scripts/autodev-verify E11` for these checks and the complete earlier gates.

## E12 previous text draft acceptance

Chromium creates distinct live and retained text and metadata through the actual BFF and PostgreSQL-backed service. The browser verifies that the action refuses a dirty draft and an identical predecessor. It copies a fresh matching predecessor after one scoped read and leaves the live record and approved context unchanged. A second editor advances the revision. The old save is rejected, then an explicit review and a new text-only guarded save persist the draft while preserving live metadata and source.

The browser also refuses a changed or deleted predecessor and holds a genuine response until after an identity switch to prove the prior response cannot populate the current draft. Run `bash scripts/autodev-verify E12` to include those checks with all earlier gates and the seven freshly tested release archives.

## Reviewed evidence withdrawal acceptance

Use the [synthetic CLI walkthrough](../examples/plain/README.md#preview-and-verify-an-evidence-withdrawal) against a disposable service on schema 11 or later. Confirm that preview leaves both facts searchable. Approve the displayed revisions, then check that the withdrawn-only fact is absent, the independently supported fact is still searchable with its remaining evidence, affected profile fields reflect the live records and evidence lookup has no matches.

Use the disposable PostgreSQL integration gate to check the write and replay boundary. Exercise an intervening edit or additional matching record before approval, a changed or cross-scope review token, retained-history removal and trimming, unaffected workspace and user scopes, a repeated exact approval and rejection of a later attempt to attach the same ID. Check lexical and semantic visibility independently. A synthetic embedding test verifies vector lifecycle and scope without measuring external provider quality.

## Audit conformance

The [offline audit tests](../tests/withdrawal-audit-verifier.test.mjs) check the 32 MiB input limit for the withdrawal verifier and bundle creation. They pad a valid event array with trailing spaces and use multibyte scope identifiers. At exactly 32 MiB, both commands must produce the same output as for the compact array. One more space must cause each command to exit 1 with empty standard output and its fixed error message. This check covers the event file supplied to both commands. The resulting bundle is small.

The 1C gate includes [audit conformance](../tests/integration/audit-conformance.mjs) on a disposable PostgreSQL 16 database. The fixture uses the compiled standalone service and public TypeScript SDK. Build the workspace and set the local Docker socket before running the focused check.

```sh
node --test --test-name-pattern 'audit conformance' tests/integration/service.test.mjs
```

- Send the same lexical query and caller-supplied request ID concurrently for three scopes across two users and two workspaces, plus an auditor in the withdrawal subject’s scope. Check the two original records in each scope and match the exact returned revision order, principal, workspace and user to each receipt by server request ID.
- Request events 1 and 2 concurrently for the withdrawal subject, another user in the same workspace and the same user in another workspace. Compare each auditor’s response with its own PostgreSQL capture. After shutdown, verify each export against its own checkpoint and reject both other checkpoints with only the fixed verification error. All three checkpoints use the same signing key.
- Submit a reviewed withdrawal concurrently and compare the two receipts and the single ledger event. Verify that recall drops the withdrawn-only fact and retains the independently supported fact.
- Repeat the concurrent searches with the same caller ID after withdrawal. Only the surviving record’s new revision should match in the affected scope. Compare it with a direct read and check that only independent evidence remains. Both other scopes must still return their original revisions. Require eight distinct server IDs across both rounds, all different from the caller’s ID. Both auditor requests must receive a correlated `403 forbidden`. Verify exactly six successful search receipts and check that the first three, including their timestamps, remain unchanged.
- Run the [genesis capture queries](operations.md#verify-a-withdrawal-against-an-independently-held-checkpoint) and the [bounded capture query](operations.md#continue-from-a-trusted-checkpoint) in the fixture’s PostgreSQL container. Compare the full ledger and the continuation after sequence 2 with the independently captured events and checkpoint. Reusing the start under another user or workspace must return `start_mismatch` and produce only the observation file.
- Start the bounded capture at sequence 0 with a 64-zero hash and verify all four events in order and the checkpoint at 4. In the same scope, try sequence 2 with the hash from 4, a sequence beyond the head, and a nonzero genesis hash. Each attempt must produce only `observation.json` with `start_mismatch`, the attempted sequence, the unchanged head and hash, and a null pending count.
- Repeat the continuation with a one-event limit. Sign and verify the withdrawal at 3 before resuming from that checkpoint to verify the creation at 4. Each supplied batch has zero pending events in the offline verifier. The observed database head is 4, so one event remains after the first batch. A final capture from 4 must report `unchanged` with zero pending and produce only the observation file.
- After catch-up and shutdown, verify the SDK receipt and host-computed approval digest against the archived signed range after 2 through 3. Confirm sequence 3 and the authenticated principal. The same receipt must fail with only the fixed verification error when the next range starts after 3.
- Retrieve all four events with the scoped auditor and compare them with the database capture. Verify the same HTTP export offline against two signed checkpoints. At sequence 2 the verifier must report two pending events and reject the withdrawal receipt with only the fixed error. At sequence 4 it must report zero pending events and confirm the receipt at sequence 3 with the authenticated principal.
- Remove event 2 from the withdrawal subject’s disposable ledger. Requesting events 1 through 4 must return a request-correlated `404 not_found` without partial data. Event 1 and events 3 through 4 must remain available as separate ranges. Both control scopes must still return their original first two events. After shutdown, verify that the signed checkpoint at 4 accepts the original HTTP export and rejects the incomplete database capture.
- Extend the other user’s ledger from 2 to 1,002 events with SDK creates. Requesting the 1,001 events after sequence 1 must return only a correlated `400 validation_error`. Requesting the 1,000 events after sequence 2 must match the independent PostgreSQL capture in numeric order. After shutdown, create and verify a bundle from the HTTP response against signed checkpoints at 2 and 1,002. Check the scope, both boundary hashes and gap-free coverage of all 1,000 events.
- Run the consumer walkthrough and match the exact ordered returned revision IDs and principal to the stored receipt by request ID. Compare the application's model input with its separate invocation record and confirm erased content is unavailable.
- Edit the other search result and read its predecessor at the receipt timestamp. The fixture shortens that snapshot’s one-day deadline in disposable PostgreSQL. Check that the historical read returns `404 not_found` both after expiry and after the admin prunes the snapshot. The replacement remains readable and the original ordered receipt stays unchanged.
- Capture and sign the sequence boundaries independently of the HTTP export. Verify the exact scoped range offline after removing the disposable service and database. Reject wrong-role, wrong-user and wrong-workspace requests, modified data, missing events and a mismatched signing key.
- Compare the entire version 1 bundle with the canonical JSON built from the independent PostgreSQL capture, including the final newline. Require exactly events 3 and 4, the scoped sequence and time ranges, and the coverage summary. The verifier must return only that metadata as compact JSON followed by one line feed (LF), without the events or any extra fields.
- For the export after sequence 2 through 4, flip one bit in the starting checkpoint’s signature, then repeat with only the ending signature changed. Keep both original public keys. In each case, bundle creation and verification must exit 1 with empty standard output and only the fixed error on standard error.
- In the [recall fault fixture](../tests/integration/audit-recall-faults.mjs), block one user’s receipt commit. Repeat the query with the same credential for a second user with no memories. Verify that the second search returns an empty result and commits its own empty revision list while the first session still waits in `COMMIT` and the first client has no headers. Terminate the waiting PostgreSQL session and verify a correlated 503 with no receipt for that request. The second user’s receipt must remain unchanged.
- Drop the next successful response at a loopback HTTP relay and compare the durable receipt with the ordered upstream revisions. Kill the fixture's PostgreSQL process and verify search fails closed during the outage. Recover PostgreSQL and restart the service, then verify both committed receipts survive.
- Pause the retry in `COMMIT` and use the SDK to edit one matching record with its current revision. Check before and after the edit that the same session is waiting, the client has no response headers and no new receipt is visible. Release the lock and verify the response and receipt both list the two revisions selected before the edit, in order. A fresh search must return the replacement revision in the same position and create a distinct receipt without changing the earlier ones.
- Kill the standalone service with `SIGKILL` while PostgreSQL waits in the next receipt’s `COMMIT`. Confirm that the connection closes before the client receives headers and that no new receipt is visible until the lock is released. In this controlled case PostgreSQL completes the commit after the service dies. Verify the new receipt’s scope, principal, timestamp and ordered revisions, then restart the service and repeat the search. Require a separate receipt with a fresh request ID and all earlier receipts unchanged. A disconnect alone does not establish whether a commit succeeded.
- Restart with [two overlapping read credentials](operations.md#rotate-bearers-with-a-credential-file) for one named principal. Read the same revision with both, then pause a lexical search with the original credential in `COMMIT`. Retire that credential and wait for the service to confirm the reload. A new search with the retired credential must receive a correlated `401 unauthenticated` while the first request still has no headers and the receipts remain unchanged. Release the lock and repeat the search with the replacement. Both successful searches must have separate receipts for the same principal, scope and ordered revisions. The denied request must have none.

The separate [lexical receipt fixture](../tests/integration/lexical-recall-receipts.mjs) ranks 101 matches by distinct term frequencies. At the maximum limit of 100, the HTTP response and stored receipt must list the same 100 revisions in the expected order, ending with an edited revision and excluding the lowest-ranked match. A limit of 101 must return a correlated `400 validation_error` without creating a receipt or changing the previous one.

The PostgreSQL suite also covers receipt persistence failures, expired history, and withdrawal rollback and replay. These fixtures cover LucidLLM Memory behavior through HTTP v1. A cross-vendor suite requires a shared contract and a participating second implementation.

## Root commands and CI

| Command | Coverage |
| --- | --- |
| `npm test` | Workspace, contract, SDK and BFF checks with TypeScript line and branch coverage |
| `npm run check:contracts` | Check public reference drift after the build |
| `npm run build:examples` | Build public-entry integration examples |
| `npm run build:demo` | Build the dashboard and host with local workspace packages |
| `npm run test:demo` | Run demo host and frontend focused suites |
| `npm run test:demo:db` | Run the Phase 1A live HTTP, PostgreSQL, migration and startup checks |
| `npm run test:demo:ui` | Exercise the browser journey against a locally launched isolated stack |

Use separate CI jobs for Node and Python unit checks, packaged-artifact smoke tests, PostgreSQL integration and the browser journey. Install the workspace lockfile once per Node job and use the documented Python environment for pytest. Install npm artifacts and the wheel into clean consumer environments. Validate exports and execute one operation through the installed package. Keep CI workflows independent from live deployment and publishing.

## Release acceptance record

Record the commit, toolchain versions, lockfile state, suite commands and outcomes, and package artifact checksums where available. Include one sanitized record ID showing TypeScript write and Python read in the same fixture scope, with the inverse direction checked separately. Record successful isolation, explicit migration, restart persistence and end-to-end dashboard verification. Capture any missing test, failing test, environment dependency or unsupported scenario and state how it affects approval. Keep the evidence alongside release notes or the development handoff. Use the earlier documented synthetic example in recordings and captures.

## Optional semantic service verification

The [synthetic semantic fixture](../tests/fixtures/retrieval/semantic-v1.json) gives the loopback provider known vectors. The native PostgreSQL gate compares a lexical miss and a similarity hit, checks rank and scope filters, guards races with edits and deletes, verifies a model-generation change and tests visible provider failures. The installed SDK gate repeats the operation through Node, sync Python and async Python and executes the documented Node example. The fixture measures service behavior. A separate local smoke test with Ollama 0.40.21 and the 384-dimensional all-minilm:22m model returned the expected top result through the Node example and both Python clients. Use a representative corpus to evaluate ranking with the weights selected for a deployment.
