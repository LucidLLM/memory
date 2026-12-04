# Security policy

Lucid Nodes Memory currently ships as planning documentation. Supported versions, response expectations and the private reporting channel should be published with the first supported implementation release.

## Report privately

On the code repository, use **Security → Report a vulnerability** when private vulnerability reporting is enabled. If the repository publishes a different private contact in release metadata, use that channel. If neither is available, ask a maintainer for a private channel and share only a brief summary until it is available.

Include the affected package or service, version or commit, deployment context, observed behavior, impact and the smallest useful evidence using synthetic data. Include logs after removing API keys, database URLs, cookies, authorization headers and personal or customer data. Keep sensitive details and reproduction material in the private channel. Use only systems you are authorized to test.

Maintainers should confirm receipt, identify which versions are affected, coordinate a correction and disclose scope and mitigation through the advisory process. Confirm response targets and supported branches in published release metadata before making commitments to reporters.

See [security design](docs/security.md) and [self-host operations](docs/operations.md) for intended boundaries, secret handling and recovery.
