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

Node reports line and branch coverage for emitted JavaScript from runnable TypeScript workspace sources. Type-only declarations, the test harness, scripts and third-party packages are outside that inventory. The emitted JavaScript is the coverage target for TypeScript and TSX modules. Duplicate Vite production bundles in `web-dist/` and their JavaScript browser bootstraps are outside the Node coverage inventory. Their actual runtime paths are exercised by the Chromium acceptance suite. V8 counts executed top-level ranges as branches even when a module has no conditional logic. Python reports covered and total executable lines and branches for `lucidnodes_memory`. Python tests, build tools and third-party modules are excluded. The standalone Python CLI is outside SDK coverage and runs against the live service from a clean wheel installation. `0/0` branches means there are no branch points.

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
