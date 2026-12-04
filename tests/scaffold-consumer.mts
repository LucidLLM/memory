import { contractState, schemas, type Add, type ScaffoldState } from "@lucidnodes/memory-contracts";
import { addFingerprint, coreState } from "@lucidnodes/memory-core";
import { createMemoryApp, serverState, type MemoryAppOptions } from "@lucidnodes/memory-server";
import { clientState } from "@lucidnodes/memory";
import { browserClientState, createHostMemoryClient, type HostMemoryClient } from "@lucidnodes/memory/browser";
import { reactState, MemoryProvider, useMemoryClient, useMemorySearch } from "@lucidnodes/memory-react";

export const states: ScaffoldState[] = [
  contractState,
  coreState,
  serverState,
  clientState,
  browserClientState,
  reactState,
];

export const typedAdd: Add = schemas.Add.parse({ user_id: "fixture", text: "synthetic" });
export const typedFingerprint: string = addFingerprint(typedAdd);
export const buildApp: (options: MemoryAppOptions) => ReturnType<typeof createMemoryApp> = createMemoryApp;

export const browserConsumer: HostMemoryClient = createHostMemoryClient({ basePath: "/api/memory" });
export { MemoryProvider, useMemoryClient, useMemorySearch };
