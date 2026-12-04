# Release and distribution

Use this workflow when the implementation produces release candidates. A source checkout, a CI artifact, a published package and a running deployment have separate acceptance steps. Phase 1D produces a verified self-host source build and seven SDK artifacts. Confirm registry namespace and distribution metadata before publication. The starter uses the [Apache-2.0 license](../LICENSE).

## Version boundaries

| Surface | Release unit | Compatibility evidence |
| --- | --- | --- |
| npm SDK | Coordinated release of contracts, core, server, client and React | Exact internal dependencies resolve from published names and each public entry works from its tarball |
| Python SDK | Independently versioned wheel and source distribution | Both artifacts build and install in isolation and pass the shared wire tests |
| Memory HTTP service | Versioned host build and container image when published | Published supported HTTP contract and database schema range with verification on a clean and previously used database |
| Wire contract | Versioned route prefix, current HTTP contract and shared fixtures | Enumerated compatible changes, breaking changes and deprecation policy |
| PostgreSQL migrations | Ordered, checked-in migration revisions | Fresh and upgrade paths pass on PostgreSQL 16 and readiness rejects incompatible revisions |
| Demo and examples | Runnable integrations at the recorded source revision | Build and exercise scoped, local operations through the corresponding SDKs without provider credentials |

Use coordinated npm versions and exact internal dependencies for the five package distribution. Package manifests record their compatibility targets. The Python package can release independently against a compatible API. An SDK bump is independent of the API prefix and schema migration sequence. Record their tested combinations in release metadata. Keep the demo private in the npm workspace and run its tests against the same built SDK set as the examples.

## Candidate flow

1. Select a clean source revision. Record the commit, Node, npm, Python and PostgreSQL versions, supported install paths and compatibility changes. Complete [changelog](../CHANGELOG.md) entries for observable changes, migration and any operator actions.
2. Run the [development checks](development.md) on the same revision. The source workflow verifies locked install, SDK builds, contract snapshots, documentation, notice drift, examples, demo unit tests and candidate packaging. Separate CI jobs run the real browser and disposable PostgreSQL integration and startup gates. Require every applicable job to pass.
3. Generate all package artifacts into an unpublished staging location. Once packaging and verification succeed, assemble the complete versioned artifact set with its manifest and checksums. If the version directory already exists, preserve identical bytes or prepare a new candidate version for changed bytes. Keep previous releases available and record any rollback constraints.
4. Run the isolated consumer checks below. Record the exact artifact checksums, build job and commit. Verify that checksum files cover every shipped artifact and that the intended file inventory, dependency disclosures and license metadata are present.
5. Verify the upgrade and operator path. Use a fresh database and an isolated copy from the previous supported revision when one exists. Execute explicit schema status and migration commands. Verify probes, smoke flows, persistence, replay, failure handling, shutdown and a restore drill. Keep deployment acceptance separate from source or package checks.
6. Confirm the approved release version, public license, third-party compliance and registry ownership. Registry upload, release tag, public release metadata, signing, deployment and cross-repository sync each occur only in the authorized scope. Record publication or deployment outcomes separately from CI artifacts.

## Prerelease verification

Run `bash scripts/autodev-verify 1D` at the repository root. Run `bash scripts/autodev-verify E12` for cumulative verification, including the guarded previous-text draft flow. It reruns the workspace, PostgreSQL, installed SDK, example and browser gates before starting isolated Compose install and restore checks. It stages exactly five npm tarballs, one Python wheel and one Python sdist under ignored `dist/autodev-release/`. It prints SHA-256 checksums and leaves the checksum manifest for GitHub's separate upload staging. Before a new run it moves a recognized earlier archive set to `dist/autodev-previous-*/`. Unexpected files or changed checksums require inspection before retrying.

The service uses PostgreSQL 16 and requires schema revision 4 for readiness. Use explicit migrations for earlier compatible schemas. Build from the exact checkout and review the prepared packages before distribution.

## Candidate package set

| Surface | Candidate target |
| --- | --- |
| Coordinated npm packages | `0.1.0-dev.13`, Node.js 24, React 18 for the optional React integration |
| Python wheel and source distribution | `0.1.0.dev13`, Python 3.12 |
| Self-hosted service | Source-built Node.js 24 service and PostgreSQL 16, HTTP v1, schema revision 4 for readiness |

Explicit forward migrations accept checksummed schema revision 1, 2 or 3 ledgers. See the [operations guide](operations.md#local-compose-install) for backup and rollback requirements. The [self-hosted preview evidence](commercial-readiness.md) describes historical verification.

## npm artifacts

The release verifier builds the coordinated five `.tgz` archives from the locked workspace, validates their package inventories and installs those exact archives in clean consumers. Use a package file allowlist. Candidate inspection covers `package.json` metadata, `exports`, TypeScript declarations, compiled modules, essential docs, the approved license text and applicable dependency notices. Exclude environment files, test databases, logs, ignored local data, unrelated applications and workspace-only paths. Keep demo-only and database dependencies outside browser-facing entry dependency graphs. Verify consumed internal dependency ranges match the packed release.

In a fresh consumer directory outside the source checkout, install the required candidate tarballs through their normal public package names. Install React peer dependencies at the declared supported versions. Check Node 24 ESM and TypeScript imports. Build a browser consumer and check that server-only code and Node or PostgreSQL dependencies are absent from the browser bundle. Exercise real HTTP calls using the candidate client and no source workspace symlinks, npm link, relative internal paths or editor ambient resolution. Repeat with the normal registry install after authorized publication to catch publication and metadata failures.

## Python artifacts

The release verifier builds an sdist and a wheel using the locked uv backend. It checks both file inventories for modules, the type marker and approved license and dependency notices. Use a fresh Python 3.12 virtual environment outside the checkout for wheel installation and import. Build and install the sdist in a separate fresh environment. Run the installed package's quickstart against the same credential-free local fixture service as the npm candidate. Ensure that the imports resolve to the installed distributions. The sdist source must include the inputs needed to build a wheel without downloading repository source or relying on an editable install. [Python packaging flow](https://packaging.python.org/en/latest/flow/) and [uv build constraints](https://docs.astral.sh/uv/concepts/projects/build/).

## CI provenance and reporting

Upload successful CI candidates and checksum files using the full source commit in the artifact name. Missing expected artifacts fail the workflow. Use read-only source permissions for ordinary PR jobs, pin reviewed actions to complete commit SHAs, and keep release permissions in a separate authorized job. External provider keys, registry credentials and existing customer databases are outside regular test jobs. [GitHub Actions secure use reference](https://docs.github.com/en/actions/reference/security/secure-use).

Maintain the owned source snapshot manifest when introduced. Record revision, dirty status where relevant and source file hashes. Verify provenance using the intended distribution channels and policy. Checksums detect byte changes against a known reference. Signature and attestation verification establish other properties and must be described and performed explicitly if the release requires them. Pin a build to its source and dependency resolution. Claim reproducible bytes only after independent rebuilds establish that property.

The release record includes the source commit and CI run, SDK versions and archive hashes, supported wire and schema targets, service build and image identifiers if shipped, migration or restore risks, and any validation that could not run. Follow [operations](operations.md) for live service rollout and recovery, and [third-party notices](../THIRD_PARTY_NOTICES.md) for dependency artifact checks.
