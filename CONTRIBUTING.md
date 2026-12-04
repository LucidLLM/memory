# Contributing to Lucid Nodes Memory

Start with the [README](README.md), the [documentation index](docs/README.md) and the [development guide](docs/development.md).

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
| Docs | Keep navigation paths and command working directories accurate and report lifecycle and release status accurately |

Keep scope focused. Favor the existing helpers and typed boundaries when they preserve behavior. Add targeted regression coverage for changes that could otherwise regress. When adding shell instructions, test them from a clean checkout after the relevant code exists. Keep generated files aligned with their generator inputs.

## Review and handoff

Summarize the problem, the behavior change and the relevant implementation gate. Include the exact commands run, relevant environment and results, any reproducible failures and any required verification still pending. Call out changes to API, data migration, recovery, dependency resolution, browser compatibility, release contents or documentation. For UI changes, include synthetic screenshots or a browser check when appropriate.

Review the diff for unrelated changes, private data, unintentional lockfile edits and broken links. Use the scoped test matrix in [development](docs/development.md). [Releasing](docs/releasing.md) covers package assembly, archive verification and publication authorization.
