# Third-party dependency notices

The workspace gate builds and installs scaffold packages for local verification. Public release packaging requires the dependency inventory and notices described here. The npm and Python lockfiles pin the dependencies used in workspace verification.

## Generate from locked inputs

Generate a machine-readable dependency inventory and matching Markdown notices before packaging. Declare the source lockfile hashes, regeneration tools and versions in the inventory. Keep the root file as the authoritative collection and derive package-specific copies or subsets from the same reviewed inventory, with a stable check for drift. Each artifact carries the applicable notices and the owner's approved license for Lucid Nodes Memory.

| Ecosystem | Inventory inputs | Evidence recorded |
| --- | --- | --- |
| npm | Root `package-lock.json` | Exact package name and version, integrity, declared license, dependency kind, inspected archive notice files and source |
| Python | `packages/python/uv.lock` and Python build-system inputs | Normalized name, exact release and applicable platform or marker, hash and verified source artifact, declared license and included license paths |
| Container, when shipped | Pinned base image digest and runtime layer inventory | Base image and OS package records, applicable upstream notices and build provenance |

For source inventory coverage, include development, optional and platform-specific entries even when a clean install on the current platform skips them. Mark their intended artifact scope explicitly. For separately built Python dependencies record the exact wheel or sdist consulted. For npm inspect the archive resolved in the lockfile and verify its recorded integrity. Inspect archives without executing package scripts. Preserve the exact applicable upstream notice text with identifiers for origin, version and artifact. Include a clear record for packages whose matching archive lacks a notice, has missing metadata or has ambiguous terms. Route those records for review before any public distribution.

```sh
npm run generate:notices
npm run check:notices
```

The generator reads the npm tarballs and Python source distributions named in the lockfiles, verifies their integrity and extracts notices without executing them. The [locked inventory](notices/locked.json) records the exact source bytes and dependency scopes. The [generated collection](notices/THIRD_PARTY_NOTICES.md) and artifact-specific subsets render those records. The offline check recomputes lock inventory and generated text consistency from the tracked inputs without mutating files or fetching from external registries. The offline check rejects missing or unclear applicable notices for the SDKs or service image. Development-only review notes remain in the inventory. The package acceptance checks compare the packaged notice bytes. The source-built Compose image includes its runtime notice subset, the base image’s Node license and Debian copyright files, and the result of `dpkg-query -W` for the local architecture. The [Compose gate](tests/integration/compose-release.mjs) checks that inventory and records the resulting image ID. The PostgreSQL service uses an unmodified pinned official image.

The public distribution decision must account for the project license and separately for each dependency's applicable terms. Record the inventory revision with the candidate's source commit, version and checksums. See [development](docs/development.md) and [releasing](docs/releasing.md).
