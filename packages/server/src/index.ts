import { coreState } from "@lucidnodes/memory-core";
import type { ScaffoldState } from "@lucidnodes/memory-contracts";

export const serverState: ScaffoldState = coreState;

export { createMemoryApp } from "./app.js";
export type { MemoryAppOptions, Principal, RequestEvent } from "./app.js";
export { databaseStatus, migrate } from "./database.js";
export type { DatabaseStatus } from "./database.js";
