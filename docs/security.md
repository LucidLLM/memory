# Security and data boundaries

This guide defines Phase 1 requirements for implementation and acceptance. The default target is local or private self-hosting. The operator controls the process, its credentials, PostgreSQL, deployment network and any optional outbound integrations.

## Authentication and authorization

| Boundary | Trusted source | Enforcement |
| --- | --- | --- |
| Service principal | Server-side verification of `Authorization: Bearer …` | Establish the authenticated workspace and credential's configured principal before any storage or data work |
| Workspace | Validated credential's configured workspace | Apply the trusted workspace to every query, mutation, cursor and receipt |
| Withdrawal actor assertion | An optional opaque ID supplied by the trusted host | Store with the first committed receipt for attribution only |
| End-user memory scope | Explicit `user_id` in the HTTP contract, selected by the authorized caller | Validate and apply alongside workspace for every operation, including lookup by opaque memory ID |
| Audit evidence subject | The operator's single `user_id` binding on an `auditor` credential | Require the explicit request subject to match the binding before looking up the scoped event |
| Browser end user | The host application's session and trusted identity mapping | Derive the permitted `user_id` on the BFF and inject a service credential server-side |
| Database administration | Operator permissions and explicit database target | Limit migration and runtime principals to necessary privileges |

A workspace API key grants the holder access across permitted user scopes in that workspace. The integration host must authenticate its end users, map them to the correct `user_id` and prevent user selectors from overriding that mapping. The default bootstrap configures a single workspace and credential. A direct standalone deployment can configure overlapping credentials with a stable principal ID scoped to each workspace. The principal identifies the trusted application and remains separate from the `user_id` asserted by that application. Keep the scope enforcement intact even on a one-workspace installation so future configuration and database fixtures cannot accidentally widen access. [Standalone bearer rotation](operations.md#rotate-the-standalone-api-bearer)

Authenticate each protected request before selecting records. After routing, check the credential's [operation role](api.md#credential-roles) before validating operation inputs, retrieving records or replaying receipts. Accept the workspace only from the verified credential. Treat any workspace field supplied by a caller as an invalid request field when the body contract excludes it. Scope repository methods by trusted workspace and validated user. Apply both constraints inside PostgreSQL queries before returning records, rankings, metadata or counts. Missing and out-of-scope record IDs use the same response. Unknown, malformed or revoked credentials produce a generic authentication response without returning credential material. Scope idempotency receipts, cursor validation and tombstone lookup identically to the underlying operations. Caller-supplied source, creation-time and metadata filters narrow the authorized lexical search. Filter keys and values are excluded from diagnostic logs alongside the query. Opt-in explanations report only the fixed criteria used by that successful scoped search. They omit the query, filter values, scores and storage diagnostics.

For reviewed withdrawal, the credential supplies the stable principal ID. The host supplies the authorized memory subject as `user_id` and may supply a separate `actor` assertion. The service applies workspace, user and role checks independently of that assertion. Use purpose-specific opaque identifiers without personal details, credentials, source content or free-form reasons. Operational logs and withdrawal HTTP responses omit attribution values. The legacy single-bearer configuration uses `legacy` as the principal ID. A receipt committed before schema 12 has no stored attribution. If your host supplies its own registry adapter, use the same opaque principal ID format as the credential file. Schema 12 enforces that format when storing the first withdrawal receipt. [Withdrawal contract](api.md#preview-and-apply-an-evidence-withdrawal)

An `auditor` credential grants one bounded ledger header lookup and receives `403` on every memory operation. The cumulative memory roles receive `403` on the audit route. A lookup uses the credential's workspace, the exact authorized user and one sequence. The header carries the principal ID recorded by the mutation and omits actor assertions and all memory content. Keep these identifiers and hashes in trusted operator systems. [Audit event header](api.md#read-one-audit-event-header)

## Validation and transport

- Enforce exact schemas at the Express edge for body, path, query and supported mutation headers. Bound body bytes, field lengths, list limits, filter counts and metadata before expensive work. Reject unexpected fields where the contract is closed. Return safe contract errors without raw submitted input, SQL diagnostics or stack traces.
- Validate outgoing contract responses in tests and reject malformed upstream envelopes in both SDKs. Preserve permitted additive fields according to the API compatibility rules. Keep SQL parameterized. Pass only reviewed identifiers and bounded inputs to database helpers. Preserve scope predicates during query refactors and schema changes.
- Treat memory content and metadata as user data when rendering or reusing it. Render as text through the frontend and leave action or prompt policy to the host. The default service stores and retrieves explicit text without making model calls.
- Issue opaque API keys from a cryptographically secure random source with enough entropy for bearer use. Verify using an appropriate secret comparison and keep raw credentials out of database records, logs and browser-accessible configuration. Follow the [standalone bearer rotation procedure](operations.md#rotate-the-standalone-api-bearer) to replace a credential. Use a separate secret for cursor integrity.
- Treat cursor signatures as tamper checks. Bind cursors to the workspace, user and normalized list or search parameters defined by the API. If cursors are merely encoded and signed, their embedded fields remain readable. Include only the minimal non-content position fields.
- Use local loopback or a private container network for the raw Memory service. Terminate HTTPS at an operator-controlled ingress for network-exposed SDK traffic. Keep CORS closed until a documented browser integration needs specific origins. Configure proxy trust to match the actual proxy path in any custom Express host. [Express transport security](https://expressjs.com/en/advanced/best-practice-security/) and [proxy trust](https://expressjs.com/en/guide/behind-proxies/).
- Keep client base URLs explicit. Restrict redirects that can send authorization to a different origin and verify TLS for external endpoints. A same-origin demo route uses the BFF's fixed upstream configuration rather than a client-supplied proxy target.

## Secrets, logs and data lifecycle

Previous-version contents use the same workspace and user scope as the live record. Keep them out of logs and retrieval context. Source and revision evidence references are caller-supplied record data. Use opaque identifiers without credentials. Apply the same workspace and user policy as for text and omit reference values from operational logs. The application owns any access policy for the referenced source. Stored references supply no authority and trigger no outbound requests.

The demo context preview rechecks each selected memory through the active host session. It displays only the approved current IDs and literal text after every read succeeds. Keep the selection and assembled preview in the current view. Discard it on identity change, selection change or a selected-record mutation, and require explicit reassembly to check for later changes.

Copy configuration names into checked-in templates with synthetic or empty placeholder values. Inject actual database credentials, service API keys and cursor secrets into only the processes that need them. The demo frontend receives no service credential in JavaScript, Vite public environment values, HTML, browser requests or browser storage. Keep credentials out of examples, Git, package contents, images, diagnostic exports, URLs, exception text and development screenshots. Remove any accidental secret exposure at its source and rotate the affected credential.

Log structured operational fields such as timestamp, route template, bounded request ID, status, safe error code and duration. Omit Authorization, cookies, raw request URLs containing user identifiers, provider credentials, database DSNs, idempotency keys, revision tokens, memory text, search queries, and unreviewed error body details. Scrub proxy and database statement logs too. Keep telemetry local by default. Validate the offline path in an environment with no external egress after dependencies and images are available.

The [scoped export example](../examples/python/README.md#export-live-memories) puts live text and metadata in an operator-owned file. Restrict its directory and file access and apply operator controls to any later copy. Deletion in Memory leaves these separate copies under operator control. The offline verifier checks the file structure and declared user against the operator's expectation. Provenance, current authority and later use remain operator responsibilities.

Use storage encryption and backup access controls appropriate to the deployment. A confirmed deletion clears memory text, metadata, references and semantic embeddings from active storage and search and clears retained snapshots and preserves the minimal tombstone within the scoped system. A creation receipt retains `id` and `created_at` for replay. A consolidation receipt retains reviewed UUIDs, the decision and the resulting survivor revision within the same scope. Approval clears the superseded record and its snapshots. A retention marker retains a scoped digest of the approved ID and revision pairs. It carries no selector or memory contents. Evidence explicitly transferred to the survivor follows that record’s own retention and deletion rules. Backup retention, restoration and deletion reconciliation remain operator responsibilities. Review [self-host operations](operations.md) for restore acceptance and retention documentation.

## Acceptance before wider exposure

| Verification | Evidence |
| --- | --- |
| Authentication rejection and workspace derivation | Missing and invalid keys return the uniform safe response; request fields cannot select the workspace |
| User and workspace isolation | At least two workspaces and two users in database fixtures; all reads, lists, searches, mutations, cursors and receipts remain scoped |
| Runtime input and output bounds | Direct HTTP and SDK tests exercise missing, unexpected, malformed and oversized inputs and verify safe error mapping |
| Durable replay and deletion | Same request replays; changed canonical request under the same key conflicts; concurrent same-key calls converge; delete clears text and live search; receipt replay leaves deletion intact |
| Credential containment | Browser bundle, network and storage inspections; test logs and artifacts examined for injected sentinel secrets |
| Private defaults and failure handling | Loopback or private binding, no provider calls, clean errors when database or migration compatibility is unavailable, and database restart recovery |

Use the project reporting instructions in [SECURITY.md](../SECURITY.md) to report suspected vulnerabilities. Use only synthetic input and test systems you are authorized to access when collecting verification evidence.
