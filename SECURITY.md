# Security policy

The current implementation is a preview for the [verified private self-hosted profile](docs/commercial-readiness.md#supported-operator-profile). Use the affected commit and package version when reporting an issue. The project has yet to publish a branch maintenance policy or response times.

## Report privately

Use GitHub's **Report a vulnerability** option on the repository's **Security and quality** tab if it is visible. The option depends on the repository's settings. If it is unavailable, ask a maintainer you already know for an approved private channel. If an issue tracker is the only way to reach a maintainer, use it only to request a private contact without sharing report details. [GitHub private reporting instructions](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately)

In the private report, include the affected package or service, version or commit, deployment profile, impact and the smallest synthetic example that demonstrates the behavior. Remove credentials, database URLs, authorization headers, cookies, customer data, and raw memory payloads from any attachments. Use only systems you are authorized to test.

Maintainers should acknowledge private reports, identify the affected versions, and coordinate a correction and disclosure. Operators retain responsibility for ingress, access controls, credential rotation and backups. See [security design](docs/security.md) and [self-host operations](docs/operations.md).
