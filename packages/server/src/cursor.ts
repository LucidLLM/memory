import { createHmac, timingSafeEqual } from "node:crypto";
import { schemas } from "@lucidnodes/memory-contracts";
import type { Position, Scope } from "./storage.js";

export function readCursorPosition(readPayload: () => string, expectedScope: () => string): Position | undefined {
  try {
    const value = JSON.parse(readPayload()) as Record<string, unknown>;
    if (value.v !== 1 || value.scope !== expectedScope()) return;
    const position = schemas.Receipt.safeParse({ id: value.id, created_at: value.created_at });
    if (position.success) return { id: position.data.id, created_at: position.data.created_at };
  } catch {
    return;
  }
}

export function listCursors(secret: string) {
  const mac = (domain: string, input: string) => createHmac("sha256", secret)
    .update(domain).update("\0").update(input).digest("base64url");
  const scopeBinding = ({ workspace, user }: Scope) => mac("lucid-memory:list-scope:v1", JSON.stringify([workspace, user]));
  const sign = (payload: string) => mac("lucid-memory:list-cursor:v1", payload);

  return {
    encode(scope: Scope, position: Position): string {
      const payload = Buffer.from(JSON.stringify({
        v: 1, scope: scopeBinding(scope), id: position.id, created_at: position.created_at,
      })).toString("base64url");
      return `${payload}.${sign(payload)}`;
    },
    decode(scope: Scope, cursor: string): Position | undefined {
      const [payload, signature, ...extra] = cursor.split(".");
      if (!payload || !signature || extra.length || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return;
      if (!timingSafeEqual(Buffer.from(sign(payload)), Buffer.from(signature))) return;
      return readCursorPosition(() => Buffer.from(payload, "base64url").toString("utf8"), () => scopeBinding(scope));
    },
  };
}
