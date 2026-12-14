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

After changing `package-lock.json`, `packages/python/uv.lock`, or `packages/python/pyproject.toml`, run `npm run generate:notices` and `npm run check:notices` from the repository root. Review the generated notice changes before selecting the clean candidate revision for builds and E12. The notice inventory records the input checksums, so version-only updates require this step too.

1. Select a clean source revision. Record the commit, Node, npm, Python and PostgreSQL versions, supported install paths and compatibility changes. Complete [changelog](../CHANGELOG.md) entries for observable changes, migration and any operator actions.
2. Run the [development checks](development.md) on the same revision. The source workflow verifies locked install, SDK builds, contract snapshots, documentation, notice drift, examples, demo unit tests and candidate packaging. Separate CI jobs run the real browser and disposable PostgreSQL integration and startup gates. Require every applicable job to pass.
3. Generate all package artifacts into an unpublished staging location. Once packaging and verification succeed, assemble the complete versioned artifact set with its manifest and checksums. If the version directory already exists, preserve identical bytes or prepare a new candidate version for changed bytes. Keep previous releases available and record any rollback constraints.
4. Run the isolated consumer checks below. Record the exact artifact checksums, build job and commit. Verify that checksum files cover every shipped artifact and that the intended file inventory, dependency disclosures and license metadata are present.
5. Verify the upgrade and operator path. Use a fresh database and an isolated copy from the previous supported revision when one exists. Execute explicit schema status and migration commands. Verify probes, smoke flows, persistence, replay, failure handling, shutdown and a restore drill. Keep deployment acceptance separate from source or package checks.
6. Confirm the approved release version, public license, third-party compliance and registry ownership. Registry upload, release tag, public release metadata, signing, deployment and cross-repository sync each occur only in the authorized scope. Record publication or deployment outcomes separately from CI artifacts.

## Prerelease verification

Run `bash scripts/autodev-verify 1D` at the repository root. Run `bash scripts/autodev-verify E12` for cumulative verification, including the guarded previous-text draft flow. It reruns the workspace, PostgreSQL, installed SDK, example and browser gates before starting isolated Compose install and restore checks. It stages exactly five npm tarballs, one Python wheel and one Python sdist under ignored `dist/autodev-release/`. It prints SHA-256 checksums and leaves the checksum manifest for GitHub's separate upload staging. Before a new run it moves a recognized earlier archive set to `dist/autodev-previous-*/`. Unexpected files or changed checksums require inspection before retrying.

The verification workflow retests marked pushes to `main` or the subscription campaign branch. The default-branch publisher checks the exact run and the archive hashes before creating a commit-specific private GitHub prerelease. This source uses PostgreSQL 16 and requires schema revision 26 for readiness. Use the [explicit upgrade and rollback procedure](operations.md#upgrade-and-rollback) for an existing installation.

The automated publisher runs only for private repositories. It checks live repository visibility before creating a tag or draft and again immediately before publishing the draft. Published prereleases follow repository visibility, so review any existing prereleases before making the repository public.

### Release rehearsal handoff

Use a clean checkout of the proposed release commit. From that checkout, a second contributor can repeat the local rehearsal on Linux with the [pinned development tools](development.md#install-and-build), a local Docker Compose daemon and Chrome or Chromium.

```sh
git status --short
git rev-parse HEAD
```

When the status output is empty and the SHA matches the proposed release, run E12 from the checkout root and verify the staged archives.

```sh
bash scripts/autodev-verify E12 && (cd dist/autodev-release && sha256sum -c ../.autodev-release.sha256)
```

Retain the commit, tool versions, full verifier output and exit status, and seven archive checksums. The [Compose results](testing.md#compose-and-release-checks) should show scoped reads, search and original receipt replay after restart and restore on disposable PostgreSQL 16. They should also show that the injected restore failure leaves the target schema absent and that the same backup restores successfully on retry. Record the earlier-image restore result separately for any supported upgrade path the candidate changes. Link the evidence and any pending checks in the release handoff. Keep rehearsal archives private. If archive bytes differ from a published version, prepare a new version under the [candidate flow](#candidate-flow).

## GitHub stable releases

For 1.2.0, the release set is tagged source, five npm tarballs, a Python wheel, a Python source distribution, `SHA256SUMS`, and a separate SDK SBOM bundle. Follow the [SDK installation and verification instructions](getting-started.md#install-candidate-packages). Install the service from source or through the source-built Compose stack. Existing operators should use the [upgrade and rollback procedure](operations.md#upgrade-and-rollback) to move from schema 11 to schema 26. The [release maintenance policy](../SECURITY.md#release-maintenance) describes which fixes each release line receives.

For an authorized GitHub release, run E12 on the exact release commit and retain the seven archives, checksums and verification log. Attach the verified archives, `SHA256SUMS`, and SDK SBOM bundle to a draft. Verify the tag and downloaded hashes before publishing. Keep existing release tags and bytes intact. The automated prerelease publisher continues to handle private candidates.

## Verify 1.1.1

The [v1.1.1 release](https://github.com/LucidLLM/memory/releases/tag/v1.1.1) keeps HTTP v1 and PostgreSQL schema revision 11. Use its [tagged upgrade and rollback procedure](https://github.com/LucidLLM/memory/blob/v1.1.1/docs/operations.md#upgrade-and-rollback) when operating that version.

1. Verify the signed Node.js 24.24.0 source and Linux amd64 binary, including the Zstandard 1.6.0 fix. Compare the final service image’s Node executable hash to the authenticated distribution. [Node release](https://github.com/nodejs/node/releases/tag/v24.24.0)
2. Verify the archive and executable hashes of the pinned native pnpm 12.28.0 builder. Check that the derived lock still matches the root npm lockfile, the offline build uses the frozen graph, and the assembled service reports the expected runtime package inventory. Record the builder and image identities alongside the exact candidate, and record the host npm version used by the E12 SDK checks separately. [pnpm release](https://github.com/pnpm/pnpm/releases/tag/v12.28.0)
3. Run E12 on the resulting candidate and retain its verification log. Generate and validate a [separate SBOM for each verified SDK archive](#local-dependency-evidence), with their archive and SBOM digests in the evidence manifest.

### Refresh the container build lock

The container lock in [`ops/pnpm-lock.yaml`](../ops/pnpm-lock.yaml) is derived from the root npm lockfile. After updating `package-lock.json` or the workspace manifests, regenerate the container lock from a scratch copy with the intended tracked manifests. Use the authenticated native pnpm version pinned in the [Dockerfile](../ops/Memory.Dockerfile). Set `MEMORY_NATIVE_PNPM` to the absolute path of that executable. Run from the repository root in Bash on Linux amd64.

```bash
set -euo pipefail
: "${MEMORY_NATIVE_PNPM:?Set the absolute path to the verified native pnpm executable}"
npm ci --include=dev --ignore-scripts --no-audit --no-fund
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
git ls-files -z -- package.json package-lock.json ':(glob)**/package.json' |
  xargs -0 -r cp --parents --target-directory="$scratch" --
cp ops/pnpm-workspace.yaml "$scratch/pnpm-workspace.yaml"
(cd "$scratch" && CI=true XDG_CACHE_HOME="$scratch/cache" \
  "$MEMORY_NATIVE_PNPM" import --registry https://registry.npmjs.org/)
node ops/check-pnpm-lock.mjs "$scratch" pnpm-lock.yaml
cp "$scratch/pnpm-lock.yaml" ops/pnpm-lock.yaml
{
  sha256sum package-lock.json
  (cd ops && sha256sum pnpm-lock.yaml pnpm-workspace.yaml)
} > ops/pnpm-lock.sha256
```

The lock check compares each workspace dependency's requested specifier and resolved local link with the npm lockfile. If a specifier differs, regenerate the projection from the updated manifests and npm lockfile. Review the lock changes and refresh the dependency notices as described in the [candidate flow](#candidate-flow). Run the clean Compose build and E12 before approving the new release inputs.

## Earlier dev16 candidate

The LucidLLM dev16 private preview uses npm `0.1.0-dev.16`, Python `0.1.0.dev16`, HTTP v1 and PostgreSQL schema 10. It incorporates the dev15 feature source and preserves this snapshot's project NOTICE in the distribution archives. Record the source commit and archive hashes for each candidate. [Snapshot provenance](source-audit.md#schema-10-source-snapshot).

Check packed and installed identity, dependency metadata, license and notice bytes. The npm check ties the clean-consumer lockfile integrity to each packed archive. The Python check compares the wheel and source distribution headers against the project metadata. Select and verify any public repository, issue tracker or support links before adding them to release metadata.

## Earlier candidate package set

| Surface | Candidate target |
| --- | --- |
| Coordinated npm packages | `0.1.0-dev.13`, Node.js 24, React 18 for the optional React integration |
| Python wheel and source distribution | `0.1.0.dev13`, Python 3.12 |
| Self-hosted service | Source-built Node.js 24 service and PostgreSQL 16, HTTP v1, schema revision 4 for readiness |

Explicit forward migrations accept checksummed schema revision 1, 2 or 3 ledgers. See the [operations guide](operations.md#local-compose-install) for backup and rollback requirements. The [commercial readiness guide](commercial-readiness.md) records the supported profile and points to source verification evidence.

The planned public Linux amd64 image repositories are **ghcr.io/lucidllm/memory** and **ghcr.io/lucidllm/memory-postgres**. Use exact version tags and verify both digests before issuing a release. The local Compose instructions build their own images and retain the existing project and volume settings.

## npm artifacts

The release verifier builds the coordinated five `.tgz` archives from the locked workspace, validates their package inventories and installs those exact archives in clean consumers. Use a package file allowlist. Candidate inspection covers `package.json` metadata, `exports`, TypeScript declarations, compiled modules, essential docs, the approved license text, the project [NOTICE](../NOTICE) at `dist/NOTICE`, and applicable dependency notices. Exclude environment files, test databases, logs, ignored local data, unrelated applications and workspace-only paths. Keep demo-only and database dependencies outside browser-facing entry dependency graphs. Verify consumed internal dependency ranges match the packed release.

In a fresh consumer directory outside the source checkout, install the required candidate tarballs through their normal public package names. Install React peer dependencies at the declared supported versions. Check Node 24 ESM and TypeScript imports. Build a browser consumer and check that server-only code and Node or PostgreSQL dependencies are absent from the browser bundle. Exercise real HTTP calls using the candidate client and no source workspace symlinks, npm link, relative internal paths or editor ambient resolution. Repeat with the normal registry install after authorized publication to catch publication and metadata failures.

## Python artifacts

The workspace metadata test and isolated consumer checks use the version declared in [the Python project manifest](../packages/python/pyproject.toml). Refresh `packages/python/uv.lock` when that version changes.

The release verifier builds an sdist and a wheel using the locked uv backend. It checks both file inventories for modules, the type marker and the approved license, project [NOTICE](../NOTICE), and dependency notices. The sdist carries `NOTICE` at its root. The wheel lists it as a `License-File` and includes it under `.dist-info/licenses/`. Use a fresh Python 3.12 virtual environment outside the checkout for wheel installation and import. Build and install the sdist in a separate fresh environment. Run the installed package's quickstart against the same credential-free local fixture service as the npm candidate. Ensure that the imports resolve to the installed distributions. The sdist source must include the inputs needed to build a wheel without downloading repository source or relying on an editable install. [Python packaging flow](https://packaging.python.org/en/latest/flow/) and [uv build constraints](https://docs.astral.sh/uv/concepts/projects/build/).

## Local dependency evidence

Build from the exact clean candidate and record UTC, the source revision, tool versions and the hashes of both lockfiles. Check the source and archive notices against the locks. Review dated advisory results for the application runtime, contributor/build tools and the Linux packages in each pinned image. Record affected installed versions and any verified fix or profile-specific disposition.

Generate local lock-derived inventories from the repository root. Supply an existing private directory outside the checkout as `MEMORY_RELEASE_EVIDENCE`.

```sh
: "${MEMORY_RELEASE_EVIDENCE:?Choose a private evidence directory}"
npm sbom --offline --package-lock-only --include=dev --sbom-format=spdx \
  > "$MEMORY_RELEASE_EVIDENCE/npm-lock.spdx.json"
uv export --project packages/python --locked --offline --no-dev --format cyclonedx1.5 \
  > "$MEMORY_RELEASE_EVIDENCE/python-lock.cdx.json"
sha256sum package-lock.json packages/python/uv.lock \
  "$MEMORY_RELEASE_EVIDENCE/npm-lock.spdx.json" "$MEMORY_RELEASE_EVIDENCE/python-lock.cdx.json"
```

The npm export is a workspace-wide lock input that includes development, demo and example dependencies. Workspace filters and `--omit=dev` can omit resolved runtime or peer dependencies needed by a release archive. The Python export describes the locked SDK runtime. [npm SBOM command](https://docs.npmjs.com/cli/v11/commands/npm-sbom/) · [uv export](https://docs.astral.sh/uv/reference/cli/#uv-export)

Verify one SBOM for each of the five npm tarballs, the Python wheel and the Python source distribution.

1. Read `package/package.json` in each npm tarball and trace its dependencies through the exact workspace lock. Retain runtime, peer and optional relationships, including platform restrictions and unresolved optional dependencies.
2. Compare the Python wheel `METADATA` and source distribution `PKG-INFO` to the runtime lock, including `Requires-Dist`, `Requires-Python` and dependency markers. Record the source distribution's build backend and pinned build requirements separately from its runtime.
3. Generate a separate standards-format SBOM for each archive. For CycloneDX, put the SHA-256 of the actual archive in `metadata.component.hashes` and use a separate archive subject for the wheel and source distribution. Validate the SBOM against the selected schema and check the resolved dependency graph, the source revision and the lock digest. [CycloneDX 1.6 JSON reference](https://cyclonedx.org/docs/1.6/json/)
4. Record each archive filename and SHA-256 alongside its SBOM filename and SHA-256. Check that the manifest covers all seven distinct pairs and that each SBOM describes the corresponding archive bytes. Verify approved signatures and provenance through the intended distribution channel when authorized.


For a local Linux amd64 image check, use a fresh, clean checkout of the exact candidate and a new Buildx builder backed by the pinned BuildKit image. Use a private output directory outside the checkout and set aside a separate directory and builder for each independent rebuild.

```sh
: "${MEMORY_RELEASE_EVIDENCE:?Choose a private evidence directory}"
: "${MEMORY_OCI_BUILDER:?Choose an unused local Buildx builder name}"
(
  set -eu
  test -z "$(git status --porcelain)"
  test ! -e "$MEMORY_RELEASE_EVIDENCE/Memory.oci.tar"
  test ! -e "$MEMORY_RELEASE_EVIDENCE/Postgres.oci.tar"
  source_epoch=$(git show -s --format=%ct HEAD)
  docker buildx create --name "$MEMORY_OCI_BUILDER" --driver docker-container \
    --driver-opt image=docker.io/moby/buildkit@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c
  trap 'docker buildx rm "$MEMORY_OCI_BUILDER"' 0
  for image in Memory Postgres; do
    docker buildx build --builder "$MEMORY_OCI_BUILDER" --no-cache --platform linux/amd64 \
      --build-arg "SOURCE_DATE_EPOCH=$source_epoch" --tag "localhost/lucid-memory:audit-$image" \
      --provenance=mode=min \
      --attest type=sbom,generator=docker.io/docker/buildkit-syft-scanner@sha256:42f83d12c07dd51215962750b46707d4b3af5d96d2ff608bb8566e2d5fba9b2c \
      --output "type=oci,dest=$MEMORY_RELEASE_EVIDENCE/$image.oci.tar,compression=gzip,rewrite-timestamp=true" \
      --file "ops/$image.Dockerfile" .
  done
)
```

Use the same commit, committed build context, platform, builder and scanner versions, and exporter settings for both builds. The recipes discard build-time package-manager logs and the auxiliary loader cache. The Memory service image carries the exact project [NOTICE](../NOTICE) at `/app/NOTICE`. The local Compose verifier checks its bytes and root-owned read-only mode using the built image. Keep the useful build diagnostics in the private build record. The PostgreSQL recipe ships a fresh filesystem layer without the inherited gosu executable. It carries the upstream packaging license and authors file under `/usr/share/doc/docker-library-postgres/`. Verify both files against the tracked [packaging notices](../THIRD_PARTY_NOTICES.md#postgresql-image). When updating the PostgreSQL base, recheck the pinned Debian helper and both entrypoint hashes, account context, volume behavior, and the final image's actual package and notice inventory for each target platform. The package inventory, primary loader cache and runtime logging settings remain part of the images. The recipes pin selected Debian security updates on top of digest-pinned bases and build against live signed APT repositories. Refresh package pins together for packages built from the same affected source. Compare the final installed binary versions with the [Debian Security Tracker](https://security-tracker.debian.org/tracker/) and the image SBOM. Record the resolved package inputs and scope any repeatability claim to the observed builds and inputs.

Select the runnable platform manifest through each archive's `index.json`. Rehash both manifest and config, all compressed layers and the uncompressed layer diff IDs. Compare each image's two runnable digests. Record each complete archive's checksum separately. Verify the attestation manifest and layer digests, and check that the unsigned SPDX SBOM and SLSA provenance independently name that archive's exact runnable digest. Build-specific attestation timestamps and invocation data can make the complete archives differ even when the runnable image is identical. Verify signer identity and the final distribution's digest through the chosen attestation channel when publishing is authorized. [BuildKit reproducible build options](https://github.com/moby/buildkit/blob/v0.35.1/docs/build-repro.md) · [Docker build attestations](https://docs.docker.com/build/metadata/attestations/)

## CI provenance and reporting

Upload successful CI candidates and checksum files using the full source commit in the artifact name. Missing expected artifacts fail the workflow. Use read-only source permissions for ordinary PR jobs, pin reviewed actions to complete commit SHAs, and keep release permissions in a separate authorized job. External provider keys, registry credentials and existing customer databases are outside regular test jobs. [GitHub Actions secure use reference](https://docs.github.com/en/actions/reference/security/secure-use).

Maintain the owned source snapshot manifest when introduced. Record revision, dirty status where relevant and source file hashes. Verify provenance using the intended distribution channels and policy. Checksums detect byte changes against a known reference. Signature and attestation verification establish other properties and must be described and performed explicitly if the release requires them. Pin a build to its source and dependency resolution. Claim reproducible bytes only after independent rebuilds establish that property.

The release record includes the source commit and CI run, SDK versions and archive hashes, supported wire and schema targets, service build and image identifiers if shipped, migration or restore risks, and any validation that could not run. Follow [operations](operations.md) for live service rollout and recovery, and [third-party notices](../THIRD_PARTY_NOTICES.md) for dependency artifact checks.
