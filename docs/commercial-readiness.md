# Self-hosted preview evidence

This page records historical recovery observations for the self-hosted preview. See [operations](operations.md) for current installation and backup procedures.

## Recovery and workload

- Built the earlier schema 1 service from the earlier Phase 1D source. On PostgreSQL 16.16, it wrote and read scoped synthetic records and recorded a create receipt for a deleted record. With the service stopped, the pre-upgrade archive took 0.35 seconds and occupied 7,706 bytes.
- Ran the explicit schema 1 to 4 upgrade and grants using dev13. Migration, startup and scoped verification took 5.94 seconds, measured after the candidate image build and initial status check. Live IDs, timestamps, text, metadata and replay receipts survived. The tombstone remained absent from reads and search.
- Restored the verified schema 1 backup under the migration role into a separate fresh project with independent credentials. The original Phase 1D image became ready and passed the same scoped checks in 8.63 seconds, measured from fresh database startup through verification. A synthetic post-backup write appeared only on the upgraded service. The dev13 cumulative gate also restored a separate schema 4 fixture in 9.8 seconds.
- Measured a loopback HTTP workload against the upgraded Compose service on a Linux x86-64 host with 4 vCPUs and 7,941 MiB RAM. Seeded 400 synthetic rows across four user scopes. After 20 warm-up requests, four workers completed 80 scoped reads and 80 searches with zero errors. With a fresh HTTP connection per request, the run took 0.538 seconds at 297.2 requests per second. Nearest-rank p50 was 12.30 ms and p95 was 20.78 ms. These observations describe this single local fixture and connection pattern.

## Image and notice verification

Review the selected image versions, dependency advisories, and license and notice materials for each proposed distribution. See [release verification](releasing.md) and [operations](operations.md) for the current procedures.
