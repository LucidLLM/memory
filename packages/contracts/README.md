# @lucidnodes/memory-contracts

The package exports the v1 `schemas`, `operations`, `limits` and `errorCodes`, with inferred request and response types. The original scaffold exports remain available. The schemas and operation registry drive generation of the [protocol references](../../docs/schemas/README.md). See [workspace verification](../../docs/development.md#install-and-build).

The package owns TypeScript runtime validators, wire types and generation inputs for the Memory API.

## Owns

- The operation registry and status-dependent request and response shapes.
- Typed runtime validators for bodies, path and query parameters, cursors as opaque strings, JSON values, and stable wire errors. The server validates cursor ownership separately.
- Public wire types in snake_case and generated [language-neutral schemas](../../docs/schemas/README.md). Preserve field presence, distinguish null from omission, and surface parse errors at stable paths.
- Stable operation IDs and metadata needed to build the OpenAPI 3.1 description and reusable JSON Schema 2020-12 references. Maintain deterministic generation and non-mutating drift checks.

This package provides data and validation, with zero service startup, credentials, environment reads, transport, database or application ownership. Its dependency boundary stays compatible with browser consumers. Keep file-system generation code out of the public runtime entry.

The server, Node and browser transports can reuse these validators at their boundaries. The Python SDK uses the generated schema and [shared conformance vectors](../../docs/contracts.md) as development inputs.

## Package release

Expose one typed ESM runtime entry at the package root and explicitly include generated declaration files with the release. Keep generators and internal module paths private unless a downstream use case requires a supported export. Verify runtime imports from the packed archive and run the generated artifact check before packaging. See [Memory v1 contracts](../../docs/contracts.md) for versioning and change workflow.
