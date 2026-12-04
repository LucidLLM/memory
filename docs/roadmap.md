# Product roadmap

The product goal is to make the major publicly advertised Mem0 Custom software capabilities available to developers who can run their own infrastructure, with Memory's own contracts and release process. The purpose of Phase 1 is to establish the self-hosting and integration path on which the rest of the product can build.

## Coverage against publicly listed capabilities

The benchmark is Mem0's public Memory pricing page, checked on 26 November 2026. The table maps public descriptions to independent proposed implementation areas. Entitlements and terms for a privately negotiated contract require separate evidence. [Mem0 Memory pricing](https://mem0.ai/pricing)

| Public area | Memory target | Delivery evidence |
| --- | --- | --- |
| Memory add and retrieval | Explicit storage, search and editing in Phase 1, semantic retrieval and provenance in Phase 2 | SDK parity, real PostgreSQL restart, repeatable comparisons on approved datasets |
| On-premises deployment | Self-hosted verified release in Phase 1D. Upgrade, restore and restricted networking exercises from early releases onward. | Installation and bootstrap without a hosted account, restore on a fresh database, exact release artifacts |
| User profiles | Scoped, versioned projections with source attribution and reconciliation in Phase 3 | Every profile field resolves to supporting memory IDs and stable policy versions |
| Graph memory | Scoped entities and relations with supporting records and expiry policy in Phase 3 | Evaluate entity linkage, retrieval impact, access denial and cascading changes |
| Dream memory consolidation | Scheduled or explicit proposal generation, review and reversible application in Phase 3 | Auditable merge, run recovery and demonstrated reversal |
| Advanced analytics | Content-safe operational and quality reporting after initial metrics in Phase 4 | Latency and failure views with bounded dimensions and quality reports |
| SSO and audit logs | OIDC-backed operator or application roles and durable, scoped audit records in Phase 4 | Login, logout, revocation, exposure and permission test matrix |
| Custom integrations | Public SDKs first, then adapters, versioned events and webhooks | Consumer examples and measured acceptance per integration |
| Limits set to deployment | Operator-configurable limits and published capacity results | Controlled benchmark results for named hardware, datasets and workloads |
| Slack support and commercial SLA | Separately contracted operational services if introduced | Support and uptime commitments belong to an explicit offer |

## Memory-specific direction

An operator should be able to inspect what was stored, why the system returned it, which source and policy produced it, and how an authorized correction changed downstream context. That requires explicit evidence, replay and review paths before scaling background autonomy. Each later milestone should make at least one of those workflows observable in the full demo.

Evaluate semantic recall and ranking with reproducible datasets, reported quality metrics, latency percentiles, index freshness and estimated provider costs. Split comparisons by retrieval mode and workload. Keep deterministic, provider-free acceptance as a baseline. Report hosted and local model results only after separately running each. These checks are the basis for claims about speed and cost.

The [E08 lexical evaluation](testing.md#e08-lexical-retrieval-evaluation) provides the first synthetic provider-free baseline, with ordered match checks and separately reported expected-empty and paraphrase cases.

## Delivery order

1. Prove the installable service and both SDKs in a real developer integration.
2. Add source references and revision history, then optional embedding and extraction providers under explicit policy.
3. Add profile and graph projections using the evidence layer. Start consolidation with durable proposals and explicit approval, before scheduling.
4. Expand operational governance, integrations and deployment acceptance with documented permissions, data lifecycle and measurable operating behavior.

