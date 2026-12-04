# Generated protocol references

After `npm run build`, run `npm run generate:contracts` to generate [OpenAPI 3.1](openapi.json) and [JSON Schema 2020-12](memory.schema.json) from [the contracts package](../../packages/contracts/README.md). References have stable operation and definition names.

`npm run check:contracts` generates in memory and compares both tracked results. A mismatch is resolved in the TypeScript source schema followed by regeneration. Source, generated references and affected [parity fixtures](../../tests/fixtures/contracts/README.md) move together in the same change.

The first generated snapshot includes liveness, readiness, CRUD, search and errors. The [event catalog](../event-catalog.md) gains generated references when event types and compatibility are active. API, npm and Python release numbers and SQL migration versions have separate lifecycles.
