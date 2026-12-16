# Development and verification

Use this guide to build the workspace from locked dependencies and run its verification gates.

## Working agreement

Begin with [Contributing](../CONTRIBUTING.md) and the [documentation index](README.md). Check `git status --short` in an initialized checkout before working. Preserve existing edits, private environment files and untracked work. Select the first incomplete gate or the requested change and record the acceptance checks you intend to run. Use the repository files as the shared project record so a new contributor can continue from a standalone checkout.

Keep product behavior, architecture, public contract, implementation progress and release changes in their own documents. Update the relevant rules and user-facing instructions with code changes. Record decisions that change release scope, runtime versions, package boundaries, wire compatibility or data behavior. A different upstream stack or utility needs a specific compatibility or maintenance reason and verification on the supported target.

## Toolchain and workspace

| Area | Development baseline | Source of truth after implementation |
| --- | --- | --- |
| JavaScript and TypeScript | Node.js 24, ESM and TypeScript 5.9.3 | Root manifest, checked-in npm lockfile, supported CI runtime |
| Server and demo BFF | Express 4.22.3 for the reference baseline, `pg` 8.20.0 in the authoritative server | Workspace manifests and lockfile |
| Database | PostgreSQL 16 | Compose definition, checked-in migrations, clean-database CI |
| Browser demo | React 18.3.1 and Vite 6.4.4 at reference baseline | Demo workspace manifests and lockfile |
| Python SDK | Python 3.12 release target and a locked development environment | `packages/python/pyproject.toml`, `packages/python/uv.lock` and CI |
| Test harness | Node native test runner, pytest for Python, Chrome for browser acceptance | Workspace and Python test commands |

Use a workspace layout with root `packages/*`, `examples/*`, `demo/frontend` and `demo/server` for npm packages, adding `services/memory` as a private npm workspace for the authoritative executable. Python-only folders within matching globs carry no `package.json`. Root scripts coordinate builds and checks. The SDK dependency direction is contracts, core, and then the server and HTTP client branches. React builds after the client. Examples use public entries. The demo backend uses the public HTTP client and the demo frontend uses the public browser-safe surfaces with its own same-origin routes.

Treat the exact reference dependency versions as baselines. Lock the selected, reviewed versions during implementation. Record any change that affects the reference stack, build, runtime behavior or public API. Run clean installs and both browser and Node checks after changing bundler or module resolution dependencies.

## Install and build

From the repository root, run the fast quality gate on Linux with Node.js 24, npm, Python 3.12 and uv. The CI job pins uv 0.13.10.

```sh
bash scripts/autodev-verify quality
```

The gate copies tracked and unignored source files into a temporary directory and works there. It checks the source inventory first and rejects symlinks, private configuration paths and tracked generated output. It installs from the checked-in lockfiles using the public npm and PyPI registries and isolated package-manager configuration. It runs the native unit suites, strict Gherkin controls, contract and notice checks, and comparable package coverage before exiting. It removes its temporary directory on exit. Use phase `0` for the workspace and installed archive checks. Keep unknown local changes out of a checkpoint by reviewing Git status before running the gate. See the [testing guide](testing.md#software-quality-checks) for coverage details.

Run the [changed-source coverage check](testing.md#changed-source-coverage) against the comparison commit before accepting a behavior change. The browser verification workflow enforces the source thresholds against GitHub's tested pull request merge result. It runs the 1C gate for pull requests and for pushes to `main`, `automation/lucid-memory-subscription` or `roadmap/auditable-memory`. For changes to guarded service writes or SDK response handling, run the [bounded mutation gate](testing.md#bounded-mutation-checks) with the appropriate scope.

On the same events, the separate `assistant` job tests the [default MCP installation](../examples/mcp/README.md#check-the-installation) and the [optional LangGraph example](../examples/mcp/README.md#run-the-langgraph-example) in separate Python 3.12 environments. The default check fails if LangGraph is importable. Both suites use a synthetic loopback HTTP server and need no Memory credentials or database.

Individual commands for development in the working tree are:

```sh
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm run build
npm test
npm run check:docs
npm run check:distribution
uv sync --project packages/python --python 3.12 --locked
uv run --project packages/python --locked pytest packages/python/tests
```

The npm build follows the package dependency graph, then compiles the private app and example scaffolds. Explicit export maps point to generated ESM and declarations in each public package’s `dist` directory. The [release guide](releasing.md) records the tested package, wire and schema versions. Only the React integration has a React peer dependency. The Python package uses a `src/` layout and includes `py.typed`. The gate builds the Python source distribution and its wheel with the build backend installed from `uv.lock`.

The service and migration commands are explicit entry points after a build. The dashboard and React example build production assets in their ignored `web-dist/` directories. See the [demo setup](demo.md). Use `bash scripts/autodev-verify 1C` for cumulative workspace, generated-contract, live PostgreSQL, installed SDK, standalone example and browser acceptance. Use a local Docker Unix socket and Chrome or Chromium. The verifier can install the locked Playwright Chromium in scratch. Run `bash scripts/autodev-verify 1D` to add the clean Compose installation, retained-volume restart, isolated backup and restore and release staging. The Compose fixtures contain synthetic data. Their temporary containers, images, volumes and credentials are restricted to uniquely named projects.

## Generated reference and fixture checks

```sh
npm run generate:contracts
npm run check:contracts
npm run generate:notices
npm run check:notices
```

The contract commands are available after `npm run build`. The notices commands generate and check the release dependency inventory. The contract check generates in memory, exits nonzero on drift and leaves the working tree untouched. Use one authoritative contract source according to [the API contract](contracts.md), and document generation direction and how to reproduce it. Preserve stable names and typed examples when updating the wire contract. Strict runtime validation remains in effect for hand-written HTTP requests and malformed upstream responses. Keep both SDKs on the same versioned fixtures for canonical fields, scope, pagination, request identifiers, errors and retry outcomes.

The notices generator inventories exact locked dependencies and uses verified artifacts. The offline check checks lock-to-inventory and tracked notice drift. See [third-party notices](../THIRD_PARTY_NOTICES.md). The distribution check detects files escaping a standalone checkout through symlinks or path imports, private paths in the distributable set, and source snapshot drift where an owned manifest is used. Maintain a separate artifact-content check for published archives.

## Check matrix

| Change | Required verification at the applicable gate |
| --- | --- |
| Runtime schema, wire operation, SDK type or error mapping | Build, `npm test`, `npm run check:contracts`, shared fixtures and pytest |
| Authentication, SQL predicates or durable mutation receipts | Build, credential-free tests, real PostgreSQL happy path, concurrent scope and retry checks in a disposable database |
| Readiness, migrations, transaction shutdown or configuration | Dedicated startup and PostgreSQL jobs with clean, current, incompatible and unavailable database cases |
| Plain browser or React integration | Build and typecheck public SDK usage, then run the example against a local service when its user flow changes |
| Full demo BFF or browser UX | `npm run test:demo`, `npm run build:demo`, and `npm run test:demo:ui` for browser or routing changes |
| Packaging, dependency or toolchain change | Locked installs, clean builds, artifact inventory and isolated consumer installs |
| Documentation | Rendered Markdown, local paths and anchors, shell working directories and instructions checked against supported behavior |

Keep the four verification contexts explicit.

1. **Credential-free SDK tests.** Stub HTTP intentionally. Cover serialized requests, invalid responses, import side effects, connection errors and retries. No inference provider or externally hosted service is needed.
2. **Disposable PostgreSQL and startup tests.** Use a clean PostgreSQL 16 instance with a test-only database target. Apply schema explicitly and test same-ID replay, changed-payload conflict, process interruption and isolation in parallel sessions. Use actual commit and rollback behavior. Never point these checks at a user's database. Clean up only resources created for the check.
3. **Real browser tests.** Start the production demo build, BFF and service on local addresses in a fresh fixture environment. Assert interaction outcomes and absence of service API credentials from browser assets, local storage and browser requests. Cover empty, error and ready states. Basic UI gates should work with default offline retrieval.
4. **Optional integration acceptance.** Run provider or externally hosted acceptance only when that feature and target are explicitly in scope. Document provider and dataset conditions and whether there was network access. Keep raw provider inputs, live tokens and real personal information outside fixtures and outputs.

## Local failure handling

Report the exact command, test layer, relevant runtime version, and outcome. Diagnose intermittent timing or setup failures. Reruns are supporting evidence and should keep the first result visible. Keep benchmark evidence separate from regression tests and report machine, dataset, run count and percentile methodology when making performance claims.

Inspect `git diff --check`, the changed file list and the intended acceptance matrix before handoff. Include any checks that could not run and their missing dependency. Use [operations](operations.md) for database targets, [security](security.md) for trust boundaries and [releasing](releasing.md) for artifact verification.
