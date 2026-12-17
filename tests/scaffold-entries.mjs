export const entries = [
  ["@lucidllm/memory-contracts", ["contractState"], { errorCodes: "object", isCompleteAuditEventRange: "function", limits: "object", matchesAssistantApplyReceipt: "function", memoryRoles: "object", operations: "object", schemas: "object" }],
  ["@lucidllm/memory-core", ["coreState"], { addFingerprint: "function", canonicalJson: "function", embeddingSimilarity: "function", normalizeEmbedding: "function", planConsolidation: "function" }],
  ["@lucidllm/memory-server", ["serverState"], { createCredentialRegistry: "function", createMemoryApp: "function", createReadinessMonitor: "function", databaseStatus: "function", migrate: "function" }],
  ["@lucidllm/memory", ["clientState"], { createMemoryClient: "function", MemoryApiError: "function" }],
  ["@lucidllm/memory/browser", ["browserClientState"], { createHostMemoryClient: "function", MemoryApiError: "function" }],
  ["@lucidllm/memory-react", ["reactState"], { MemoryProvider: "function", useMemoryClient: "function", useMemorySearch: "function" }],
  ["../services/memory/dist/index.js", ["serverState"]],
  ["../demo/server/dist/index.js", ["clientState"], { createDemoApp: "function" }],
  ["../demo/frontend/dist/index.js", ["browserClientState", "reactState"]],
  ["../examples/plain/dist/index.js", ["clientState"]],
  ["../examples/react/dist/index.js", ["reactState"]],
];
