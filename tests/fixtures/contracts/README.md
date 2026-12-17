# Shared protocol fixtures

TypeScript and Python run the same reviewed JSON requests and expected responses through their public HTTP SDK paths. Start with a manifest of case IDs, method, path and query, required headers, body, response status and body, and expected result or typed error. Use fake keys and fixed UUIDs, timestamps and cursors. Service integration tests can reuse the fixed inputs while asserting their own generated identities.

Cover health and readiness, add with a caller key, list and pagination, search, get, patch presence and full metadata replacement, deletion with an empty body, typed errors and unknown errors. Include wrong-scope denial, same-key replay, changed payload conflict, malformed responses and unknown additive response fields. Validate syntax against generated contracts where the relevant representations are modelled.

This directory contains the fixture design. The first planned fixture set lands with the runtime contracts and the slice that consumes them. See [contract workflow](../../../docs/contracts.md) and [verification](../../../docs/testing.md).

[Phase 1A vectors](phase-1a.json) exercise the runtime and generated schemas. Vectors marked `runtimeOnly` cover rules such as UTF-8, safe integers and whitespace that the generated schema documents as service constraints.

[Phase 1B SDK wire vectors](sdk-http.json) specify public method inputs, transmitted HTTP requests and safe response outcomes. Both SDK unit suites read the same fixture.

[Assistant payloads](assistant.json) use named schema vectors and request/receipt pairs. A pair can fail even when each payload is individually valid. Both SDKs exercise the resolution and apply vectors, including receipt matching and rejection of invalid guards. The service tests use the [apply vectors](../../../docs/contracts.md#assistant-payloads) for HTTP validation and substitute current review deadlines and live guards for successful changes.
