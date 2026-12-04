# @lucidnodes/memory-react

The package exports `MemoryProvider`, `useMemoryClient` and `useMemorySearch` from the browser-safe dependency path. Pass a changing `sessionKey` to the provider when the host session changes. See [workspace verification](../../docs/development.md#install-and-build).

React 18 bindings for applications using the [framework-independent browser SDK](../client/README.md). Start with a provider, client hook, and read/search hook. The full dashboard and the smaller React host exercise this package independently.

## Public entry

- `MemoryProvider` accepts a host client built with `createHostMemoryClient` and exposes it to child components.
- `useMemoryClient` returns the scoped client with a readable setup error when used outside the provider.
- `useMemorySearch` coordinates an explicit search term, loading and empty views, success, failure, and cancellation. Protect the view from data returned by requests superseded by a newer term, source filter, `createdFrom` cutoff or `metadataEquals` condition, a different session or an unmount.

Declare React 18 as a peer and keep the package-root export compatible with React 18.3.1 and Vite 6.4.4 consumers. The application owns styling, routing, identity, error presentation, session changes, and access controls. Browser requests reach a same-origin BFF that decides authorized upstream scope and credential use. Keep default session credentials and CSRF behavior in the [host-client integration](../../docs/sdk-typescript.md).

Verify installation from the real ESM archive, compile types against a separate React consumer, and exercise loading, errors and race handling through the real demo route. Browser builds should contain no database transport, runtime server config, or service keys.
