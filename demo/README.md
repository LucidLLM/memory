# Full LucidLLM Memory demo

Build the React dashboard and Express host with `npm run build:demo` from the root. Open the [demo setup](../docs/demo.md#start-the-demo) for the three local processes.

The demo is an application that integrates LucidLLM Memory through its public SDKs. An operator can save, recall, inspect, edit and delete synthetic memories for a demo user, then end the session and recall that user's memories in a fresh session. A second demo user makes isolation visible. The local journey uses PostgreSQL and deterministic full-text search with no model account.

| Directory | Role |
| --- | --- |
| [frontend](frontend/README.md) | React 18 and Vite dashboard, built against public React and TypeScript SDK entries |
| [server](server/README.md) | Express host backend with session identity and a route adapter using the public TypeScript client |

The Memory API runs separately from the two demo workspaces under `services/memory`. Install JavaScript dependencies once at repository root and build the workspace dependencies there. Start the service and prepare its database before opening the dashboard.

Follow the [demo setup and walkthrough](../docs/demo.md) for the full operator journey. The [plain TypeScript](../examples/plain/README.md), [React](../examples/react/README.md) and [Python](../examples/python/README.md) examples each show a smaller integration surface.

The browser displays the current synthetic identity and shows only selected records in the **Agent context preview**.
