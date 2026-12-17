# Self-host operations

Phase 1 targets a developer-operated LucidLLM Memory service on a private machine or network, backed by PostgreSQL 16 and configured explicitly by its operator. The Phase 1D source and Compose installs use explicit schema migration, a separate runtime database role and private local HTTP operation. Check the [supported operator profile](commercial-readiness.md#supported-operator-profile) before choosing the runtime, database or network.

## Services and ownership

| Component | Responsibility | Default exposure |
| --- | --- | --- |
| `services/memory` | Express process composition, configuration, startup and shutdown | Loopback for local host access, private service network for containers |
| `packages/server` | Validated HTTP routes, authentication, database adapter, migrations, scoped transactions and recovery semantics | Server process only |
| PostgreSQL 16 | Durable records, lexical retrieval index, migration ledger and mutation receipts | Private network or local host only |
| `demo/server` | Optional backend for the demo, handles demo identity and calls the Memory API | Private upstream, same-origin browser routes through demo frontend |
| `demo/frontend` | Optional operational walkthrough using synthetic memory data | Loopback for development |

Use an operator-selected dedicated PostgreSQL database. The database must use UTF-8 encoding. The service owns the `lucid_memory` schema in that database. Keep the schema lifecycle independent from any existing application user table and data migrations. Provision separate database identities for schema changes and the runtime where practical, grant the runtime access only to Memory's tables and required operations, and keep credential and backup access under operator control. Application workspace IDs live in Memory's own records and authorization model.

## Configuration and startup

1. Use the [service environment settings](../services/memory/README.md). Give each process its own environment and provide secrets through process or container secret injection. `MEMORY_DATABASE_URL` configures PostgreSQL, `MEMORY_WORKSPACE_ID` and `MEMORY_API_KEY` configure the default workspace and credential, `MEMORY_CURSOR_SECRET` protects cursors, and `MEMORY_PORT` selects the service port. Direct standalone Linux installs can use the [credential file](#rotate-bearers-with-a-credential-file). Use a loopback bind by default and keep database connection details out of browser and public SDK settings.
2. Create or select the intended database and schema. Verify the database identity and privileges before any write. A local Compose configuration should use a named database volume and keep the PostgreSQL port unpublished by default. Use `pg_isready` to confirm database socket readiness and run the Memory migration separately. See [Compose startup order](https://docs.docker.com/compose/how-tos/startup-order/).
3. Run database status, inspect the available migrations, take a backup for an existing database, and apply migrations with the migration identity. Record the source and target schema revisions. Keep startup and package imports free of implicit migrations.
4. Apply runtime grants after migration. Configure workspace API credentials, start the service with the runtime database identity, and check HTTP readiness. The process validates its configuration before serving requests and checks that the database schema is in the supported range. Bind client applications only to an explicitly configured API base URL.
5. Run the synthetic smoke sequence with a disposable workspace and generated key. Verify create, read, search, same-key replay and delete. Restart the service against the same volume. Recheck readiness, stored state and scope isolation. Start the demo independently when desired.

After building from the repository root, use the explicit status, migration and startup commands.

```sh
npm run db:status
npm run db:migrate

# Apply runtime grants and set MEMORY_DATABASE_URL to the runtime role's connection URL.
npm run service:start
```

Migration is an explicit administrative action. The migrator serializes attempts with a PostgreSQL transaction-scoped advisory lock and records the SQL checksum in the same transaction as the schema change. If the ledger is incompatible or permissions are missing, readiness returns 503 and database status exits nonzero. Liveness remains available for diagnosis.

### Local Compose install

Use Docker Engine on Linux amd64 with the Compose plugin, BuildKit, OpenSSL and curl. The build needs access to Debian packages, the Node.js download host and the npm registry. For other platforms, see the [Node.js source installation](getting-started.md#install-and-start-from-source). From the repository root, create a private copy of the [environment template](../.env.compose.example) using `umask 077` and fill the five blank values with separate values from `openssl rand -hex 32`. Save it as `.env.compose`, an ignored path. Set a stable `MEMORY_WORKSPACE_ID` and choose a free loopback port with `MEMORY_PUBLISHED_PORT`. For a disposable trial, set a unique `COMPOSE_PROJECT_NAME` in that file so the setup and teardown address the same dedicated volume. Use a shell without conflicting exported Compose or Memory settings. PostgreSQL URLs are constructed from the hex passwords, which need no percent-encoding. Operators with permission to inspect containers can read their own process settings. Keep the environment file and Docker access restricted.

```sh
docker compose --env-file .env.compose build service db
docker compose --env-file .env.compose up -d --no-build --wait db
docker compose --env-file .env.compose exec -T db psql -X -U postgres -d memory \
  -v ON_ERROR_STOP=1 < ops/postgres/bootstrap.sql
docker compose --env-file .env.compose run --rm --no-deps migrate
docker compose --env-file .env.compose exec -T db psql -X -U postgres -d memory \
  -v ON_ERROR_STOP=1 < ops/postgres/grant-runtime.sql
docker compose --env-file .env.compose up -d --no-build --wait service
memory_address=$(docker compose --env-file .env.compose port service 8787)
export MEMORY_BASE_URL="http://$memory_address"
curl --fail "$MEMORY_BASE_URL/ready"
```

The Linux amd64 build pins the official Node.js 24.24.0 archive and native pnpm 12.28.0 by SHA-256. The build uses a frozen dependency lock derived from the checked-in npm lockfile and assembles the production dependency graph. A separately pinned Debian runtime runs the authenticated Node executable and assembled application as an unprivileged user. The runtime includes the Node license. pnpm runs only during the build. The project builds its database image from the pinned official PostgreSQL 16 base and signed Debian package updates. The database entrypoints initialize the named volume on the private project network and use Debian's `setpriv` to execute PostgreSQL directly as the `postgres` account with its original home and group membership. The derived image carries the [upstream packaging license and authors file](../THIRD_PARTY_NOTICES.md#postgresql-image). The application publishes on `127.0.0.1` only. A service started before migration stays live and returns 503 for readiness. Run the role bootstrap once for a freshly initialized volume. The separate grant command can be repeated after migration. Changing the environment file alone leaves existing PostgreSQL passwords in place. Rotate existing database identities with PostgreSQL administration before recreating clients with the new settings.

Use `MEMORY_BASE_URL` for the [HTTP and SDK walkthrough](getting-started.md#check-the-service-with-http). Compose reports the published loopback address, including the chosen host port. [Compose port reference](https://docs.docker.com/reference/cli/docker/compose/port/) [Compose project names](https://docs.docker.com/compose/how-tos/project-name/)

To stop services and retain the data, run `docker compose --env-file .env.compose stop`. To discard a disposable trial and its data, confirm that the environment file specifies the trial project and run `docker compose --env-file .env.compose down --volumes --remove-orphans`. If you remove the trial images, use the exact `<project>-service:local` and `<project>-db:latest` tags.

The bundled database uses `log_error_verbosity=terse` for PostgreSQL stderr diagnostics. The primary error remains visible, and rejected rows stay out of its detail fields. Operators control logging for external databases, alternate destinations and statement logging. [PostgreSQL logging settings](https://www.postgresql.org/docs/16/runtime-config-logging.html)

### Upgrade and rollback

Confirm the target service supports migration from the current schema. Retain the previous verified image or exact source revision. Stop writes, stop the existing service, and take and verify a checksummed backup before migration.

For an existing Compose project, keep the same project name, environment file and named database volume. Build the new images and start the database. Run schema status with the newly built migrator.

```sh
docker compose --env-file .env.compose build service db
docker compose --env-file .env.compose up -d --no-build --wait db
docker compose --env-file .env.compose run --rm --no-deps migrate status
```

An intact earlier ledger reports `unmigrated` and exits with status 1. A compatible schema 27 ledger reports `ready`. Stop to investigate `incompatible` or `unavailable`. After reviewing the status, apply the migrations, refresh runtime grants, and start the service.

```sh
docker compose --env-file .env.compose run --rm --no-deps migrate
docker compose --env-file .env.compose exec -T db psql -X -U postgres -d memory \
  -v ON_ERROR_STOP=1 < ops/postgres/grant-runtime.sql
docker compose --env-file .env.compose up -d --no-build --wait service
memory_address=$(docker compose --env-file .env.compose port service 8787)
curl --fail "http://$memory_address/ready"
```

Verify an existing scoped read, search and original create receipt replay before reopening traffic. [Docker Compose up documentation](https://docs.docker.com/reference/cli/docker/compose/up/)

The current source requires schema revision 27 for readiness. Checksummed revision 1 through 26 ledgers report `unmigrated` and can move forward through explicit migrations. Revisions 2 through 9 add nullable columns and enforce new-write constraints without scanning existing memory rows. Revision 3 preserves the initial edit token for older live records through their stable IDs. Revision 5 preserves the predecessor on schema-4 records and adds storage for up to four older snapshots. Revision 6 adds the optional reason for the edit that replaced the immediate predecessor. Revision 7 adds evidence reference arrays for the live and immediately preceding revisions. Revision 8 adds optional history lineage and a new table for content-free decision receipts. Revision 9 adds a per-revision semantic projection to the existing table. Existing records started unindexed at revision 9. Revision 10 adds a content-free retention batch table. Revision 11 adds evidence withdrawal markers and receipts. Revision 12 adds nullable principal and actor fields to those receipts. Earlier receipts keep both fields null. Revision 13 creates the withdrawal audit table and scans existing withdrawal receipts once when creating a unique index restricted to linked receipts. Revision 14 extends that table to record creates and preserves the original event hashes and receipt links. Revisions 15 through 19 extend the mutation check to record edits, direct deletes, semantic indexing, consolidation decisions and retention batches. These audit checks apply to new writes without rescanning the ledger. Live data, embeddings and receipts carry forward. Run the runtime grants step after migration to add `SELECT` and `INSERT` on `lucid_memory.consolidation_decisions`, `lucid_memory.retention_batches`, `lucid_memory.evidence_withdrawals` and `lucid_memory.withdrawal_audit_events`, plus `EXECUTE` on `lucid_memory.valid_retention_audit_effects(jsonb)` for the audit constraint.

Revision 20 copies retained snapshots into scoped rows in `lucid_memory.memory_revisions` and removes the previous-version columns from the live table in one transaction. The copy preserves original revision tokens, snapshot ordering, evidence references, reasons and consolidation lineage. The existing HTTP retention flags and five-snapshot history bound continue to apply. Apply the runtime grants step to give the runtime `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the revision table.

Revision 22 adds a nullable predecessor read deadline without backfilling earlier snapshots. The existing runtime grants on the revisions table cover the new column.

Revision 23 adds scoped history holds and content-free replay receipts. Existing scopes start unheld. Apply the runtime grants step to give the runtime `SELECT`, `INSERT` and `UPDATE` on `lucid_memory.history_holds` and `SELECT` and `INSERT` on `lucid_memory.history_hold_receipts`.

Allow a maintenance window and drain all access to the Memory tables before migrating. The copy takes an exclusive lock on the live table. A failure rolls back the copy, column removal and migration ledger update. If PostgreSQL reports that retained revision data must be repaired, investigate the earlier data in an isolated copy of the backup. The migration reports this error without snapshot values. Rehearse the upgrade on a representative backup to establish a maintenance budget. For the explicit `migrate` command, set PostgreSQL's `statement_timeout` for the migration connection if you need a deadline for individual statements. The service's serving-query deadlines still apply to the runtime, and the migration connection waits up to 2.5 seconds for each lock. [PostgreSQL statement and lock timeouts](https://www.postgresql.org/docs/16/runtime-config-client.html#RUNTIME-CONFIG-CLIENT-STATEMENT)

For rollback to a binary that requires an earlier schema, restore the pre-upgrade backup to a separate database and start that binary against the restored target. Verify readiness, scoped reads, search and replay. Reconcile writes and deletions made after the backup before returning traffic. Keep the upgraded database intact during the drill. `docker compose --env-file .env.compose down` stops the stack and preserves the named volume. See the [earlier-image rollback drill](testing.md#earlier-image-rollback-drill), [backup and restore commands](#backups-restores-and-retention) and [verified recovery](commercial-readiness.md#recovery-and-workload).

Revision 24 adds scoped pruning receipts and a partial index of predecessors with recorded read deadlines. Index construction scans retained revisions and keeps their contents and deadlines. Apply the runtime grants step to give the runtime `SELECT` and `INSERT` on `lucid_memory.history_prune_receipts` and `EXECUTE` on `lucid_memory.valid_history_prune_audit_effects(jsonb)`.

Revision 25 adds scoped erasure receipts and extends the content-free audit constraint to record reviewed erasure. Existing rows and ledger hashes carry forward. Apply the runtime grants step to give the runtime `SELECT` and `INSERT` on `lucid_memory.memory_erase_receipts`.

Revision 26 adds a dedicated lexical recall receipt table without rewriting existing memory, history or ledger data. Apply the runtime grants step to give the runtime `INSERT` on `lucid_memory.lexical_recall_receipts` for readiness.

Revision 27 adds empty `lucid_memory.assistant_keys` and `lucid_memory.assistant_receipts` tables for [reviewed preference storage](decisions/0003-reviewed-assistant-writes.md#storage-and-rollout). It leaves existing records and receipts untouched, even when records share identical metadata. Refresh runtime grants for `SELECT` and `INSERT` on both tables. Missing grants or columns keep the service unready. The tagged 1.2.0 service requires schema 26 and rejects the upgraded ledger. The dashboard assistant remains read-only.

**Before upgrading from a development build with key resolution**, review every `assistant_writer` credential. This build grants those same credentials [write access](api.md#apply-a-reviewed-preference) immediately, even on an existing schema 27 database. Revoke resolution-only credentials across all processes before upgrade. Provision new credentials only for trusted hosts authorized to apply reviewed changes. There is no resolution-only role in this build.

### Enable lexical recall receipts

After applying the current schema and refreshing runtime grants, set `MEMORY_LEXICAL_RECALL_RECEIPTS=true` on a direct service or in the Compose environment file and restart. Embedded hosts can pass `lexicalRecallReceipts: true`. The default is `false`. Set the option on each instance that serves audited lexical search.

The service inserts one receipt per successful lexical search, including empty results, and waits for a local synchronous PostgreSQL commit. Keep PostgreSQL's durability settings enabled. The receipt contains the server request ID, workspace, user, principal, timestamp and ordered result revision IDs. The single-bearer configuration records principal `legacy`. Use a [credential file](#rotate-bearers-with-a-credential-file) for distinct principal attribution. Receipt storage excludes the query, filters and result content.

The runtime grant is insert-only. Operators with separate database authority can look up an entry in `lucid_memory.lexical_recall_receipts` by workspace, user and request ID. Receipts remain in PostgreSQL across restarts and changes to memory. Account for their growth and keep them subject to operator access controls and backup policies. Whether a service read can return a recorded revision still depends on the retention and erasure rules. This receipt table has no automatic pruning, public read route or external checkpoint coverage.

If the service cannot confirm the receipt commit, it returns `503 unavailable`. A lost response can leave a committed receipt, and a subsequent search produces its own request ID and receipt. [HTTP behavior](api.md#optional-lexical-recall-receipts)

The [Node consumer walkthrough](../examples/plain/README.md#correlate-a-lexical-recall-receipt-with-a-model-invocation) joins an ordered service receipt to the selected model input and checks revision availability after erasure.

### Enable point-in-time reads

Schema 21 adds nullable temporal boundaries and historical source storage to the existing scoped tables. It leaves timestamps and sources on older snapshots as they were and makes no timeline claims for them. Point-in-time reads and capture default to off. After explicit migration, set `MEMORY_POINT_IN_TIME_READS=true` on a direct service or in the Compose environment file and restart the service. Use the same setting for every writer of that database. A restart with `false` stops serving point-in-time reads. Later writes while disabled leave coverage gaps that enabling the feature again cannot fill.

Point-in-time capture can store the earlier source reference when an edit retains a tracked snapshot. Reviewed source withdrawal invalidates earlier coverage for a touched record. The usual history limits apply by default. [Point-in-time API](api.md#read-one-memory-at-a-point-in-time)

### Configure a history read window

After applying schema 22, set `MEMORY_HISTORY_RETENTION_DAYS` to a whole number from 1 through 3650 and set `MEMORY_POINT_IN_TIME_READS=true`. Restart the service with these settings. Use the same settings on every writer of that database. Leave the duration blank or unset for the legacy behavior. Embedded hosts can set `historyRetentionDays` alongside `pointInTimeReads: true` in the server app options.

The service retains the predecessor on each successful edit, including a consolidation's survivor, regardless of whether the caller requests history. PostgreSQL sets its read deadline to the stored supersession boundary plus the configured number of 24-hour days. The deadline belongs to the snapshot. Changing the duration affects future captures, and existing snapshots without deadlines keep their original rules. After disabling the window, existing deadlines still apply and subsequent legacy edits can prune history according to the caller's flags.

The database clock at the start of each read determines which predecessors are available. A snapshot is unavailable at or after its deadline. A backward database clock adjustment can temporarily make a still-stored snapshot eligible again. Expired rows stay in PostgreSQL until a mutation removes them. Provision storage for retained rows and run scoped pruning batches when needed. Backups follow their own retention schedule. [Scoped pruning procedure](#prune-expired-retained-revisions)

Reviewed evidence withdrawal still covers references in expired rows. For a record that has participated in point-in-time history, its withdrawal approval also checks the retained revisions affected by the review. This check continues after disabling point-in-time reads. Refresh pending previews made by earlier service builds if they include such a record. Already committed approvals replay from their original receipts.

Deleting a record in an unheld scope, including through consolidation removal or a reviewed live retention batch, clears its snapshots. Admins can also [erase a reviewed record](#erase-one-reviewed-record-from-active-storage) and its retained history with an explicit revision guard and an auditable replay receipt.

### Set or release a scoped history hold

During the maintenance window, drain every writer that can reach the database, apply the current schema, refresh runtime grants and restart with compatible binaries before issuing a hold request. Upgrade withdrawal clients and the offline audit verifier before enabling a hold or an expanded history window. A reviewed record can have more than five affected retained revisions, including after release. SDKs that enforce the original five-revision bound cannot decode those previews. The history endpoint still serves at most five available entries per response.

Use an admin credential to [set or release the hold](api.md#set-or-release-a-history-hold) for one authorized workspace and user. Save each instruction and its original key in protected operator state before sending it. Reuse the same key, state and scope after an uncertain outcome. Use a fresh key for a new instruction, even if it requests the same state. Process requests in the intended order. Each scope is separately serialized by the database, including changes racing with destructive writes.

A hold preserves existing retained snapshots. Edits keep capturing predecessors during the hold. The read window still applies at the original stored deadline, and expired snapshots remain protected in storage. Account for storage growth while a hold stays active. Release restores the configured retention policy for later writes.

Before reopening destructive writers after a restore, restore the hold-aware service and reconcile confirmed post-backup hold instructions for each scope in their original order. Resolve ambiguous outcomes against independently held transition evidence. Reconcile confirmed destructive writes in their original order relative to those changes on the isolated restore. Use the protected requests with their original keys. Confirm the resulting scoped hold state with the authorized operator using the recorded instructions and transition evidence. A replay receipt describes the original operation. Establish the effective hold state before resuming retention and withdrawal work. Keep the prior image isolated from traffic that requires hold enforcement.

### Prune expired retained revisions

Drain writers during the upgrade. Apply schema 24, refresh runtime grants and restart with compatible binaries. Upgrade the offline verifier and any auditor clients before the first batch so they can read ranges containing `history.pruned` events.

Use an admin credential from a trusted host to prune one authorized workspace and user. Generate and persist a distinct key for each new batch. Reuse the saved key and user after an ambiguous result. A full batch returned 100, so use a new key to check for remaining work. A smaller batch exhausts the eligible revisions at that batch's statement time. Future expiry can make additional revisions eligible. A hold prevents new batches, even when a deadline has passed. The service runs pruning only in response to an explicit request.

Issue the following request against the local service after setting `MEMORY_API_KEY` in the operator shell. The user and key are synthetic examples. Save the actual batch key before sending.

```sh
curl --fail-with-body --silent --show-error \
  -H "Authorization: Bearer $MEMORY_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: example-prune-batch-1' \
  --data '{"user_id":"example-user"}' \
  http://127.0.0.1:8787/v1/memories/history/prune
```

Pruning removes rows from the active revision table. PostgreSQL MVCC and vacuum behavior still apply. Backup history follows the deployment's separate retention and reconciliation procedures. Restore can reintroduce expired rows and omit later receipts. Reconcile post-backup holds and destructive instructions before enabling operators again. A replay against a restore that predates a receipt selects eligible revisions in that restored database at the time of the retry.

### Erase one reviewed record from active storage

Drain writers during the upgrade. Apply schema 25, refresh runtime grants and restart with compatible binaries. Update the offline verifier and any auditor clients before processing ranges that contain `memory.erased` events.

1. Have the trusted application verify the subject's scope. Fetch and review the live record, its current revision and any retained history applicable to the decision.
2. Use the [admin erasure API](api.md#erase-a-reviewed-memory) with the live revision and a fresh key. Keep the ID, revision, scope and key together until the outcome is known. Reuse those values after an interruption. Check a live revision conflict against a new review. Treat an active hold as a blocked erase.
3. After success, check that the record and its retained history are unavailable in the authorized scope. Refresh derived profiles and discard any application projections that used the record.

This procedure clears the reviewed record from active logical storage. Independently stored copies in other records, client caches, exports, providers, database files, WAL and backups follow their own lifecycles. A prior backup can restore erased content. [Reconcile reviewed erasures](#reconcile-reviewed-erasures-after-a-logical-restore) before reopening traffic from that backup.

### Withdrawal audit ledger

Schema 13 commits the new audit event, the reviewed record changes, the revocation marker and the original receipt in one transaction. One event covers the complete reviewed set. An approved empty set also creates an event because it revokes future use of the evidence ID. Stale or denied approvals and rolled-back transactions leave no event. Authorized replay after restart or credential rotation returns the original receipt. Receipts from before schema 13 retain a null audit link.

Each workspace and user pair has a chain in `lucid_memory.withdrawal_audit_events`. A transaction-level scoped audit lock serializes appends for each pair. The sequence starts at `1` and increases by one per event. Sequence determines order. For a withdrawal, `occurred_at` records the service clock during the append. Each effect lists the memory UUID, reviewed revision UUID, resulting revision UUID or null for deletion, retained revisions removed, and retained revisions updated. Effects are ordered by memory UUID.

The format-1 hash is lowercase SHA-256 over the UTF-8 bytes produced by ECMAScript `JSON.stringify` for the following array. Use exact stored identifier strings, the decimal sequence as a string, lowercase hexadecimal hashes, and UTC ISO 8601 with three fractional digits and a trailing `Z` for the timestamp.

```text
["lucid-memory-audit", 1, "evidence.withdrawn", workspace_id, user_id,
 sequence, previous_hash, occurred_at, principal_id, approval_digest, effects]
```

The first event uses 64 zeroes as `previous_hash`. Each later event uses the preceding event hash. `approval_digest` is the receipt's `review_hash`, a SHA-256 digest of the UTF-8 bytes produced by `JSON.stringify([review_token, reviewed_pairs])`. Each reviewed pair contains a lowercase memory UUID and its lowercase reviewed revision UUID. Pairs are ordered by memory UUID. The scoped receipt link binds the sequence and digest to one event. Ledger fields omit raw evidence IDs, memory text, metadata, reasons, credentials, tokens and caller actor assertions. The original receipt holds the optional actor separately.

Schema 14 commits a format-2 create event, the new memory and its original receipt in one transaction. The event records the authenticated principal, the opaque memory ID and its initial revision, which is the same UUID. It uses the stored receipt's millisecond `created_at` as `occurred_at`. Concurrent transactions can append in a different order from their timestamps. Replay preserves the original receipt and does not append an event, including for receipts committed before schema 14. The ledger excludes the idempotency key, request fingerprint and memory content.

```text
["lucid-memory-audit", 2, "memory.created", workspace_id, user_id,
 sequence, previous_hash, occurred_at, principal_id, null, [[id, revision]]]
```

The current service build commits a format-2 edit event for each successful PATCH in the transaction that updates the memory, applies the selected history behavior and invalidates any prior semantic projection. The event uses the stored millisecond `updated_at` as `occurred_at`. Its effect describes one transition and contains the opaque record ID and the canonical UUIDs of the previous and resulting revisions. Both revisions are distinct. History resets, bounded pruning and projection invalidation are consequences of that transition. The ledger omits memory content, metadata, reasons and evidence IDs.

```text
["lucid-memory-audit", 2, "memory.patched", workspace_id, user_id,
 sequence, previous_hash, occurred_at, principal_id, null, [[id, previous_revision, resulting_revision]]]
```

Schema 16 commits a format-2 delete event in the same transaction that first replaces the scoped live memory with its tombstone. It uses the stored millisecond `deleted_at` as `occurred_at` and records the deleted live revision. If a concurrent edit commits first, the event records that resulting revision. The ledger retains opaque IDs and the principal after the record's contents, history and semantic projection are cleared. Repeating an authorized delete returns `204` without appending an event, including for tombstones from earlier schemas or made by another operation. Existing create receipts still replay.

```text
["lucid-memory-audit", 2, "memory.deleted", workspace_id, user_id,
 sequence, previous_hash, occurred_at, principal_id, null, [[id, previous_revision]]]
```

Schema 17 commits one format-2 indexing event when explicit indexing changes the stored projection of a live revision. The event uses the database clock at the projection write and records the authenticated principal, record ID and indexed revision. Its fields omit the vector, provider identity, model and all memory content. Existing projections carry forward without backfilled events.

```text
["lucid-memory-audit", 2, "memory.indexed", workspace_id, user_id,
 sequence, previous_hash, occurred_at, principal_id, null, [[id, revision]]]
```

Schema 18 commits one format-2 event with each first consolidation decision. Separate operation names identify approval and rejection. The event uses the database clock at receipt insertion and records the authenticated principal. Effects appear in keep-then-remove order. An approval records the survivor’s new revision and the duplicate’s tombstone. A rejection records the unchanged revisions for both records and commits only the receipt and event. The export contains opaque IDs and revision UUIDs and omits text, metadata and evidence IDs.

```text
["lucid-memory-audit", 2, "consolidation.applied", workspace_id, user_id,
 sequence, previous_hash, occurred_at, principal_id, null,
 [[keep_id, reviewed_keep_revision, resulting_keep_revision], [remove_id, reviewed_remove_revision, null]]]
["lucid-memory-audit", 2, "consolidation.rejected", workspace_id, user_id,
 sequence, previous_hash, occurred_at, principal_id, null,
 [[keep_id, reviewed_keep_revision, reviewed_keep_revision], [remove_id, reviewed_remove_revision, reviewed_remove_revision]]]
```

Schema 19 commits one format-2 event with the first successful retention batch. The effects list the tombstoned IDs and their reviewed revisions in ascending UUID order. The event binds the authenticated principal and uses the latest tombstone timestamp in the batch. The batch receipt, deletion and audit insert share a transaction. The selector and record content stay out of the ledger.

```text
["lucid-memory-audit", 2, "retention.applied", workspace_id, user_id,
 sequence, previous_hash, occurred_at, principal_id, null,
 [[id, reviewed_revision], ...]]
```

The format-2 hash uses the same UTF-8 and serialization rules as format 1. All format-2 exports have `approval_digest: null`. Create, edit, direct delete and semantic indexing exports each have one effect. Consolidation exports have two effects. Retention exports have one effect per tombstoned record. Each history prune export has one `[memory_id, revision]` pair per removed predecessor, sorted by memory ID and then revision. An export can include multiple predecessors for the same memory. Use the signer and verifier from a build that supports each operation in the supplied range, including entries beyond the anchoring boundary. Earlier exports, checkpoint envelopes and trust keys carry forward. The optional receipt proof uses withdrawal events.

Limit access to the ledger and its copies to authorized operators and keep row data out of logs. Use opaque workspace, user and principal identifiers. The supplied restricted runtime role can read and insert audit rows.

Schema 23 commits one format-2 `history.hold_set` or `history.hold_released` event with each state transition. It records the stable principal and the authorized scope. The audit event uses a null approval digest and an empty effects array. The replay receipt stores the key digest and original boolean outside the audit event. An unchanged request commits its receipt without appending an event.

#### Mutation audit coverage

Use this matrix to determine which actions have ledger evidence. The service derives the workspace from the bearer credential, and the trusted host supplies the authorized user. Each event records the authenticated principal that authorized the action.

The [history read window](#configure-a-history-read-window) stores a deadline in the same transaction as the edit or consolidation that retains the snapshot. The service evaluates availability when a read starts. Physical removal follows the audit rules of the mutation that performs it.

| Operation | Durable action and retry behavior | Ledger coverage |
| --- | --- | --- |
| [Create](api.md#add-replay) | A new scoped idempotency key and accepted input commit one memory and its receipt. A new key with withdrawn evidence returns `409 evidence_revoked` and commits nothing. The same key and canonical input replay the original receipt, including after deletion or evidence withdrawal. Changed input for the same key conflicts. | Covered from schema revision 14. One event records the initial revision and principal on first commit. Authorized replay preserves the original event. Earlier receipts replay without ledger evidence. |
| [Edit](api.md#conditional-edits) | Each successful PATCH creates a new revision, even when supplied values match. A guarded retry with the old token conflicts if the edited record is still live. A repeated unguarded request against a live record creates another revision and event. | The current service build covers guarded and unguarded PATCH. Each committed revision transition has one event. Stale guarded retries, denied edits and failed transactions add no event. Earlier builds on schema 15 covered guarded PATCH only. |
| [Delete](api.md#add-replay) | The first scoped delete replaces the live record and its history and embedding with a tombstone. Repeating the delete preserves that tombstone and returns `204`. A missing or out-of-scope record returns `404`. | Covered from schema revision 16. The first direct DELETE commits one event with the deleted revision and principal. Authorized repeats, denied deletes and failed transactions add no event. |
| [Reviewed preference](api.md#apply-a-reviewed-preference) | The first approved create, correction or deletion commits the guarded change with a content-free receipt. An identical authorized retry returns that receipt even after review expiry. | The development service on schema 27 records one create, patch or delete event under the authenticated principal. The restricted receipt row holds the actor assertion. Replay, conflict, denial and rollback add no event. |
| [Semantic indexing](api.md#optional-semantic-search) | Each request recomputes the normalized vector for the guarded live revision. A repeat with the same revision, model identity and stored vector values returns the same `{id,revision}` without updating the row. The response has no durable replay key. | Covered from schema revision 17. A changed projection and its event commit together. Concurrent requests with identical projections produce one change. Provider failure, denial, revision conflict, rollback and unchanged projections add no event. |
| [Consolidation](api.md#approve-or-reject-a-consolidation) | Approval updates the survivor and tombstones the duplicate. Rejection changes only durable decision state. Either decision commits a receipt and the same decision replays for the reviewed pair and revisions. | Covered from schema revision 18. The first approval or rejection commits one event with both revision effects and the authenticated principal. Authorized replay preserves the receipt and original event. Earlier receipts replay without ledger evidence. Denied, stale, conflicting and rolled-back decisions add no event. |
| [Retention](api.md#apply-reviewed-retention) | Apply requires a nonempty reviewed batch. It atomically tombstones the records and stores the batch marker. The same set of IDs and revisions replays the result even after deletion. A new batch with a missing, changed or ineligible record makes no changes. | Covered from schema revision 19. The first successful batch records one event for its complete reviewed set and authenticated principal. Earlier receipts, authorized replays, denials, conflicts and failed transactions add no event. |
| [Withdrawal](api.md#preview-and-apply-an-evidence-withdrawal) | Apply commits the revocation marker, complete reviewed effects and receipt together. An approved empty set still revokes future attachment. The original authorized approval replays the receipt. | Covered from schema revision 13. One event per first commit, including an empty set. Replay preserves the original attribution and event. Earlier receipts replay without ledger evidence. |
| [History hold](api.md#set-or-release-a-history-hold) | Set or release a hold and store the original scoped receipt. Replaying an accepted key returns its original result. A new key requesting the current state records its receipt. | Covered from schema revision 23. Each state transition has one event. Authorized replays, unchanged requests, denials and rolled-back transactions add no event. |
| [Reviewed record erasure](api.md#erase-a-reviewed-memory) | A matching live revision is erased in one authorized user scope. An exact retry returns the original `204` even during a hold. | Covered from schema revision 25. One event records the erased record ID, its former live revision and the authenticated principal. Authorized replays, denials and rolled-back transactions add no event. |
| [Expired history pruning](api.md#prune-expired-history) | A new scoped key removes up to 100 already expired predecessors and stores the original count. Authorized replay returns the recorded count, including when a subsequent hold blocks new batches. | Covered from schema revision 24. One event per nonempty batch records the exact removed predecessor IDs and authenticated principal. Empty batches, authorized replays, denials and rolled-back transactions add no event. |

For a new audited operation, verify that the service commits the content-free event in the same transaction as the state change and any receipt. Denial, conflict, rollback and requests that leave durable state unchanged add no event. Test concurrent submissions, authorized replay after restart or rotation where the operation supports replay, and scope isolation. Preserve existing receipts without creating retroactive audit history. Preview and profile refresh are reads. An independent checkpoint confirms ledger evidence only through its anchored sequence.

The [bounded checkpoint workflow](#continue-from-a-trusted-checkpoint) captures up to 1,000 events and 32 MiB per export from PostgreSQL after an independently trusted checkpoint. It preserves the existing version-1 checkpoint envelope and withdrawal receipt proofs.

#### Verify a withdrawal against an independently held checkpoint

On PostgreSQL 16, the capture queries can read audit ledgers from schemas 13 through 27. The current service requires schema 27 for readiness.

The PostgreSQL operator must be authorized for the exact workspace and user. The trusted host supplies those two expected identifiers. Use Node.js 24 on the offline verification host. Start `psql` from a private working directory with the intended database and operator connection configured. Substitute the example scope.

```sh
umask 077
PGCLIENTENCODING=UTF8 psql -XqAt --set=ON_ERROR_STOP=1 --set=workspace='audit-workspace' --set=subject='audit-user'
```

Capture the checkpoint while the ledger is trusted, after the withdrawal to be verified has committed. Run the following in that session. Transfer the result to an independently controlled location whose write access the database and its administrators lack. Independent verification starts once the checkpoint is under that separate custody. Use a new file for each capture and keep the timestamp and source deployment with the operator's private records. Database compromise before capture can compromise the checkpoint. An empty scope uses sequence `"0"` and a 64-zero hash.

```sql
\o candidate-checkpoint.json
WITH head AS (
  SELECT sequence, event_hash
  FROM lucid_memory.withdrawal_audit_events
  WHERE workspace_id = :'workspace' AND user_id = :'subject'
  ORDER BY sequence DESC LIMIT 1
)
SELECT jsonb_build_object(
  'workspace_id', :'workspace'::text, 'user_id', :'subject'::text,
  'sequence', coalesce((SELECT sequence::text FROM head), '0'),
  'event_hash', coalesce((SELECT event_hash FROM head), repeat('0', 64))
);
\o
```

When verifying, export the same scope from sequence 1 in ascending numeric order. Use a private file separate from the stored checkpoint. The query returns up to 1,001 events to detect an oversized scope. This verifier accepts at most 1,000 events and 32 MiB for the event file. It fails if the range exceeds either bound. Each checkpoint or receipt file has a 16 KiB limit.

```sql
\o events.json
WITH scoped AS (
  SELECT sequence, jsonb_build_object(
    'workspace_id', workspace_id, 'user_id', user_id, 'sequence', sequence::text,
    'format_version', format_version, 'operation', operation,
    'occurred_at', to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'principal_id', principal_id, 'approval_digest', approval_digest, 'effects', effects,
    'previous_hash', previous_hash, 'event_hash', event_hash
  ) AS event
  FROM lucid_memory.withdrawal_audit_events
  WHERE workspace_id = :'workspace' AND user_id = :'subject'
  ORDER BY sequence ASC LIMIT 1001
)
SELECT coalesce(jsonb_agg(event ORDER BY sequence), '[]'::jsonb) FROM scoped;
\o
```

For receipt verification, privately retain the approval digest calculated in the trusted host from the original preview and approval. Set `reviewedPairs` to the exact array of `[memoryId, reviewedRevision]` pairs from that approval with lowercase UUIDs, sorted by memory ID. Using Node.js, compute the digest with the same serialization as the service.

```js
import { createHash } from "node:crypto";

const approval_digest = createHash("sha256")
  .update(JSON.stringify([reviewToken, reviewedPairs]))
  .digest("hex");
```

Write a private `receipt.json` object with exactly `approval_digest`, `deleted_ids` and `kept_ids`, using the ordered arrays returned in the HTTP receipt. The TypeScript SDK names those arrays `deletedIds` and `keptIds`. Keep the original review token and raw evidence ID out of the verifier files. Receipts committed before schema 13 have no corresponding audit event.

Run from the source checkout with the independently retrieved checkpoint path. Omit the third input to verify the ledger alone.

```sh
node scripts/verify-withdrawal-audit.mjs /path/to/trusted/checkpoint.json /path/to/private/events.json /path/to/private/receipt.json
```

The command exits successfully and returns `anchored_through` and `supplied_through` as decimal strings, with the number of supplied events beyond the independent boundary in `pending_count`. Pending events passed the chain checks and lack an independent anchor. The verifier cannot establish whether any later entries were omitted. A receipt succeeds only when its digest identifies a single anchored event with the same ordered deletion and survival IDs. The `receipt` result gives the committed sequence and the authenticated `principal_id` recorded on first commit. Named credentials use a stable configured principal ID. Legacy credentials share the `legacy` principal label within the workspace. The separate actor field reflects the calling host's assertion and remains in the service receipt store. A verification failure exits nonzero with a fixed message and emits no receipt or ledger values.

Record the anchored sequence and receipt sequence, the principal that authorized the withdrawal, and the effects the receipt confirms. The independent boundary and the transactional ledger link give evidence that those effects committed. Keep the checkpoint, export, and operator record private.

#### Sign and verify withdrawal checkpoints

Use a separate operator host or account for signing and an independently controlled archive with append-only custody for published checkpoints. Give the PostgreSQL capture operator access to the authorized scope. Use a dedicated Ed25519 signing key per deployment and give only the signer access to the private key. Use a restricted, owner-readable PKCS#8 PEM key file on the signing host. Configure audit verifiers with the matching public key in SPKI PEM through an authenticated channel separate from the evidence bundle. Record each trusted key fingerprint, deployment, authorized scope and signing period. The fingerprint is lowercase SHA-256 over the DER-encoded SPKI public key.

This procedure uses a full export from genesis. To verify or sign a suffix with a separately trusted start, [continue from a trusted checkpoint](#continue-from-a-trusted-checkpoint).

1. Set an hourly publication target for each monitored scope and alert on missed captures or publication. Use an operator-managed scheduler or a manual drill. Record the independently approved source deployment, workspace and user. Confirm the capture connection targets that deployment and compare the candidate checkpoint's workspace and user with those expected values before signing. Run both [capture queries](#verify-a-withdrawal-against-an-independently-held-checkpoint) in the same `psql` session, inside `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;` and `COMMIT;`. That gives the candidate head and export a common snapshot. Use private files in a new capture directory and transfer them to the signer as one batch.
2. Before signing after the first checkpoint, retrieve the last independently accepted checkpoint and verify it against the **same** event file the signer will receive. Use its historical key if signed, or the original manual verification command if independently held unsigned. Match the deployment and scope against the private archive record. This checks that the candidate export extends the last accepted range. Reject an invalid or shortened range and investigate before publishing; recover the old boundary from independent custody.
3. Run the signer from the source checkout. Redirect its standard output to a new private file and keep each successful checkpoint as a separate artifact. The signing command requires the candidate to match the head of the supplied, validated export, including an empty genesis. An unsuccessful command exits nonzero with a fixed message. Treat any file from a failed command as unusable.

   ```sh
   umask 077
   node scripts/sign-withdrawal-checkpoint.mjs /path/to/private/candidate-checkpoint.json /path/to/private/events.json /path/to/signing/key.pkcs8.pem > new-signed-checkpoint.json
   ```

4. Verify the checkpoint with the independently provisioned public key. Omit the optional receipt path to verify just the ledger. The signed input must use `--public-key`. Preserve the original invocation for independently held unsigned checkpoints.

   ```sh
   node scripts/verify-withdrawal-audit.mjs --public-key /path/to/trust/key.spki.pem ./new-signed-checkpoint.json /path/to/private/events.json /path/to/private/receipt.json
   ```

   Match the verified `workspace_id`, `user_id`, `key_id` and `anchored_through` to the expected deployment, scope, key and checkpoint in the independent archive or issuance record. A valid signature from a shared signing key can also cover a different scope. Serialize publication per scope and recheck the latest archived boundary before advancing it so a delayed attempt cannot replace a newer checkpoint. Advance the archive's latest accepted checkpoint only after a successful check and confirmed archival. For independent audits, retrieve the exact artifact identified by the archive's record and use its path in the verifier command. Retain older artifacts for historical verification. Keep the scope, key fingerprint, sequence, capture time and archival time in the private operator record.

The verifier returns the authenticated `signed_at` from the signing host's clock. Use independent capture and archive records to check freshness and select the latest expected checkpoint. An old signed checkpoint can still verify successfully against its original range. Compare the last successful archival time to the hourly target and inspect `pending_count` against a fresh export to measure sequence lag. Pending entries run from the sequence after `anchored_through` through `supplied_through`, inclusive. A zero pending count describes only the supplied export. When a fresh export is unavailable, report lag as unknown and keep the previous anchored sequence visible.

If capture, transfer, signing or archival fails, keep the last accepted checkpoint and report the interruption. Audited mutations continue to commit and any entries beyond the last accepted boundary are pending. On recovery, take a fresh snapshot, verify extension of the last accepted range, and publish the validated replacement. The hourly target measures operations and depends on the independent scheduler and storage. If a full export exceeds 1,000 events or 32 MiB, continue from the last accepted checkpoint with a [bounded export](#continue-from-a-trusted-checkpoint). Each key file has a 16 KiB limit. Signed checkpoints have a 17 KiB limit to allow for the envelope.

For planned rotation, install the successor public key and fingerprint through the independent channel before switching the signer. When using a full export from genesis, verify both the last old-key checkpoint and the first new-key checkpoint against that export, using their respective trusted keys. Retain retired public keys for their historical signing periods and retire private keys under operator policy. If a key is suspected compromised, consult the separate archive and mark the affected signing period untrusted until reconciled. A signature authenticates what the signer saw at capture. Independently controlled history protects the previously accepted range.

The version-1 JSON envelope has exactly `version`, `key_id`, `signed_at`, `checkpoint` and `signature`. The nested checkpoint is the four-field capture object above. The signature is 64-byte Ed25519 in unpadded base64url over the UTF-8 bytes of ECMAScript `JSON.stringify` for this array. `signed_at` uses UTC ISO 8601 with three fractional digits and a trailing `Z`. The public key comes from the verifier's trust configuration.

```text
["lucid-memory-withdrawal-checkpoint", 1, key_id, signed_at, workspace_id, user_id, sequence, event_hash]
```

#### Continue from a trusted checkpoint

Use `--from` on both offline commands to supply the previous independently accepted checkpoint. For a signed start, also supply `--from-public-key` with the historical SPKI key from independent trust configuration. For an unsigned start, retrieve its original four-field checkpoint from independent custody and use `--from` alone. Verify that the archived checkpoint belongs to the expected deployment and scope. Keep archival and publication serialized for that scope.

On PostgreSQL 16, this bounded capture can read audit ledgers from schemas 13 through 27. Use the same authorized scope and connection as the [genesis capture](#verify-a-withdrawal-against-an-independently-held-checkpoint). Run the block below on the capture host from a private working directory. Set `workspace` and `subject` to the approved scope. Copy `sequence` and `event_hash` from the independently accepted checkpoint into `start_sequence` and `start_hash`. For a signed start, those fields are inside `checkpoint`. An independently accepted genesis has sequence `0` and a 64-zero hash.

```sh
umask 077
capture_dir=$(mktemp -d "$PWD/withdrawal-capture.XXXXXXXX")
(
  cd "${capture_dir:?capture directory required}" || exit 1
  PGCLIENTENCODING=UTF8 psql -XqAt --set=ON_ERROR_STOP=1 \
    --set=workspace='audit-workspace' --set=subject='audit-user' \
    --set=start_sequence=42 --set=start_hash='REPLACE_WITH_ARCHIVED_EVENT_HASH' \
    --set=batch_limit=1000 <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
WITH start_match AS (
  SELECT CASE WHEN :'start_sequence'::bigint = 0
    THEN :'start_hash' = repeat('0', 64)
    ELSE EXISTS (
      SELECT 1 FROM lucid_memory.withdrawal_audit_events
      WHERE workspace_id = :'workspace' AND user_id = :'subject'
        AND sequence = :'start_sequence'::bigint AND event_hash = :'start_hash'
    ) END AS matched
), head AS (
  SELECT sequence, event_hash
  FROM lucid_memory.withdrawal_audit_events
  WHERE workspace_id = :'workspace' AND user_id = :'subject'
  ORDER BY sequence DESC LIMIT 1
), batch AS (
  SELECT sequence, jsonb_build_object(
    'workspace_id', workspace_id, 'user_id', user_id, 'sequence', sequence::text,
    'format_version', format_version, 'operation', operation,
    'occurred_at', to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'principal_id', principal_id, 'approval_digest', approval_digest, 'effects', effects,
    'previous_hash', previous_hash, 'event_hash', event_hash
  ) AS event
  FROM lucid_memory.withdrawal_audit_events
  WHERE workspace_id = :'workspace' AND user_id = :'subject'
    AND sequence > :'start_sequence'::bigint AND (SELECT matched FROM start_match)
  ORDER BY sequence ASC
  LIMIT CASE WHEN :'batch_limit'::integer BETWEEN 1 AND 1000 THEN :'batch_limit'::integer ELSE 0 END
), payload AS (
  SELECT coalesce(jsonb_agg(event ORDER BY sequence), '[]'::jsonb) AS events FROM batch
), capture AS (
  SELECT events, coalesce(head.sequence, 0) AS observed_sequence,
    coalesce(head.event_hash, repeat('0', 64)) AS observed_hash,
    CASE
      WHEN :'batch_limit'::integer NOT BETWEEN 1 AND 1000 THEN 'invalid_limit'
      WHEN NOT matched THEN 'start_mismatch'
      WHEN events = '[]'::jsonb THEN 'unchanged'
      WHEN octet_length(convert_to(events::text, 'UTF8')) + 1 > 32 * 1024 * 1024 THEN 'too_large'
      ELSE 'ready'
    END AS status
  FROM start_match CROSS JOIN payload LEFT JOIN head ON true
)
SELECT status = 'ready' AS write_range,
  jsonb_build_object(
    'status', status, 'workspace_id', :'workspace'::text, 'user_id', :'subject'::text,
    'from_exclusive', (:'start_sequence'::bigint)::text,
    'observed_through', observed_sequence::text, 'observed_event_hash', observed_hash,
    'pending_at_capture', CASE WHEN status IN ('ready', 'unchanged', 'too_large')
      THEN (observed_sequence - :'start_sequence'::bigint)::text END
  ) AS observation_json,
  CASE WHEN status = 'ready' THEN jsonb_build_object(
    'workspace_id', :'workspace'::text, 'user_id', :'subject'::text,
    'sequence', events -> -1 ->> 'sequence', 'event_hash', events -> -1 ->> 'event_hash'
  ) ELSE 'null'::jsonb END AS candidate_json,
  CASE WHEN status = 'ready' THEN events ELSE '[]'::jsonb END AS range_json
FROM capture
\gset
COMMIT;
\o observation.json
\qecho :observation_json
\o
\if :write_range
\o candidate.json
\qecho :candidate_json
\o range.json
\qecho :range_json
\o
\endif
SQL
)
```

Read `observation.json` in `$capture_dir`. Match its workspace, user and starting sequence to the archive record. Use the batch only after `psql` succeeds, the status is `ready`, and both files are present. `candidate.json` describes the end of `range.json`. `observed_through` is the scoped database head seen in the same snapshot and may be higher. `pending_at_capture` is the decimal-string difference between that head and the previously accepted sequence. After archiving the batch from this capture, subtract its archived end sequence from `observed_through` to measure the remaining lag at that snapshot. Use a fresh capture to measure lag from a checkpoint archived from a later snapshot.

`unchanged` covers a verified start at the observed head, including an empty scope at genesis. Keep the previous checkpoint. `start_mismatch` covers a missing or changed archived boundary, including a database head that regressed behind it. Retain the prior checkpoint and investigate the source and scope. For `too_large`, retry from the same start with a smaller `batch_limit`. If a one-event batch is too large, keep the accepted boundary and investigate that event before advancing. Resume from the same start after resolving the size issue. Use an integer from 1 through 1,000 to resolve `invalid_limit`. If a query or file operation fails or the expected outputs are incomplete, discard that attempt. Report lag as unknown when observation is unavailable.

For a signed previous checkpoint and a new signing key, supply the old public key to both commands and the new public key to the verifier. Use the same `--from` arguments with an unchanged signing key if no rotation occurred. When starting from an independently held unsigned checkpoint, omit `--from-public-key` from both commands and still supply `--public-key` for the signed ending checkpoint.

```sh
umask 077
node scripts/sign-withdrawal-checkpoint.mjs \
  --from /path/to/archive/start.json --from-public-key /path/to/trust/old.spki.pem \
  /path/to/private/candidate.json /path/to/private/range.json /path/to/signing/new.pkcs8.pem \
  > new-signed-checkpoint.json
node scripts/verify-withdrawal-audit.mjs \
  --from /path/to/archive/start.json --from-public-key /path/to/trust/old.spki.pem \
  --public-key /path/to/trust/new.spki.pem \
  ./new-signed-checkpoint.json /path/to/private/range.json /path/to/private/receipt.json
```

The verifier reports `from_exclusive`, `anchored_through` and `supplied_through` as decimal strings. Match both trusted boundaries to the archive record. A receipt can be verified for an anchored event after `from_exclusive` through `anchored_through`. Use the corresponding archived checkpoint pair and export for an earlier receipt. The verifier accepts contiguous rows after the ending checkpoint as pending evidence within the same limits. `pending_count` describes only the rows supplied. The signer requires the candidate to match the final supplied row and rejects a missing or corrupted link.

After successful offline verification, recheck the independently held start under the scope's publication lock, then archive the range, the start and the signed end. Advance the accepted boundary after archive confirmation. If a publication window is missed, capture again from the last accepted checkpoint. Publish successive verified ranges until caught up, including commits that appeared after the earlier snapshot. Retain each range and its checkpoint pair for historical receipt proofs after catch-up or key rotation.

#### Share an anchored mutation range with an auditor

Select an archived range for a single authorized workspace and user. Give the auditor the expected start and end checkpoints through the independent archive and the public keys through the established key distribution channel. The auditor can run verification using Node.js 24 and the scripts from the same source checkout on a machine without service or database access. Create the bundle with an archived `range.json` or retrieve the same event range directly through HTTP. Use the exact archived scope and sequence boundaries.

If retrieving through HTTP, set `MEMORY_BASE_URL` and supply `MEMORY_AUDITOR_API_KEY` from the trusted host's secret configuration. Set `audit_user`, `audit_start` and `audit_end` to the user and sequence boundaries from the independently held checkpoints. Run the following capture in Bash. Use the new file only after the command succeeds.

```sh
(
  umask 077
  set -o pipefail
  set -o noclobber
  printf 'Authorization: Bearer %s\n' "$MEMORY_AUDITOR_API_KEY" |
    curl --fail --silent --show-error --get --header @- \
      --data-urlencode "user_id=$audit_user" \
      --data-urlencode "start_sequence=$audit_start" \
      --data-urlencode "end_sequence=$audit_end" \
      "${MEMORY_BASE_URL%/}/v1/audit/events" > range.json
)
```

The response body is the exact event array passed to bundle creation. A `404` means the service could not supply the full requested range in that scope. Check the selected scope and archive boundaries. You can also use the independently archived event file.

```sh
(
  umask 077
  set -o noclobber
  node scripts/withdrawal-audit-bundle.mjs create \
    --from /path/to/archive/start.json --from-public-key /path/to/trust/old.spki.pem \
    --public-key /path/to/trust/new.spki.pem /path/to/archive/end.json \
    /path/to/archive/range.json > mutation-bundle.json
)
node scripts/withdrawal-audit-bundle.mjs verify \
  --from /path/to/archive/start.json --from-public-key /path/to/trust/old.spki.pem \
  --public-key /path/to/trust/new.spki.pem /path/to/archive/end.json mutation-bundle.json
```

For an independently held raw checkpoint, omit its corresponding public-key option. Use the archive's scope-specific zero checkpoint to start at genesis. Use the exact requested boundaries, even if the same key signed other checkpoints. Transfer the bundle after successful creation and verification. Use a fresh output path for a retry. The bundle has no signing keys, memory or query text, and covers mutation ledger events only. Handle the opaque scope and principal identifiers and revision references as private operational data.

The verifier prints the verified scope, exclusive start and inclusive end sequences, their hashes, earliest and latest recorded event times, and anchor coverage. The sequence range can contain up to 1,000 events, with a 32 MiB limit on both input and output files. A valid bundle has no sequence gaps inside its range. `omitted_prefix_count` gives the number of earlier sequence positions outside the bundle. Evidence after the end remains unverified. The time bounds describe included events. Sequence order governs completeness when several events share a timestamp or timestamps move backward.

Preserve the canonical UTF-8 JSON file byte for byte, including its final newline. Verification exits unsuccessfully for changed serialization, a wrong scope or checkpoint, an invalid signature, a gap inside the anchored range, or events beyond the ending checkpoint.

## Health, failures and shutdown

| Signal | Meaning | Operator check |
| --- | --- | --- |
| `GET /health` | Process can serve a bounded local HTTP probe | Process logs, listen address and supervisor state |
| `GET /ready` | The current database validation permits API traffic, with `503` during startup, unavailability or shutdown | Database network and credentials, schema compatibility, runtime permissions and transaction mode |
| Scoped synthetic smoke | An authorized caller can exercise persistence and search | Verified workspace identity, committed writes, lexical search and cleanup |
| Durable mutation replay | A repeated request key resolves using its recorded outcome | Preserve the original request, scope and key and validate the documented receipt response |
| External-provider acceptance | A configured optional feature works against an actual provider | Explicit opt-in, access and measured latency, errors and quotas |

The standalone service probes PostgreSQL at startup and every five seconds. Readiness and authenticated memory operations require a successful validation whose probe started less than ten seconds ago. HTTP requests check this state without issuing database readiness queries. A failed scheduled probe, a database connection loss or an operation that encounters a compatibility or permission failure closes the gate. The next fresh successful validation reopens it. For a fresh diagnosis after changing grants or schema, run `db:status` as the runtime role. See the [readiness decision](decisions/0001-monitor-database-readiness.md).

### Diagnose startup and storage

A process that exits before it can bind gives no HTTP health response. Check the supervisor exit status and the service's bounded startup error for the required setting or a bind failure. With Compose, start with `docker compose --env-file .env.compose ps -a service` and `docker compose --env-file .env.compose logs --tail 50 service`. Check the configured bind address, published port and required settings privately, correct the failure, and restart. Share only a safe failure code and request ID when available.

If `/health` returns 200 and `/ready` returns 503, keep application traffic paused and check database status using the service's runtime identity. For a source install, set the runtime `MEMORY_DATABASE_URL` and run `npm run db:status`. In Compose, run:

```sh
docker compose --env-file .env.compose run --rm --no-deps service status
```

| Status | Operator action |
| --- | --- |
| `unmigrated` | Verify the target, then use the migration identity for an explicit upgrade and apply runtime grants. |
| `incompatible` | Stop rollout. Verify PostgreSQL version and encoding, the migration ledger and the release's schema support before choosing a compatible build or restore. |
| `unavailable` | Check database connectivity, the runtime grants and transaction mode. With the runtime connection settings, `SHOW transaction_read_only` must report `off`. Restore writable access or reconnect the service before rechecking. |
| `ready` | Confirm the running service's `/ready` and a scoped smoke check before reopening traffic. |

If a protected call fails after readiness, verify the configured bootstrap bearer and workspace and the host's user mapping. For unexpected empty search results, check the scope, tokens and supplied filters. If a migration failed, preserve its state for diagnosis and verify the backup and ledger before taking recovery action.

### Drain and restart

Remove the instance from application traffic and send one SIGTERM. The standalone process logs `service_stopping`, stops accepting connections and lets accepted work drain before closing the database pool. New connections may be refused. A clean drain logs `service_stopped` and exits successfully. At five seconds the drain deadline closes remaining connections and marks failure. The process has a seven-second hard shutdown limit. Compose allows ten seconds for stop. The [graceful shutdown check](quality-qa.md#graceful-shutdown-and-replay) proves that a write already waiting in PostgreSQL can return its receipt during a clean drain and replay it after restart.

After restart, wait for readiness. If the outcome of a create is uncertain, replay the exact logical payload with the original key and scope. For an uncertain edit or delete, re-read the scoped record and reconcile the result before issuing another write. For an uncertain consolidation, replay the exact decision and reviewed revisions within the original scope. For an uncertain semantic indexing request, repeat the same current revision precondition. Review the current record before indexing a different revision.

### Reindex after changing the embedding model

Changing the configured [embedding identity](../services/memory/README.md#optional-semantic-search) makes projections from the previous configuration ineligible for semantic search. An explicit semantic request can return an empty or partial list while lexical search still sees the live records. The [coverage read](api.md#inspect-semantic-index-coverage) reports how much of the newest live window matches the configured identity, even when the provider is unreachable.

1. Drain processes using the old embedding settings and restart all Memory instances sharing the database with the same replacement settings. If the model changes under the same URL, name and dimensions, advance `MEMORY_OLLAMA_GENERATION`. Pause semantic traffic or explicitly request lexical search while you rebuild if the application requires full coverage.
2. For each authorized user, follow the [scoped list cursor](api.md#validation-and-ordering) and select the live records to reindex. Keep a private application checkpoint tied to the workspace, user and replacement configuration. Record selected IDs and revisions and their successful index receipts. The list returns full records, so keep memory contents out of checkpoint data and logs.
3. Send each selected ID and revision to the [guarded indexing operation](api.md#optional-semantic-search). After an interruption, continue from that checkpoint and repeat any request with an uncertain receipt for the same revision. On `409 revision_conflict`, read the new revision and index it if it is still selected. On `404 not_found`, verify that the resume job is using the intended scope and remove the missing target from that job. If the provider returns `503 semantic_unavailable`, retain the pending work and retry after recovering the configured provider.
4. Read [coverage](api.md#inspect-semantic-index-coverage) to see current progress. If the job indexes every live record and the result is untruncated, equal counts confirm coverage at that instant. For a selected subset, use filtered coverage with the same selector. An equal matching and indexed count in an untruncated response confirms coverage of that selection at the read snapshot. For a truncated response or per-record confirmation, reconcile successful receipts against a fresh traversal. Each list page is a separate read. If edits or inserts continue, track changed revisions or briefly pause writes for the final reconciliation. Check a representative scoped query before restoring semantic traffic.

Each record has one vector slot. Reverting the provider configuration makes surviving older vectors eligible again, but records already reindexed under the replacement identity require another guarded rebuild before they can be found by the previous model. The operator owns this rebuild and its progress records.

### Restore semantic recall after consolidation

An approved pair keeps one memory and invalidates both input embeddings. The survivor stays available to lexical reads. If you lose the approval response, replay the exact decision using the original scope, IDs and reviewed revisions. The receipt identifies the survivor and the revision created by the approval. Replay reads the stored receipt.

Submit the receipt's survivor ID and revision to [guarded indexing](api.md#optional-semantic-search). If a later edit causes `409 revision_conflict`, fetch the live survivor in the same scope, check whether the current record still belongs in the index and submit its current revision. On `404 not_found`, verify the scope and remove the missing record from the indexing work. On `503 semantic_unavailable`, keep the pending work and retry after restoring the provider. A further approval replay preserves any current projection and still returns the original receipt. Check the [coverage counts](api.md#inspect-semantic-index-coverage) and a representative scoped semantic query before relying on recall. [Runnable Node walkthrough](../examples/plain/README.md#restore-semantic-recall-after-consolidation).

### Diagnose empty filtered semantic results

Read [filtered coverage](api.md#inspect-semantic-index-coverage) with the same selectors as the search. With `truncated: false`, zero matches confirms an empty selection at the read snapshot. A higher matching count than indexed count identifies missing current projections. The counts remain available if the configured embedding provider is unreachable.

For a truncated window or to identify records for reindexing, traverse [scoped list](api.md#validation-and-ordering) and apply the same exact source, inclusive creation cutoff and literal metadata string criteria as the search. List can find matching records regardless of text or index state. An empty lexical query result still depends on the query terms. Record the matching IDs and live revisions. Keep list content out of progress logs.

Resume the selected rebuild by correlating each current ID and revision with a successful [indexing receipt](api.md#optional-semantic-search) for the same configured embedding identity. Reconcile missing receipts and changed revisions. A stale guard requires a fresh read and selection check. A scoped `404 not_found` can indicate a concurrent deletion. Recheck the group after the writes finish, then use representative filtered searches to confirm retrieval. Each list page and search reads a separate snapshot. Track interleaved writes or briefly pause them if you need a stable audit.

A request with more than 256 compatible projections after filtering returns `409 semantic_scope_too_large`. The response limit only controls how many ranked results are returned. Narrow the filters or query smaller groups. The [installed Node walkthrough](../examples/plain/README.md#diagnose-empty-filtered-semantic-search) exercises an empty selector, an incomplete group, and a corrected revision in a scope above the search cap.

### Rotate the standalone API bearer

For a direct standalone Linux process, choose the [credential file](#rotate-bearers-with-a-credential-file) to overlap keys without restarting. The default single-bearer configuration and the supplied Compose setup use restart-based rotation. Schedule a brief traffic pause for the service and trusted callers. Stop the old service using the [drain procedure](#drain-and-restart). For Compose, stop the `service` container with `docker compose --env-file .env.compose stop service`.

Set a new high-entropy `MEMORY_API_KEY` in private service configuration. Keep the database connection, runtime role, workspace, data volume and `MEMORY_CURSOR_SECRET` stable during bearer-only rotation. Install the replacement in trusted callers through their private configuration and rebuild clients that captured the old value. For the local demo, update `DEMO_MEMORY_API_KEY` in the host process and restart that host.

For a source install, start the new process with its updated environment. For Compose, edit the same private `.env.compose` file and use the same project. Keep conflicting shell exports out of the invocation. Recreate the service so it receives the replacement value. [Compose restart behavior](https://docs.docker.com/reference/cli/docker/compose/restart/)

```sh
docker compose --env-file .env.compose up -d --no-build --no-deps --force-recreate --wait service
```

Wait for readiness, then verify a protected scoped read and an idempotent replay of a synthetic create with the replacement key. Verify that the retired key returns `401 unauthenticated` and that an existing scoped list cursor can continue with the replacement. Confirm all processes using the old key are stopped before reopening traffic. Run both key probes through protected operator configuration. Keep bearer values and cursors out of command arguments, tracing and reports. Discard the temporary retired-key copy after the refusal check. If rotation followed exposure, use another new bearer for recovery.

To rotate the cursor-signing secret separately, update `MEMORY_CURSOR_SECRET` and recreate the service. Earlier list continuations return `400 invalid_cursor` immediately. Verify the old continuation is rejected and a fresh continuation from page one works. PostgreSQL role passwords use their own rotation procedure. See the [bearer rotation check](quality-qa.md#bearer-rotation-across-restart).

#### Rotate bearers with a credential file

For a direct standalone Linux process, set `MEMORY_API_KEYS_FILE` to the absolute path of a private UTF-8 JSON file on local storage. Unset `MEMORY_API_KEY` when switching modes. File mode takes workspace IDs from the file and uses the same `MEMORY_CURSOR_SECRET` as the single-bearer mode. Switching modes takes one restart. The supplied Compose setup uses the single-bearer procedure above.

The file contains an array of up to 128 entries within 64 KiB. Each entry has `key_sha256`, `principal_id`, and `workspace_id`, with optional `role` and `not_after`. The `auditor` role also requires one `user_id`. The development version accepts an `assistant_writer` role with both `user_id` and `namespace`. Replace the illustrative digest in this example during provisioning.

```json
[
  {
    "key_sha256": "1111111111111111111111111111111111111111111111111111111111111111",
    "principal_id": "support-backend",
    "workspace_id": "example-office",
    "role": "write",
    "not_after": "2027-06-01T12:00:00Z"
  }
]
```

- Generate a high-entropy bearer from a cryptographically secure source. Use 32 to 512 ASCII letters, digits, or `._~-`. Supply the lowercase, 64-character SHA-256 hex digest of the exact bearer bytes. The digest cannot establish how much entropy the bearer has. Keep the raw bearer in the trusted callers' private configuration and keep the digest file under operator-only write control with restricted read access.
- Use 1 to 128 ASCII letters, digits, or `._~-` for each workspace and principal ID. Keep the same workspace and principal IDs across rotation for the same trusted application, including `legacy` as the principal ID when continuing the identity of an existing single-bearer configuration. The trusted host supplies the authorized `user_id` for each end user.
- Set `role` to `read`, `write`, `admin`, `auditor` or `assistant_writer` according to the [operation permissions](api.md#credential-roles). Omitting it preserves full workspace memory authority, including on legacy single-bearer deployments. Only `auditor` and `assistant_writer` entries accept `user_id`. It binds the credential to exactly one subject and uses the HTTP selector’s 256 UTF-8 byte limit, whitespace and control-character rules.
- Only `assistant_writer` accepts `namespace`. Use 1 to 64 lowercase ASCII letters, digits, underscores or hyphens. Preserve the exact subject and namespace across rotation. An invalid role, missing binding or misplaced scope field rejects the entire snapshot. The role grants [assistant key resolution](api.md#resolve-an-assistant-key) and [reviewed preference changes](api.md#apply-a-reviewed-preference). A valid bearer receives `403 forbidden` on memory and audit routes. Keep the [dashboard assistant](demo.md#enable-the-dashboard-assistant) on its existing read credential. Older services reject snapshots containing this role. Upgrade every process sharing the file before adding it and remove these entries before rolling back.
- Use `YYYY-MM-DDTHH:MM:SSZ` or a UTC timestamp with one to three fractional second digits for `not_after`. New requests authenticated at or after that instant return `401 unauthenticated`. Duplicate digests, extra entry fields, and a digest equal to the cursor secret's digest are invalid. An empty array revokes every credential in the file.

Write a complete replacement to a private temporary file in the same directory, then atomically rename it over the configured path. Once the service is listening, send `SIGHUP` to the running service process via its supervisor or `kill -HUP "$memory_pid"`. Wait for `credentials_reloaded` on that process before depending on the new snapshot. An invalid snapshot at startup prevents startup. An invalid live snapshot produces `credentials_reload_failed` and the last valid snapshot continues to serve. These events omit the path, identifiers, digests, and bearer values.

Add the replacement alongside its predecessor with the same principal and workspace before moving callers. Use the same role when callers need uninterrupted access to the same operations. Verify an authorized scoped read and a prior list continuation. For a replacement with write access, replay an existing synthetic create and compare the receipts. Confirm that a restricted key receives `403 forbidden` on an operation above its role. Move callers, remove the retired entry, and reload again. Requests authenticated after that reload receive `401 unauthenticated` with the retired credential. In-flight requests retain the authority established at authentication except for reviewed preference changes. Those requests recheck the original bearer during the transaction. A revocation observed before the final check rolls back provisional changes. Repeat verification and retirement on each process serving traffic. Keep the workspace, database, and cursor secret stable so existing receipts and continuations still resolve.

When rotating an `assistant_writer` credential, preserve principal, workspace, user and namespace. Compare the receipt for the same synthetic request and key through both credentials before retiring the old one. A retired bearer cannot recover receipts. Keep the original session and request available until the outcome is known.

When rotating an auditor credential, also retain its exact `user_id`. With each key, use the same [audit lookup](api.md#read-one-audit-event-header) for a known synthetic sequence and compare headers. Confirm denial for a different user and for a memory read. Compare the [bounded audit range](api.md#read-a-bounded-audit-event-range) through both credentials when using export access. Continue to use the [checkpoint workflow](#continue-from-a-trusted-checkpoint) for independent range verification.

## Backups, restores and retention

Use operator-managed backups on a schedule that matches recovery targets. The database and credential configuration are separate backup concerns. Preserve required credentials or rotate them on restore using the documented mechanism. Keep archives encrypted and access-controlled and record timestamp, schema revision, source identifier, PostgreSQL tool version, checksum and location. Keep the backups outside the database volume and avoid checking them into Git.

For logical backups of a dedicated PostgreSQL database, use an approved connection profile and a compatible `pg_dump` client. This example writes an archive and restores it to a separate, pre-created, disposable database. Replace the PostgreSQL service names with operator-configured profiles before running. The archive includes database contents and may contain private Memory data. Create a private operator-owned directory outside the checkout and database volume, then set `MEMORY_BACKUP_DIR` to its absolute path. Obtain a new archive location for each backup.

```sh
checkout=$(git rev-parse --show-toplevel) || exit 1
case "${MEMORY_BACKUP_DIR:-}" in
  /*) ;;
  *) echo "Set MEMORY_BACKUP_DIR to an existing private absolute directory" >&2; exit 1 ;;
esac
backup_dir=$(realpath -e "$MEMORY_BACKUP_DIR") || exit 1
test -d "$backup_dir" && test -w "$backup_dir" || exit 1
case "$backup_dir/" in
  "$checkout/"*) echo "Choose a backup directory outside this checkout" >&2; exit 1 ;;
esac
backup="$backup_dir/memory.dump"
umask 077
set -o noclobber
```

```sh
pg_dump --dbname='service=memory_backup_source' --format=custom > "$backup"
pg_restore --list "$backup"
pg_restore --dbname='service=memory_restore_test' --single-transaction --no-owner --no-privileges "$backup"
```

Use a dedicated database for the example. For a shared database, use an operator-reviewed schema backup strategy and account for dependencies outside the selected schema. A per-database dump and independent role or global configuration recovery are distinct procedures. Inspect and verify archive provenance before restoring. Use restricted credentials and an isolated target. See [PostgreSQL backup](https://www.postgresql.org/docs/16/backup-dump.html) and [restore options](https://www.postgresql.org/docs/16/app-pgrestore.html).

For Compose, back up the Memory schema to operator-controlled storage outside the project and volume. Start the restore database in a distinct project using a different environment file with its own credentials and free loopback port.

```sh
docker compose --env-file .env.compose exec -T db pg_dump -U postgres -d memory \
  --format=custom --schema=lucid_memory > "$backup"
sha256sum "$backup" > "$backup.sha256"
sha256sum -c "$backup.sha256"
docker compose -p memory-restore --env-file .env.restore build db
docker compose -p memory-restore --env-file .env.restore up -d --no-build --wait db
docker compose -p memory-restore --env-file .env.restore exec -T db psql -X -U postgres \
  -d memory -v ON_ERROR_STOP=1 < ops/postgres/bootstrap.sql
docker compose -p memory-restore --env-file .env.restore exec -T db \
  psql -X -U postgres -d memory -Atc "SELECT to_regnamespace('lucid_memory') IS NULL"
```

Proceed only if the clean-target query returns `t`. Restore as the target's migration owner and apply the runtime grants. Build the matching verified source revision before starting the restored service.

```sh
docker compose -p memory-restore --env-file .env.restore exec -T db pg_restore \
  -U postgres -d memory --role=memory_migrator --single-transaction \
  --exit-on-error --no-owner --no-privileges < "$backup"
docker compose -p memory-restore --env-file .env.restore exec -T db psql -X -U postgres \
  -d memory -v ON_ERROR_STOP=1 < ops/postgres/grant-runtime.sql
docker compose -p memory-restore --env-file .env.restore build service
docker compose -p memory-restore --env-file .env.restore up -d --no-build --wait service
```

Run a real restore drill. Restore into a clean target, verify schema revision and permissions, start the matching service build, and run scoped reads, search and idempotency checks using synthetic records established before the backup. Record recovery time and the freshness of data restored. Check provider-dependent features separately if the target has them. An in-place downgrade requires a supported migration or a tested database restore. Preserve the old release and its backups until the new one passes the deployment checks.

Define retention separately for live records, indexes, derived or imported data, receipts, logs and backup copies. A successful deletion clears content, metadata, source reference, edit token and any retained predecessor from live storage. Search excludes the record. Phase 1 keeps the minimal tombstone and any original creation receipt for the life of the database. Replaying the original create returns its `id` and `created_at`, with the record still deleted. Under the default history policy, an explicitly retained predecessor stays in scoped storage until a later edit or deletion clears it. See the [optional history read window](#configure-a-history-read-window) for storage and deadline behavior.

### Reconcile changes after the backup

A logical backup captures a snapshot. An archive taken before a deletion or edit can restore the former live record or retained predecessor. Keep the restored service off application ingress while reconciling changes made after the backup. [PostgreSQL dump behavior](https://www.postgresql.org/docs/16/app-pgdump.html)

1. Establish the backup checkpoint and pause source writes at a defined cutover. Use the application's authoritative change records to cover the interval through that cutoff. Keep the reconciliation checklist to the necessary workspace, authorized user and record IDs. Preserve the source database and keep the target isolated if the change record is incomplete.
2. Reapply confirmed ordinary deletions through the restored service's scoped [HTTP v1 DELETE](api.md) using the correct workspace's service credential and authorized `user_id`. For a confirmed reviewed erasure, [replay the original erasure request](#reconcile-reviewed-erasures-after-a-logical-restore). Reconcile edits and creates under the application's recovery policy. A restored database that lacks a post-backup create's receipt assigns a new ID if the request is submitted again. Confirm any intended predecessor retention independently.
3. Verify that reconciled deletions return `404` for the record and its previous version and stay absent from list and search. Confirm the scoped live records you expect. Exercise same-key replay with a synthetic create to check that the original receipt survives and replay leaves the tombstone intact.
4. Record the reconciliation point, safe result statuses and counts before reopening traffic. Keep payloads, keys and returned content out of the recovery report. Restrict access to older archives and any separate copies, and expire them under the operator's retention policy.

The [Compose reconciliation drill](quality-qa.md#post-backup-deletion-reconciliation) checks the deletion path against two isolated databases. It shows the pre-deletion record returned by the archive and its absence after the operator reapplies the deletion, with the original receipt intact.

### Reconcile reviewed erasures after a logical restore

Follow the [restore procedure](#backups-restores-and-retention). For an older archive, follow the [supported upgrade procedure](#upgrade-and-rollback) and refresh runtime grants before using the erasure route, which requires schema revision 25 or later and compatible binaries. A successful `/ready` can precede erasure replay. Keep application and worker traffic off the target until reconciliation and verification are complete.

1. Establish the archive checkpoint and fence source writers through cutover. Keep a protected, durable recovery record outside the source database and the archive so it remains available after source loss. Account for all confirmed erasures through the cutoff. For each instruction retain the workspace, authorized `user_id`, record ID, reviewed live revision, original erasure key and evidence of the confirmed source outcome. Resolve gaps or uncertain outcomes with authoritative evidence. Reconcile erasures and intervening operations, including creates, edits and [hold changes](#set-or-release-a-scoped-history-hold), in source order.
2. On the isolated target, send [`POST /v1/memories/{id}/erase`](api.md#erase-a-reviewed-memory) with an admin bearer for the original workspace, the original `Idempotency-Key` and body containing the saved `user_id` and `if_revision`. An exact match with a restored receipt returns `204` and preserves the stored event. If the archive predates the receipt, a matching live revision without an active hold can be erased once. That commit records the recovery principal in a new target audit event. Keep the original source evidence separately. After an ambiguous target response, retry the same request and key.
3. Keep the target isolated on denial, `404 not_found`, conflict or unavailability. Check credential permissions and scope after a denial. Resolve an unexpected absence against the authorized scope, archive boundary and prior changes. Resolve `history_hold` against authorized hold instructions, `revision_conflict` against the reviewed revision and `idempotency_conflict` against the recorded key binding. Replaying a create or edit can assign a different ID or revision on the target. Keep the target isolated if the original guard cannot be established. An approval for a different ID or revision requires a fresh authorized review in that scope and a new key. Recover availability before retrying the original request. Use the erase route for the erasure receipt and event.
4. Verify that scoped current, previous and history reads return `404` and that list and lexical search exclude the target. Check affected evidence lookups and any configured semantic or point-in-time reads. For a shared reference, confirm the target is absent and independently supported siblings still appear. Verify expected records in unaffected scopes and [refresh profiles and caches](#refresh-profiles-before-reopening-traffic) where used. Compare the workspace, user, record ID and reviewed revision of the target `memory.erased` effect with the separately retained source evidence. If the target has [independently held checkpoints](#share-an-anchored-mutation-range-with-an-auditor) that bound a range containing the event, verify the event within that range.
5. Record the verified archive-to-cutover range, safe result statuses and counts before reopening. Keep credentials, keys and memory contents out of the report. This verifies active logical storage on the reconciled target. Older archives and separate copies still follow their own retention and access policies. [Backup erasure qualification](roadmap.md#m6--qualify-backup-erasure-before-shipping-certificates) remains a separate milestone.

### Refresh profiles before reopening traffic

A restored record can supply a [derived profile](api.md#refresh-a-derived-profile) field that disappeared or changed after the archive was taken. Reconcile confirmed writes and deletions on the isolated target first. For affected workspace and user scopes, discard any profile responses still in flight from before cutover. Refresh the requested keys against the reconciled target and replace the application's cached projection for those keys. An older live record can supply a fallback. Drop requested keys that the result omits, and check the returned evidence IDs and revisions against the current scoped records.

Apply the replacement to cached profile data and any cached session context that includes it before serving an affected session. An application can refresh on that session's first request after invalidation. Wait for a successful refresh before attaching profile data, and keep stale projections out of responses while retrying. [Compose profile recovery drill](quality-qa.md#post-backup-profile-reconciliation).

## Reconcile evidence withdrawals after restore

Keep the original scoped approval, including its review token and receipt, in the application's protected recovery state. A backup taken before an [evidence withdrawal](api.md#preview-and-apply-an-evidence-withdrawal) can restore the old evidence and facts without the withdrawal marker. Reconcile withdrawals on the isolated restore before reopening traffic. If the restored scope matches the previously approved revisions and uses the same cursor-signing secret, apply that approval there. If the set or secret differs, obtain a fresh preview and review. Verify that evidence lookup is empty, withdrawn-only facts stay out of recall and independently supported facts still appear. Refresh affected profile keys and discard stale host-side cached results. Manage older backups under the operator's retention policy.

## Preview scoped retention

To inspect a candidate cleanup batch, submit a creation cutoff for one authorized user using the [retention preview](api.md#preview-scoped-retention). Start with an exact source or metadata filter to review a narrower set. The oldest matching live records appear with their current revisions. Select the IDs and revisions to remove and explicitly [apply the reviewed batch](api.md#apply-reviewed-retention) using the same cutoff and filters. Repeat the original call if its outcome is unclear. Review another batch to act on additional eligible records. The application owns any scheduling.

### Reconcile confirmed retention after restoring a backup

A backup taken before a successful [retention batch](api.md#apply-reviewed-retention) can restore the selected records and their retained history. The source can still replay its committed batch, but the older backup lacks that receipt. Sending the same approval to the restored service is a write against the restored state. It can apply if all reviewed revisions still match or fail as a whole if one differs.

Keep the restored service isolated. Use the application's confirmed deletion record, or confirm the exact saved request against the original source under the cutover policy, to establish the workspace, authorized user and deleted IDs. An exact replay can complete an unresolved approval on the source. Use it only while that approval remains authorized. If confirmation is unavailable, resolve the outcome from authoritative change records before admitting traffic.

Reapply only the confirmed IDs through scoped DELETE on the restore. Keep per-ID progress in protected recovery state so an interrupted reconciliation resumes with the same set. Check absence on the current and history routes and in scoped list and search. Check that held records are still live. Per-record reconciliation preserves the original create receipts. The original batch receipt stays with the source unless a later backup already contains it. [Compose retention drill](quality-qa.md#post-backup-retention-reconciliation).

### Resume recurring retention reviews

For each authorized workspace and user, keep the cutoff and exact filters fixed while reviewing a sweep. Before sending an approval, store the workspace binding, selector and exact approved `{id, revision}` set in the application's protected job state. Store the receipt after success. On a lost response or worker restart, replay the saved approval through the same workspace. A receipt confirms that batch even if its records have left later previews.

If a distinct overlapping approval already removed a record, the pending batch returns `404 not_found` as a whole. A changed revision returns `409 revision_conflict` as a whole. Refresh the same preview, review the changed candidates and save any new approval before sending it. A guarded edit can make an older row newly match a filter while the cutoff stays fixed.

Start each sweep at the oldest currently eligible record with `cursor: null`. Follow the [preview cursor](api.md#continue-a-retention-review) to inspect later candidates while leaving deferred records live. Treat `has_more` as a signal that the current read stopped at the limit. Keep the cursor inside the current sweep and start from the head for a new sweep. Older service builds can [review scoped list pages](#review-beyond-a-full-deferred-batch).

An empty preview describes that read. Compute the next scheduled cutoff and preview again from the head, including after an empty sweep. A saved creation-time watermark can skip older records made eligible by a later metadata change. Keep counts and job status in routine logs and keep the pending approval out of those logs. [Runnable retention walkthrough](../examples/plain/README.md#preview-scoped-retention).

### Exclude application-held records

Configure a retention sweep to select an explicit eligible metadata string. For example, a trusted writer can set the metadata field `retention_policy` to `temporary:eligible` only when a record belongs to the temporary class and has no active hold. Use the same exact metadata selector and source in preview and apply. Held records and older records without the label stay outside the sweep. If the application already selects by metadata class, encode the class and eligibility in one positive value, or keep the class selector and inspect hold state at each reviewed revision before approval. Compact preview returns IDs and revisions without metadata.

Set or release a hold with a guarded metadata update that preserves unrelated metadata. Carry forward the complete live evidence array and choose history retention for that edit, as in the example. The edit creates a new live revision, clears any old semantic projection and can change which record supplies a derived profile field. [Revision evidence](api.md#revision-evidence), [bounded history](api.md#bounded-revision-history), [derived profile](api.md#refresh-a-derived-profile).

Have every trusted writer maintain the eligibility label when a class or hold changes. A hold applied after preview changes the revision, so the pending approval conflicts as a whole. Applying the old selection with the held record's fresh revision also conflicts if it fails the eligibility selector. After releasing a hold, start the next sweep at the head so it can reconsider an older record at its original creation time.

This label governs jobs using the selector. Direct delete and other approval paths continue to use their own rules. Keep the app's permission to change hold state and its approval procedure in the trusted backend. [Runnable Node walkthrough](../examples/plain/README.md#keep-application-held-records-out-of-retention).

### Review beyond a full deferred batch

Single-batch preview repeats a full deferred head. If your service predates preview pagination, use the same authorized workspace and user with the [scoped list](api.md#routes). Keep the original cutoff and exact filters fixed. Follow the list cursor for each page, match the inclusive original creation time, exact source and literal top-level metadata string from the selector, and skip records this sweep has deferred. Read and approve the selected current ID and revision pairs, then send them with the original selector through guarded apply. A change after review can invalidate the entire batch. Review fresh revisions and eligibility before approving again.

List walks newest first and returns full live records. Bound both the number of pages you read and the size of each approved batch. If you stop with a cursor, record partial progress. Each page has its own snapshot, so another sweep from the start can catch concurrent changes. Keep full records out of routine logs and persist the exact approved request only in authorized job state for replay. [Runnable Node walkthrough](../examples/plain/README.md#review-retention-past-a-full-batch-of-deferred-records).

## Scoped live-record export

The [Python CLI export](../examples/python/README.md#export-live-memories) uses the public list API and one approved workspace credential and user ID. Its versioned JSON captures up to 100 live memories in one read. Store the export in a private operator-owned directory outside the checkout. Manage its access and expiry separately from live Memory and database backups. Continue to use the [database backup procedure](#backups-restores-and-retention) for recovery.

## Network and observability

The default demo and lexical retrieval path work without provider credentials, outbound application requests or external telemetry. Pulling images and installing packages are explicit preparation steps. The native HTTP listener defaults to `127.0.0.1:8787`. Compose binds inside its application network and publishes only on host loopback. Keep PostgreSQL and the raw Memory port private. For SDK clients beyond loopback, give them an HTTPS endpoint through an operator-controlled reverse proxy. The ingress owns certificate management, access, request size and rate controls, and private operational probes. Review the [security guide](security.md) for proxy and credential boundaries.

Keep the bootstrap bearer in a trusted backend. The service derives its workspace from that bearer. The backend authenticates its users and supplies the authorized `user_id` from trusted application identity for every request. Use that mapping when serving browser users. The demo alias picker is for local synthetic use.

Collect local metrics for request count, status, duration, database pool pressure and readiness state. Use route templates and safe codes, and keep workspace identifiers, memory text and search content out of metric dimensions. Enable optional external destinations only through explicit operator configuration that documents fields, limits and destination. Benchmark locally with a stated dataset, concurrency, hardware and pass criteria before choosing capacity limits or promising performance.
