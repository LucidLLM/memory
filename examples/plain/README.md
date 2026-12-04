# Plain TypeScript integration

This private workspace contains a terminal example using the public Node client entry. Build it with `npm run build:examples` from the repository root.

This example shows a Node host integrating the Memory API through the public TypeScript SDK. It runs from the same npm workspace checkout as the Memory service and dashboard. It needs Node 24, the repository lockfile and a running Memory service. Use a private service scope and synthetic input.

## Prepare

1. Use the root installation and service setup instructions. Start a dedicated local instance or use an explicitly scoped test workspace.
2. Build the SDK and example with the root `npm run build:examples` target so CI and developers use the same entry point.
3. Configure the Memory base URL, a server-side service API key and a synthetic user ID for this example. Use a private environment file or shell-provided values.
4. Follow the [SDK guide](../../docs/sdk-typescript.md) for `createMemoryClient`, its required options and return types. Use public package imports from `@lucidnodes/memory`.

## Run the minimal journey

Set `MEMORY_BASE_URL`, `MEMORY_API_KEY` and `MEMORY_USER_ID` in the example terminal. Each command starts a new process. Save the ID printed by `add` and replace `RECORD_ID` before running an edit or deletion.

```sh
npm run example:plain -- status
npm run example:plain -- add 'I prefer agendas before meetings.'
npm run example:plain -- search agendas
npm run example:plain -- get RECORD_ID
npm run example:plain -- update RECORD_ID 'I prefer outlines before meetings.'
npm run example:plain -- delete RECORD_ID
```

Use `list` to print record IDs or `show RECORD_ID` to display a chosen record. For explicit replay, set `MEMORY_IDEMPOTENCY_KEY` before the first add and reuse it with the same payload.

| Operation | Inputs | Expected output |
| --- | --- | --- |
| Health and readiness | Configured base URL | Separate process liveness and service readiness values safe to print in a terminal |
| Add | Synthetic user and `I prefer agendas before meetings.` | Record ID and creation timestamp |
| Search in a new process | Same user and `agendas` | Matching record IDs |
| Get | Same user and ID | Record ID |
| List | Same user | Record IDs |
| Show | Same user and ID | Selected record, including content and metadata |
| Update | Same user, ID and `I prefer outlines before meetings.` | Same record ID |
| Search again | Same user and `outlines` | Updated record ID |
| Delete | Same user and ID | Record ID and deletion confirmation |

Supply the ID explicitly when editing or deleting. Keep records after the creation command so the second process proves persistence. Use a second synthetic user to verify a search yields no data across scopes and a direct lookup cannot reveal the original record.

Successful commands print one JSON line to stdout. A missing record exits with status 1 and prints only the safe error code and request ID to stderr.

## Implementation contract

- Provide documented commands or flags to run each step from the repository root. Exit nonzero on unexpected status. Print stable IDs and a sanitized error code when applicable.
- Read environment values only in the Node host. Use one reusable client through the public entry. Make one flow cover restore or configure, write and recall.
- Separate expected conditions such as an empty match from a configuration or transport failure. Document a cleanup command once implemented and keep it scoped to the record this example created.
- Keep the example narrow enough to audit in a few minutes, with no framework, auth provider, embeddings account or local database calls.

Try the [React example](../react/README.md) for a browser host integration and the [full dashboard](../../demo/README.md) for session switching and visual record management.
