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

Node reports line and branch coverage for emitted JavaScript from runnable TypeScript workspace sources. Type-only declarations, the test harness, scripts and third-party packages are outside that inventory. The emitted JavaScript is the coverage target for TypeScript and TSX modules. Duplicate Vite production bundles in `web-dist/` and their JavaScript browser bootstraps are outside the Node coverage inventory. Their actual runtime paths are exercised by the Chromium acceptance suite. V8 counts executed top-level ranges as branches even when a module has no conditional logic. Python reports covered and total executable lines and branches for `lucidnodes_memory` and reports a separate total for the standalone example. Python tests, build tools and third-party modules are excluded. The CLI coverage comes from focused tests of export and offline verification behavior. The live CLI subprocess runs against the service from a clean wheel installation outside those coverage totals. `0/0` branches means there are no branch points.

The live PostgreSQL suite runs from Phase 1A. Phase 1B adds installed SDK and browser bundle checks. Phase 1C runs the browser journey through the real application host and service. Phase 1D adds the clean Compose and operational release gate. Requests for a later phase fail until its required suite is available.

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

## Service and PostgreSQL tests

Run `bash scripts/autodev-verify 1A` from the repository root to run the workspace checks, independently validate generated contracts and exercise the compiled HTTP service through a real PostgreSQL 16 instance. Use a local Docker daemon. The verifier selects the user's rootless socket or the system socket and the harness owns the disposable database, generated credentials and loopback port. It does not use environment database URLs.

For a focused run after building, set `LUCID_TEST_DOCKER_SOCKET` to the local Unix socket path and run `npm run test:demo:db`. The startup, migration, restart and outage scenarios are in the same live suite. Node reports line and branch coverage for the compiled workspace, and reports the live suite's exercised code and acceptance groups separately.

Use an isolated PostgreSQL 16 database for tests that create, migrate or remove data. The harness must reject database destinations that fail its explicit disposable-database checks and keep fixture identities unique. Use a fresh test database or schema for each parallel suite when the safety and isolation rules allow it. Retain only synthetic values in CI snapshots and logs.

1. Check startup and readiness against a fresh database before migrations. Apply explicit migrations using the documented migration flow. Confirm the migration manifest and status, then verify liveness and readiness without a browser.
2. Exercise each documented route with an authorized key and required user scope. Add a malformed input, missing scope, absent key and invalid key. Verify no invalid request writes data.
3. Create **workspace A, user A** and **workspace A, user B**, plus **workspace B, user A** with the same user ID string. Ensure every data operation respects the complete workspace and user boundary. Try a known record ID and cursor in another scope. Search for tokens deliberately reused across scopes.
4. Create records with distinct fixture terms. Search after commit, update one record, then search for the prior and replacement terms. Delete it and verify it disappears. Exercise empty, Unicode and punctuation cases and deterministic tie ordering per contract.
5. Repeat create with the same idempotency key after simulating a lost response. Test concurrent writes, the documented conflict for mismatched input and transaction rollback. Confirm no orphaned state survives a failed write.
6. Restart the service against the same database. Confirm a fresh authorized client sees the original record ID and neighbors in the proper scope. Separately test startup behavior with an unavailable or incompatible database.
7. Force a controlled temporary unavailability and verify readiness, bounded connection behavior and operator-safe diagnostics. Check for redaction of bearer credentials, DSNs and memory text in logs and normalized errors.

Use simple fixture terms and a documented text-search configuration so tests do not depend on stemming, locale or a changing provider. Record search query plan and timing only alongside corpus size, configuration and hardware when collecting local benchmark evidence.

## Installed SDK acceptance

Run `bash scripts/autodev-verify 1B` from the repository root. It preserves the workspace and PostgreSQL gates. TypeScript and Python public methods consume the same [wire fixtures](../tests/fixtures/contracts/sdk-http.json). Local HTTP receivers test redirect containment and deadlines with slow response bodies. React tests exercise query and session changes and ignored cancellation without a browser.

The gate installs the client and contracts tarballs without React or PostgreSQL packages, builds a browser bundle from separately installed browser and React exports, and installs the wheel and source distribution into separate Python environments with runtime dependencies from the lockfile. Installed Node and Python processes share the same live service and verify matching record IDs in both directions, scoped denial, pagination, replay and deletion. Unit coverage includes the SDK code. Live workspace coverage excludes the separately installed artifact paths.

## Demo and browser checks

Run `bash scripts/autodev-verify 1C` from the repository root. It builds the Vite assets, verifies the BFF ingress and session policy, and runs the production dashboard and independent React example in Chrome or Chromium. The browser uses the exact Vite origin and reaches the actual Express BFF, Memory process and disposable PostgreSQL database. The gate runs the shipped Node and Python examples in clean SDK installs.

For a focused browser run after building both applications, set `CHROME_BIN` to an absolute Chrome or Chromium binary path and run `npm run test:demo:ui`. With no override, install the locked browser with `node node_modules/playwright-core/cli.js install chromium --only-shell` when running this focused command. The cumulative verifier can install that browser itself. The test uses disposable browser profiles and separate contexts. See the [walkthrough](demo.md#walkthrough) for a manual check.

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

Run `bash scripts/autodev-verify 1D` to retain all prior suites and run the [Compose install and recovery procedure](operations.md#local-compose-install) against two isolated projects. The operational check builds the pinned image without a build cache, verifies loopback exposure and migration readiness, and stops and recreates the service and database on the retained volume. It restores a checksummed PostgreSQL dump into an independent fresh project. The live checks compare scoped reads, search and original replay receipts. Database assertions confirm schema compatibility and content-free tombstones. The script reports observations and checksums from synthetic fixtures. JavaScript harness code, image layers and PostgreSQL SQL are outside the TypeScript and Python coverage counts. The same compiled service and SDK paths already report coverage in the earlier gates.

The gate stages the seven archives exercised by the clean consumers after all checks finish. See [release and distribution](releasing.md#prerelease-verification).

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
