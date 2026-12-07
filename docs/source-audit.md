# Architecture and source provenance

Memory's versioned HTTP API, TypeScript SDK, Python SDK and self-hosted service are described in [architecture](architecture.md), [contracts](contracts.md) and [development](development.md). The checked-in contract definitions and tests are the reference for supported behavior.

Use the locked dependencies and the [third-party notice inventory](../notices/THIRD_PARTY_NOTICES.md) when reviewing a source or package change. Record the upstream source, version and license for incorporated third-party work. Preserve applicable copyright and license notices in every affected distribution. The [release workflow](releasing.md) explains how to verify the packaged files and notices.

## Schema 10 source snapshot

The dev16 snapshot incorporates the runtime, SDKs, migrations, examples, and verification from LucidNodes Memory source commit `41aec996834a413860083bd537d631dc542a11a1`. The previous snapshot in this repository is `76b82fb5abeff53acb0bacc6e952f87cd98d39db`. This release retains the existing project NOTICE and archive checks, and uses its own npm and Python versions and verification run. See the [changelog](../CHANGELOG.md) for the six feature areas and the [release guide](releasing.md) for package verification.
