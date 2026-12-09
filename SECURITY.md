# Security policy

The latest stable release, [LucidLLM Memory 1.1.1](https://github.com/LucidLLM/memory/releases/tag/v1.1.1), supports the [verified self-hosted profile](docs/commercial-readiness.md#supported-operator-profile). Use the affected commit and package version when reporting an issue. The project has yet to publish a branch maintenance policy or response times.

## Report privately

Email [security@lucidllm.dev](mailto:security@lucidllm.dev) to report a suspected vulnerability privately. If the public repository offers GitHub private vulnerability reporting, you can also use that form. Keep report details out of public issues and ordinary support messages. [GitHub private reporting instructions](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately)

In the private report, include the affected package or service, version or commit, deployment profile, impact and the smallest synthetic example that demonstrates the behavior. Remove credentials, database URLs, authorization headers, cookies, customer data, and raw memory payloads from any attachments. Use only systems you are authorized to test.

Maintainers should acknowledge private reports, identify the affected versions, and coordinate a correction and disclosure. Operators retain responsibility for ingress, access controls, credential rotation and backups. See [security design](docs/security.md) and [self-host operations](docs/operations.md).
