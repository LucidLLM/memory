# React integration example

This private workspace contains a minimal React host integration. Its Vite page consumes the public browser client and hooks. See [workspace verification](../../docs/development.md#install-and-build).

This example puts the React SDK on a single screen with a query, results and typed loading or error states. It shares the full demo's host session and service integration pattern. The example should be small enough for an engineer to copy into a React host. The page and its BFF use the configured loopback origin.

## Prepare

1. Install dependencies and build examples from the root npm workspace. Use React 18.3.1 and Vite 6.4.4 as specified for the demo.
2. Start the Memory service and the [demo host](../../demo/server/README.md). Use a dedicated test workspace and an available port for the example Vite server.
3. Configure the example's same-origin proxy. Forward the memory and session requests to the backend and configure approved frontend origins there when needed.
4. Import the public browser transport and the public React provider and hooks defined by the [TypeScript SDK guide](../../docs/sdk-typescript.md). The browser sends host session cookies through relative paths.

Run `npm run build:examples` from the root. Run the [Memory service](../../docs/getting-started.md#install-and-start-from-source), then start `npm run demo:dev:server` with `DEMO_FRONTEND_ORIGIN=http://127.0.0.1:5174` and the service settings. Run `npm run demo:example:web` in a separate terminal and open `http://127.0.0.1:5174`. Stop or reconfigure a dashboard BFF using the same port before starting this instance.

## Walkthrough

- Select the **Mira** identity using the local host session endpoint and display its alias.
- Select **Save sample notebook** and keep the displayed ID. This uses the browser SDK and the host's Mira scope.
- Query `notebook` using the public React hook. Render the matching text and record ID.
- Start and end a search from the keyboard. Check empty, loading, result and sanitized failure states.
- Start a fresh browser session as **Mira** and search again. Select **Riley** and verify Mira's record cannot appear in Riley's search or subsequent late results.

## Integration expectations

One component should own provider setup. The search component consumes the hook and renders its state. Request cancellation and cached data must respect the current session. Keep service authentication in the host process. A browser route supplies an optional expected user scope only under the documented host transport rules. The host's active session determines the authoritative user identity.

Render stored strings as text. A provider configuration or missing session failure should be easy to distinguish from a valid query without matches. Enable basic keyboard operation and describe the demo host dependency in the example README.

The [full demo](../../demo/README.md) includes editing, deletion, record details and service troubleshooting.
