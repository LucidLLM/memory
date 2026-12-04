# lucidnodes-memory

The typed package exports `MemoryClient`, `AsyncMemoryClient`, response models and `MemoryApiError`. See [workspace verification](../../docs/development.md#install-and-build).

Python 3.12+ HTTP SDK for connecting to the same Memory v1 service as Node applications. The distribution imports as `lucidnodes_memory`.

## Public surface

- `MemoryClient` and `AsyncMemoryClient`, with context managers and explicit close behavior.
- `MemoryApiError`, with status and request ID when present, machine-readable code and local retry classification, and a diagnostic category.
- Typed health, readiness, add, list, search, get, update and delete results and idiomatic snake_case input models. Pass `created_from` to search from an inclusive UTC millisecond cutoff on E09 or later. On E11 or later, use `metadata_equals` for single-key exact metadata string filtering.

The caller supplies HTTPS host configuration and a backend-only API key, or uses the documented local loopback host for development. Each operation that touches memory takes an explicit application-authorized `user_id`. Expose the same route and error semantics as TypeScript. Keep the public package independent of the Node toolchain and service internals after installation. See the [Python SDK guide](../../docs/sdk-python.md) for request behavior, versioning and lifecycle.

## Repository layout and release

Use `pyproject.toml` and `src/lucidnodes_memory/`. Place owned tests under this package and reuse cross-language contract fixtures in the repo test suite. Document source commands using the repo's `uv` workflow. Verify the published wheel and source distribution from independent virtual environments with no workspace imports. Import each documented class from the package root, type-check a consumer example, confirm sync and async behavior against a running service, and include applicable license/notice material in the package artifact.
