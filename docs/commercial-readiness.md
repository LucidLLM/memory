# Commercial readiness

The stable v1.1.1 release supports a self-hosted HTTP v1 service on a private network, using PostgreSQL 16, explicit schema migrations and separate migration and runtime identities. The tested tools and package boundaries are in [development](development.md) and [release and distribution](releasing.md). A readiness result applies to the exact source and environment that produced it.

## Supported operator profile

| Area | Verified profile |
| --- | --- |
| Service runtime | Node.js 24.24.0 is the verified security baseline. Source builds use npm and the checked-in workspace lockfile. |
| TypeScript SDK | Node.js 24 for verified server-side consumers. |
| Python SDK | Python 3.12. Install the wheel or source distribution in a separate environment. |
| Database | PostgreSQL 16 with UTF-8 and writable runtime sessions. Use a dedicated database and separate migration and runtime roles. |
| HTTP and schema | HTTP v1 and PostgreSQL schema revision 11. The explicit migration accepts intact schema 1 through 10 ledgers. See [upgrade and rollback](operations.md#upgrade-and-rollback) and the [isolated recovery tests](testing.md#compose-and-release-checks). |
| Local installation | Linux source build and Linux amd64 service and PostgreSQL images in the [Compose install](operations.md#local-compose-install). The independent local walkthrough used Docker Engine 29.10.1 and Compose v5.8.1. |
| Network | Standalone HTTP on loopback or a private application network, with PostgreSQL private. The shipped Compose file publishes only the service on loopback. |
| Caller identity | The standalone service maps one startup bearer to one workspace. The trusted host authenticates end users and selects each authorized `user_id`. |

The [operator guide](operations.md#network-and-observability) assigns HTTPS termination, access, size and rate controls to the operator's ingress. Both SDKs require HTTPS for endpoints beyond loopback, including private DNS names. Validate any externally reachable ingress or high-availability setup in its own deployment. See [first release boundaries](limitations.md#first-release-boundaries) for other product limits.

Use the [testing guide](testing.md) to verify the current build. Follow [getting started](getting-started.md) to check both installed SDKs.

The current source candidate still uses HTTP v1 and PostgreSQL 16. Its readiness check requires schema revision 26. Use the [release rehearsal](releasing.md#release-rehearsal-handoff) for candidate evidence and the [upgrade procedure](operations.md#upgrade-and-rollback) for migration and recovery.

PostgreSQL 16 is the supported major. To add another major, run the candidate's disposable PostgreSQL integration suite, fresh migration and upgrade from a supported populated schema, and backup and restore drill on that major. Record the exact service commit, PostgreSQL version, fixture starting schema and results before updating the support profile.

## Recovery and workload

The recovery rehearsal used a checksummed pre-upgrade backup and the verified earlier service image. The earlier service rejected the upgraded schema and served the separately restored compatible database. Scoped retrieval and receipt replay recovered from the backup. A post-backup record remained only in the upgraded database.

Follow the [backup and restore procedure](operations.md#backups-restores-and-retention), verify the restored ledger, and reconcile activity after the backup before returning traffic. Use a workload on the intended deployment to assess capacity and latency. The supported profile and documented limits are described in [troubleshooting](limitations.md).

## Release evidence

Installation, license and notice contents, and artifact provenance need verification for each proposed distribution. [Release and distribution](releasing.md) lists the release checks and their approval boundaries.
