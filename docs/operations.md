# Self-host operations

Phase 1 targets a developer-operated Lucid Nodes Memory service on a private machine or network, backed by PostgreSQL 16 and configured explicitly by its operator. The Phase 1D source and Compose installs use explicit schema migration, a separate runtime database role and private local HTTP operation.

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

1. Use the [service environment settings](../services/memory/README.md). Give each process its own environment and provide secrets through process or container secret injection. `MEMORY_DATABASE_URL` configures PostgreSQL, `MEMORY_WORKSPACE_ID` and `MEMORY_API_KEY` configure the bootstrap workspace and credential, `MEMORY_CURSOR_SECRET` protects cursors, and `MEMORY_PORT` selects the service port. Use a loopback bind by default and keep database connection details out of browser and public SDK settings. The initial bootstrap configures one workspace and one credential.
2. Create or select the intended database and schema. Verify the database identity and privileges before any write. A local Compose configuration should use a named database volume and keep the PostgreSQL port unpublished by default. Use `pg_isready` to confirm database socket readiness and run the Memory migration separately. See [Compose startup order](https://docs.docker.com/compose/how-tos/startup-order/).
3. Run database status, inspect the available migrations, take a backup for an existing database, and apply migrations with the migration identity. Record the source and target schema revisions. Keep startup and package imports free of implicit migrations.
4. Configure workspace API credentials, start the service with the runtime database identity, and check HTTP readiness. The process validates its configuration before serving requests and checks that the database schema is in the supported range. Bind client applications only to an explicitly configured API base URL.
5. Run the synthetic smoke sequence with a disposable workspace and generated key. Verify create, read, search, same-key replay and delete. Restart the service against the same volume. Recheck readiness, stored state and scope isolation. Start the demo independently when desired.

After building from the repository root, use the explicit status, migration and startup commands.

```sh
npm run db:status
npm run db:migrate
npm run service:start
```

Migration is an explicit administrative action. The migrator serializes attempts with a PostgreSQL transaction-scoped advisory lock and records the SQL checksum in the same transaction as the schema change. If the ledger is incompatible or permissions are missing, readiness returns 503 and database status exits nonzero. Liveness remains available for diagnosis.

### Local Compose install

Use Docker Engine with the Compose plugin. From the repository root, create a private copy of the [environment template](../.env.compose.example) using `umask 077` and fill the five blank values with separate values from `openssl rand -hex 32`. Save it as `.env.compose`, an ignored path. Use a stable workspace ID and choose a free loopback port. PostgreSQL URLs are constructed from the hex passwords, which need no percent-encoding. Operators with permission to inspect containers can read their own process settings. Keep the environment file and Docker access restricted.

```sh
docker compose --env-file .env.compose build service
docker compose --env-file .env.compose up -d --wait db
docker compose --env-file .env.compose exec -T db psql -X -U postgres -d memory \
  -v ON_ERROR_STOP=1 < ops/postgres/bootstrap.sql
docker compose --env-file .env.compose run --rm --no-deps migrate
docker compose --env-file .env.compose exec -T db psql -X -U postgres -d memory \
  -v ON_ERROR_STOP=1 < ops/postgres/grant-runtime.sql
docker compose --env-file .env.compose up -d --no-build --wait service
curl --fail http://127.0.0.1:8787/ready
```

The pinned Node 24 image builds the Memory service from the locked npm graph and runs as an unprivileged user. The pinned PostgreSQL 16 image initializes a named volume without a published database port. The application publishes on `127.0.0.1` only. A service started before migration stays live and returns 503 for readiness. Run the role bootstrap once for a freshly initialized volume. The separate grant command can be repeated after migration. Changing the environment file alone leaves existing PostgreSQL passwords in place. Rotate existing database identities with PostgreSQL administration before recreating clients with the new settings.

### Upgrade and rollback

Build the new image and retain the previous verified image or exact source revision. Confirm the new image supports a forward migration from the current schema. Stop writes and take a checksummed backup before migration. Inspect the ledger with `docker compose --env-file .env.compose run --rm --no-deps migrate status`. Apply migrations and runtime grants, start the service and check readiness using the local install commands. Verify a scoped read, search and create replay before reopening traffic.

The current service requires schema revision 4 for readiness. Checksummed revision 1 through 3 ledgers report `unmigrated` and can move forward through explicit migrations. Revisions 2 through 4 add nullable columns and enforce new-write constraints without scanning existing rows. Revision 3 preserves the initial edit token for older live records through their stable IDs.

For rollback to a binary that requires an earlier schema, restore the pre-upgrade backup to a separate database and start that binary against the restored target. Verify readiness, scoped reads, search and replay. Reconcile writes and deletions made after the backup before returning traffic. Keep the upgraded database intact during the drill. `docker compose --env-file .env.compose down` stops the stack and preserves the named volume. See [backup and restore commands](#backups-restores-and-retention) and [measured pilot recovery](commercial-readiness.md#recovery-and-workload).

## Health, failures and shutdown

| Signal | Meaning | Operator check |
| --- | --- | --- |
| `GET /health` | Process can serve a bounded local HTTP probe | Process logs, listen address and supervisor state |
| `GET /ready` | Configuration and compatible PostgreSQL schema allow API traffic, with `503` when unavailable | Database network and credentials, schema compatibility and runtime permissions |
| Scoped synthetic smoke | An authorized caller can exercise persistence and search | Verified workspace identity, committed writes, lexical search and cleanup |
| Durable mutation replay | A repeated request key resolves using its recorded outcome | Preserve the original request, scope and key and validate the documented receipt response |
| External-provider acceptance | A configured optional feature works against an actual provider | Explicit opt-in, access and measured latency, errors and quotas |

Use bounded readiness probe timeouts and generic response data. Keep the service unavailable for traffic until compatible storage is ready. Record a safe failure code and request ID in logs, with sensitive details filtered. Use a bounded database pool, timeouts for connection and statements, and controlled error mapping for transient resource exhaustion. On shutdown, stop accepting requests, allow bounded in-flight transactions to finish, terminate or roll back timed-out work, and close the pool. Preserve the original request key when the client is unsure whether a transaction committed.

| Symptom | First investigation |
| --- | --- |
| Process runs and readiness is failing | Check the configured database target, credentials and expected migration range in a trusted terminal |
| Service returns an authentication or authorization error | Check the server-side credential record, revocation, expiry if configured and allowed workspace, then verify the host's chosen user scope |
| A write timed out after submission | Use the authorized SDK retry path with the same method, scope, payload and key within the supported window |
| Search is unexpectedly empty | Confirm workspace and user scope, indexing transaction completion, applied filters and the documented search mode |
| Database pool is saturated | Review bounded pool size, query timings, connection logs and PostgreSQL activity while keeping user text out of telemetry |
| A migration failed | Preserve the failing state for diagnosis, stop rollout and inspect migration history and backup before any recovery action |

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
docker compose -p memory-restore --env-file .env.restore up -d --wait db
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

Define retention with the release contract. Address live records, indexes, derived or imported data, mutation receipts, logs and backup copies separately. A successful deletion clears content, metadata, any source reference, the stored edit token and any retained predecessor, removes the record from retrieval, and retains a minimal tombstone. An earlier creation can still have a minimal mutation receipt containing `id` and `created_at`. A replay returns the recorded receipt without creating the memory again. Phase 1 retains receipts and tombstones for the life of the database. An explicitly retained predecessor stays in live scoped storage until the next accepted edit replaces or clears it, or deletion clears it. Backups can contain a predecessor cleared after the backup. Reconcile that data before service and expire backup copies according to operator policy. Document backup expiry and any later replay window or purge policy before enabling it. If restoring an older backup restores deleted data, reconcile deletions before returning traffic. Tie public claims about deletion, retention, availability or recovery to the verified deployment behavior and operator policy.

## Scoped live-record export

The [Python CLI export](../examples/python/README.md#export-live-memories) uses the public list API and one approved workspace credential and user ID. Its versioned JSON captures up to 100 live memories in one read. Store the export in a private operator-owned directory outside the checkout. Manage its access and expiry separately from live Memory and database backups. Continue to use the [database backup procedure](#backups-restores-and-retention) for recovery.

## Network and observability

The default demo and lexical retrieval path work without provider credentials, outbound application requests or external telemetry. Pulling images and installing packages are explicit preparation steps. For externally reachable deployments, configure a trusted reverse proxy with HTTPS, request size and rate controls and appropriate authentication. Keep PostgreSQL and the raw service port private. Limit proxy trust to known infrastructure and keep operational probes behind the intended boundary. Review [security](security.md) before changing the network profile.

Collect local metrics for request count, status, duration, database pool pressure and readiness state. Use route templates and safe codes, and keep workspace identifiers, memory text and search content out of metric dimensions. Enable optional external destinations only through explicit operator configuration that documents fields, limits and destination. Benchmark locally with a stated dataset, concurrency, hardware and pass criteria before choosing capacity limits or promising performance.
