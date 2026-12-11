# Monitor PostgreSQL readiness outside memory requests

The standalone Memory host validates PostgreSQL at startup and refreshes that result in the background. HTTP `GET /ready` and each protected memory operation read the same in-process admission state. `GET /health` remains a process liveness check. This decision applies to the migration ledger and table shape required by the running HTTP v1 service.

## Why

At the v1.1.1 benchmark baseline, a healthy validation ran eight SQL statements covering the engine, migration checksums, role grants, writable transaction mode and expected table columns. The previous gate ran all eight for each protected operation. Those queries competed for pool slots with operational SQL under concurrent load. The [concurrency benchmark](../testing.md#concurrent-readiness-benchmark) measures PostgreSQL queries, pool acquisition and request latency with a controlled workload.

## Lifecycle

The host starts with admission closed. A successful full validation opens it. A background tick runs every five seconds, with at most one probe active. A success expires ten seconds after its probe started, including when a later probe is delayed or still running. A failed validation closes the gate when it finishes. Scheduled probes resume admission after a fresh success.

A request that encounters a database connection failure, denied database privilege, read-only transaction or missing schema object returns a correlated `503 unavailable` and immediately invalidates the cached result. Loss of an idle pool connection also invalidates the result. Lock, pool checkout and driver query wait timeouts return `503` for the affected operation and preserve the current admission state. A probe that began before an invalidation cannot reopen the gate. Operations that already passed admission finish through the existing database and request paths.

Shutdown closes admission and clears the refresh timer before draining in-flight HTTP work. The host waits for the current probe before ending the pool, within its existing shutdown deadlines. The operator's `db:status` command still validates directly and reports why the database cannot serve traffic.

Embedded hosts can construct a monitor for their pool, pass it to the app, then start and stop it explicitly. Existing embedders that omit the option retain their original on-demand validation. See the [server integration sequence](../../packages/server/README.md#host-integration-sequence).
