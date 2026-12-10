import { coreState } from "@lucidllm/memory-core";
import type { ScaffoldState } from "@lucidllm/memory-contracts";

export const serverState: ScaffoldState = coreState;

export { createMemoryApp } from "./app.js";
export type { MemoryAppOptions, MemoryEmbeddingProvider, Principal, RequestEvent } from "./app.js";
export { databaseStatus, migrate } from "./database.js";
export type { DatabaseStatus } from "./database.js";
export { createReadinessMonitor } from "./readiness.js";
export type { ReadinessGate } from "./readiness.js";
