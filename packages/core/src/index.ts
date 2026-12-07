import { contractState } from "@lucidllm/memory-contracts";

export const coreState = contractState;

export { addFingerprint, canonicalJson } from "./canonical.js";
export { planConsolidation } from "./consolidation.js";
export { embeddingSimilarity, normalizeEmbedding } from "./semantic.js";
