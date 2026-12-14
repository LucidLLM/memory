# Limits and troubleshooting

The release was verified on the [private self-hosted profile](commercial-readiness.md#supported-operator-profile). The [testing guide](testing.md) describes the verification procedures.

## First release boundaries

- Explicit text writes bring the caller's selected facts. Model extraction and graph projection remain future work.
- Keyword search uses exact lexical matches. Optional semantic search requires a loopback embedding provider and explicit per-revision indexing. Its exact ranking handles up to 256 eligible records after filters. See [the API](api.md#optional-semantic-search) for limits and error handling.
- The default service uses one bootstrap workspace credential. Direct standalone Linux installs can [overlap and rotate file-configured credentials](operations.md#rotate-bearers-with-a-credential-file) with [read, write, admin or subject-bound auditor access](api.md#credential-roles) in the configured workspace. The trusted caller and the application session enforce end-user authorization. SSO remains a future capability.
- Deletion removes active Memory content. Operational data retention includes transaction logs, backup copies and identifier-bearing receipts or tombstones.
- A rollback from a pre-upgrade backup recovers data through that backup timestamp. Reconcile later writes and deletions before serving from the restored database. The measurements describe a local synthetic fixture run.
- Updates without a revision precondition use last committed write wins. For guarded edits, pass the revision from the current scoped read and resolve a conflict before trying to write again. Preserve the original key and request when replaying an uncertain create.
- Existing integrations that use another service's API need a compatibility or migration adapter. Use the [HTTP v1 contract](api.md) to plan the mapping.

The default revision history requires explicit retention on guarded edits, stores up to five prior versions and clears extended history on standard edits. An optional [history window](operations.md#configure-a-history-read-window) retains more versions and applies read deadlines. Expired snapshots still occupy storage. The history endpoint covers one live record. Deletion clears its history when the scope is unheld. An active [history hold](operations.md#set-or-release-a-scoped-history-hold) can preserve more predecessors in storage while the read limit and original deadlines still apply. See the [history contract](api.md#bounded-revision-history).

Derived profiles use up to 16 explicit attribute keys from live `metadata.profile` objects. The latest supported value wins and a deleted winner can reveal an earlier live value. Each refresh reads the scope on demand. Model-based inference and persisted profile caches remain future work. [Profile contract](api.md#refresh-a-derived-profile).

## Diagnose failures

| Observation | Check |
| --- | --- |
| Connection refused on the service endpoint | Confirm process, port and bind. Use the service logs and the loopback default documented in [getting started](getting-started.md). |
| Liveness passes and readiness fails | Verify database network and role, migration state and compatible schema. See [operations](operations.md). |
| Browser reports session failure | Check host session cookies, frontend origin and proxy route. Keep the Memory bearer on the backend. |
| SDK reports `401` | Verify key selection and server configuration privately. Capture the request ID for log correlation. |
| Scoped record returns `404` | Verify the user's scope, identifier and deletion state from authorized context. |
| Search returns an empty list | Verify the user, query tokens, existing record and text. Empty results are a valid successful response. |
| Create retry reports key conflict | Reconcile against the original request and exact user scope. Use the same key and payload for a replay. |
| Python and TypeScript results disagree | Reproduce with the matching public SDK and [parity fixtures](../tests/fixtures/contracts/README.md), then check the service response version. |

Record the exact configuration class, package version, revision and bounded error code in acceptance reports. Treat a passing fixture run, database-backed check, live browser run and provider-backed acceptance as distinct evidence.
