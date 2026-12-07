# Product roadmap

## Available in the preview

Memory provides a private self-hosted HTTP v1 service with TypeScript and Python SDKs. Callers explicitly save text and can supply a source reference. PostgreSQL provides scoped lexical search, guarded edits with an optional previous version, internal content-free tombstones, and durable create receipts. Operators can migrate, back up and restore the database using the [operations guide](operations.md). See the [supported profile](commercial-readiness.md#supported-operator-profile) and [limits](limitations.md) for deployment and integration boundaries.

The campaign source branch also exposes a [live evidence-linked profile](api.md#refresh-a-derived-profile) for explicitly structured attributes and [reviewable exact-duplicate consolidation](api.md#preview-exact-duplicate-consolidation).

## Proposed work

| Priority | Goal | Evidence to earn before calling it available |
| --- | --- | --- |
| Release and first-run support | Verify maintained upgrade paths, improve setup diagnostics and record which releases receive fixes | Clean installs in off-workspace SDK consumers, measured recovery, and a verified maintainer contact |
| Retrieval and extraction | Evaluate the opt-in exact semantic retrieval slice with real local models and add extraction while preserving provider-free lexical search | Repeatable evaluation datasets, scoped retrieval, latency and failure measurements, and documented provider data handling |
| Integrations | Add adapters and versioned event delivery when a real consumer needs them | An installed consumer example and tests for retry, ordering and scoped delivery |
| Profiles, graph and consolidation | Evaluate model-derived attributes and broader consolidation candidates with operator review | Explainable source links, permissions tests and a reversible update path |
| Operational governance | Assess additional auth roles, SSO, content-safe audit records and broader deployment profiles | Permissions and revocation tests, a documented data lifecycle, and measurements on the intended deployment |

These are priorities for evaluation. Delivery order depends on operator and contributor feedback and the evidence each change earns. Use the [E08 lexical evaluation](testing.md#e08-lexical-retrieval-evaluation) as the provider-free search baseline.
