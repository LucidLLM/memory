export const contractState = "scaffold";
export type ScaffoldState = typeof contractState;

export { operations } from "./operations.js";
export { errorCodes, limits, schemas } from "./schema.js";
export type { Add, ErrorCode, Json, JsonObject, Memory, Patch, Receipt } from "./schema.js";
