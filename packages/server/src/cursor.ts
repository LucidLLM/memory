import { createHmac, timingSafeEqual } from "node:crypto";
import { schemas, type RetentionPreviewInput } from "@lucidllm/memory-contracts";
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

function pageCursors<Binding>(secret: string, operation: "list" | "retention" | "evidence", values: (binding: Binding) => unknown[]) {
  const mac = (domain: string, input: string) => createHmac("sha256", secret)
    .update(`lucid-memory:${operation}-${domain}:v1`).update("\0").update(input).digest("base64url");
  const scopeBinding = (binding: Binding) => mac("scope", JSON.stringify(values(binding)));
  const sign = (payload: string) => mac("cursor", payload);

  return {
    encode(scope: Binding, position: Position): string {
      const payload = Buffer.from(JSON.stringify({
        v: 1, scope: scopeBinding(scope), id: position.id, created_at: position.created_at,
      })).toString("base64url");
      return `${payload}.${sign(payload)}`;
    },
    decode(scope: Binding, cursor: string): Position | undefined {
      const [payload, signature, ...extra] = cursor.split(".");
      if (!payload || !signature || extra.length || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return;
      if (!timingSafeEqual(Buffer.from(sign(payload)), Buffer.from(signature))) return;
      return readCursorPosition(() => Buffer.from(payload, "base64url").toString("utf8"), () => scopeBinding(scope));
    },
  };
}

export function listCursors(secret: string) {
  return pageCursors(secret, "list", ({ workspace, user }: Scope) => [workspace, user]);
}

export function retentionCursors(secret: string) {
  return pageCursors(secret, "retention", ({ scope, selector }: { scope: Scope; selector: RetentionPreviewInput }) => {
    const { created_through, source_ref, metadata_equals } = selector;
    return [scope.workspace, scope.user, created_through, source_ref, metadata_equals?.key, metadata_equals?.value];
  });
}

export function evidenceCursors(secret: string) {
  return pageCursors(secret, "evidence", ({ scope, evidenceRef }: { scope: Scope; evidenceRef: string }) =>
    [scope.workspace, scope.user, evidenceRef]);
}
