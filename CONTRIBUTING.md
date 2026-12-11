# Contributing to LucidLLM Memory

For ordinary support, email [support@lucidllm.dev](mailto:support@lucidllm.dev). Report suspected vulnerabilities through the [private security channel](SECURITY.md).

Start with the [install and build steps](docs/development.md#install-and-build) on Linux with Node.js 24, Python 3.12 and uv. From the repository root, run the locked quality gate to check the tools, workspace, tests and guides.

~~~sh
bash scripts/autodev-verify quality
~~~

Use the [self-hosted walkthrough](docs/getting-started.md) for the service and installed SDKs on disposable PostgreSQL 16. Use the [development guide](docs/development.md) when preparing a change.

## Before changing anything

- Read the relevant design, contract and testing documents and inspect the current workspace. Preserve existing edits and local configuration. Use the repository as the complete source of implementation guidance.
- Choose the requested change or the next incomplete gate. Identify the affected public behavior, package boundary and verification steps. Document decisions affecting the contract, persistence behavior, stack or release scope in the owning guide.
- Use synthetic memory data, disposable test databases and explicit local setup. Keep secrets, customer data, provider credentials, real logs and backups outside the checkout. Follow [security reporting](SECURITY.md) for suspected vulnerabilities.
- Keep documentation useful to a new contributor. Record setup, commands, phase status, ownership, assumptions, pending decisions and verified behavior in the appropriate existing file.

## Change expectations

| Area | Contribution expectation |
| --- | --- |
| API | Validate direct HTTP input, update the authoritative source and generated references, and cover the same wire behavior in TypeScript and Python |
| SDK | Preserve inert imports, explicit lifecycles and safe retries, and exercise releases through public package imports |
| Database | Test new and existing schema states on PostgreSQL 16, verify workspace and user isolation, and document the explicit migration and recovery path |
| Demo and examples | Use the public SDK, keep application policy in the sample host, and demonstrate success, blank state and safe failure with synthetic data |
| Dependencies | Explain the reason and effect, update locks and notice inventory, and verify the affected runtime and artifact boundaries |
| Third-party material | Record its upstream source, version and license. Preserve its attribution and applicable [notices](notices/THIRD_PARTY_NOTICES.md) in affected distributions |
| Docs | Keep navigation paths and command working directories accurate and report lifecycle and release status accurately |

Keep scope focused. Favor the existing helpers and typed boundaries when they preserve behavior. Add targeted regression coverage for changes that could otherwise regress. When adding shell instructions, test them from a clean checkout after the relevant code exists. Keep generated files aligned with their generator inputs.

## Report an ordinary issue

Use the project's issue tracker when available or a contact shared by a maintainer. Include the exact commit or package version, runtime and deployment type, commands, expected and observed behavior, and a small synthetic example. For service failures, include the health and readiness status and a request ID when available. Share only redacted diagnostics. Use the [private reporting instructions](SECURITY.md) for security issues.

## Review and handoff

Summarize the problem, the behavior change and the relevant implementation gate. Include the exact commands run, relevant environment and results, any reproducible failures and any required verification still pending. Call out changes to API, data migration, recovery, dependency resolution, browser compatibility, release contents or documentation. For UI changes, include synthetic screenshots or a browser check when appropriate.

Review the diff for unrelated changes, private data, unintentional lockfile edits and broken links. Use the scoped test matrix in [development](docs/development.md). For a release candidate, use the [release rehearsal handoff](docs/releasing.md#release-rehearsal-handoff) to share the exact source, package and restore evidence with a second contributor.
