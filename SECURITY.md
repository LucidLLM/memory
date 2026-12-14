# Security policy

See the [supported self-hosted profile](docs/commercial-readiness.md#supported-operator-profile) and the [published releases](https://github.com/LucidLLM/memory/releases).

## Release maintenance

When 1.2.0 ships, the 1.1.x release line stops receiving fixes. The 1.2.x release line receives security fixes and critical bug fixes until the next stable minor or major release.

## Report privately

Email [security@lucidllm.dev](mailto:security@lucidllm.dev) to report a suspected vulnerability privately. If the public repository offers GitHub private vulnerability reporting, you can also use that form. Keep report details out of public issues and ordinary support messages. [GitHub private reporting instructions](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately)

In the private report, include the affected package or service, version or commit, deployment profile, impact and the smallest synthetic example that demonstrates the behavior. Remove credentials, database URLs, authorization headers, cookies, customer data, and raw memory payloads from any attachments. Use only systems you are authorized to test.

Maintainers should acknowledge private reports, identify the affected versions, and coordinate a correction and disclosure. Operators retain responsibility for ingress, access controls, credential rotation and backups. See [security design](docs/security.md) and [self-host operations](docs/operations.md).
