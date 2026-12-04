export const entries = [
  ["@lucidnodes/memory-contracts", ["contractState"], { errorCodes: "object", limits: "object", operations: "object", schemas: "object" }],
  ["@lucidnodes/memory-core", ["coreState"], { addFingerprint: "function", canonicalJson: "function" }],
  ["@lucidnodes/memory-server", ["serverState"], { createMemoryApp: "function", databaseStatus: "function", migrate: "function" }],
  ["@lucidnodes/memory", ["clientState"], { createMemoryClient: "function", MemoryApiError: "function" }],
  ["@lucidnodes/memory/browser", ["browserClientState"], { createHostMemoryClient: "function", MemoryApiError: "function" }],
  ["@lucidnodes/memory-react", ["reactState"], { MemoryProvider: "function", useMemoryClient: "function", useMemorySearch: "function" }],
  ["../services/memory/dist/index.js", ["serverState"]],
  ["../demo/server/dist/index.js", ["clientState"], { createDemoApp: "function" }],
  ["../demo/frontend/dist/index.js", ["browserClientState", "reactState"]],
  ["../examples/plain/dist/index.js", ["clientState"]],
  ["../examples/react/dist/index.js", ["reactState"]],
];
