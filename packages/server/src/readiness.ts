import type { Pool } from "pg";
import { databaseStatus } from "./database.js";

const intervalMs = 5_000;
const maxAgeMs = 10_000;

export function createReadinessMonitor(pool: Pool) {
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void> | undefined;
  let validatedAt = -Infinity;
  let generation = 0;
  let stopped = false;

  function invalidate() {
    validatedAt = -Infinity;
    generation += 1;
  }

  function refresh(): Promise<void> {
    if (pending) return pending;

    const started = performance.now();
    const revision = generation;
    pending = databaseStatus(pool).then((status) => {
      if (revision === generation) validatedAt = status === "ready" ? started : -Infinity;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  return {
    start(): Promise<void> {
      if (stopped || timer !== undefined) return pending ?? Promise.resolve();
      timer = setInterval(() => { void refresh(); }, intervalMs).unref();
      return refresh();
    },
    isReady: () => performance.now() - validatedAt < maxAgeMs,
    invalidate,
    stop(): Promise<void> {
      if (!stopped) {
        stopped = true;
        clearInterval(timer);
        invalidate();
      }
      return pending ?? Promise.resolve();
    },
  };
}

export type ReadinessGate = Pick<ReturnType<typeof createReadinessMonitor>, "isReady" | "invalidate">;

export function databaseOperationAvailability(error: unknown): "invalidate" | "unavailable" | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("code" in error && typeof error.code === "string") {
    if (/^(?:08|28|57P|ECONN|ETIMEDOUT)/.test(error.code) ||
        ["25006", "3D000", "3F000", "42501", "42703", "42P01", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN", "ENOTFOUND"].includes(error.code)) {
      return "invalidate";
    }
    if (error.code === "55P03") return "unavailable";
  }

  if (error instanceof Error) {
    switch (error.message) {
      case "Connection terminated":
      case "Connection terminated unexpectedly":
      case "Connection terminated due to connection timeout":
      case "Client has encountered a connection error and is not queryable":
        return "invalidate";
      case "timeout exceeded when trying to connect":
      case "Query read timeout":
        return "unavailable";
    }
  }
  return undefined;
}
