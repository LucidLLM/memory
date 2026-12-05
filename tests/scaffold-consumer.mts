import { contractState, schemas, type Add, type ScaffoldState } from "@lucidllm/memory-contracts";
import { addFingerprint, coreState } from "@lucidllm/memory-core";
import { createMemoryApp, serverState, type MemoryAppOptions } from "@lucidllm/memory-server";
import { clientState } from "@lucidllm/memory";
import { browserClientState, createHostMemoryClient, type HostMemoryClient } from "@lucidllm/memory/browser";
import { reactState, MemoryProvider, useMemoryClient, useMemorySearch } from "@lucidllm/memory-react";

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
