import { createHash, timingSafeEqual } from "node:crypto";
import { memoryRoles, schemas, type MemoryRole } from "@lucidllm/memory-contracts";

export type Principal = { key: string; workspace: string };
export type AuthenticatedPrincipal = Readonly<{ id: string; workspace: string } & (
  | { role?: MemoryRole; user?: never; namespace?: never }
  | { role: "auditor"; user: string; namespace?: never }
  | { role: "assistant_writer"; user: string; namespace: string }
)>;
export type CredentialRegistry = {
  readonly authenticate: (key: string) => AuthenticatedPrincipal | undefined;
  replace: (configuration: unknown) => void;
};

type Credential = { digest: Buffer; principal: AuthenticatedPrincipal; expiresAt: number };
const identifier = /^[A-Za-z0-9._~-]{1,128}$/;
const bearer = /^[A-Za-z0-9._~-]{32,512}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const utcTimestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;
const fields = new Set(["key_sha256", "principal_id", "workspace_id", "not_after", "role", "user_id", "namespace"]);
const assistantBinding = schemas.AssistantResolveInput.pick({ user_id: true, namespace: true });
const noExpiry = Number.POSITIVE_INFINITY;
const invalidConfiguration = () => new Error("Invalid principal configuration.");
const hash = (key: string) => createHash("sha256").update(key, "utf8").digest();

function expiresAt(value: unknown): number {
  if (value === undefined) return noExpiry;
  if (typeof value !== "string") throw invalidConfiguration();
  const match = utcTimestamp.exec(value);
  const time = Date.parse(value);
  if (!match || !Number.isFinite(time) || new Date(time).toISOString() !==
    `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`) throw invalidConfiguration();
  return time;
}

function parseRole(value: unknown): MemoryRole | undefined {
  if (value === undefined) return undefined;
  const role = memoryRoles.find((candidate) => candidate === value);
  if (role === undefined) throw invalidConfiguration();
  return role;
}

function credential(digest: Buffer, expiry: number, principal: AuthenticatedPrincipal): Credential {
  return { digest, principal: Object.freeze(principal), expiresAt: expiry };
}

function lookup(entries: readonly Credential[], key: string): AuthenticatedPrincipal | undefined {
  const digest = hash(key);
  const now = Date.now();
  let principal: AuthenticatedPrincipal | undefined;
  for (const entry of entries) {
    if (timingSafeEqual(digest, entry.digest) && now < entry.expiresAt) principal = entry.principal;
  }
  return principal;
}

export function staticCredentials(principals: readonly Principal[]) {
  const seen = new Set<string>();
  const entries = principals.map((principal) => {
    const digest = hash(principal.key);
    const fingerprint = digest.toString("hex");
    if (!principal.key || !principal.workspace || seen.has(fingerprint)) throw invalidConfiguration();
    seen.add(fingerprint);
    return credential(digest, noExpiry, { id: "legacy", workspace: principal.workspace });
  });
  return (key: string) => lookup(entries, key);
}

export function createCredentialRegistry(configuration: unknown, cursorSecret: string): CredentialRegistry {
  const cursorDigest = hash(cursorSecret).toString("hex");

  function prepare(value: unknown): Credential[] {
    if (!Array.isArray(value) || value.length > 128) throw invalidConfiguration();
    const seen = new Set([cursorDigest]);
    return Array.from(value, (entry: unknown) => {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry) ||
          Object.keys(entry).some((field) => !fields.has(field))) throw invalidConfiguration();
      const { key_sha256: digest, principal_id: id, workspace_id: workspace, not_after: expiry, role, user_id, namespace } =
        entry as Record<string, unknown>;
      if (typeof digest !== "string" || !digestPattern.test(digest) || seen.has(digest) ||
          typeof id !== "string" || !identifier.test(id) ||
          typeof workspace !== "string" || !identifier.test(workspace)) throw invalidConfiguration();
      seen.add(digest);
      const expiryTime = expiresAt(expiry);
      const fingerprint = Buffer.from(digest, "hex");
      if (role === "assistant_writer") {
        const binding = assistantBinding.safeParse({ user_id, namespace });
        if (!Object.hasOwn(entry, "user_id") || !Object.hasOwn(entry, "namespace") || !binding.success) {
          throw invalidConfiguration();
        }
        return credential(fingerprint, expiryTime, {
          id, workspace, role, user: binding.data.user_id, namespace: binding.data.namespace,
        });
      }
      if (Object.hasOwn(entry, "namespace")) throw invalidConfiguration();
      if (role === "auditor") {
        const subject = schemas.UserQuery.safeParse({ user_id });
        if (!Object.hasOwn(entry, "user_id") || !subject.success) throw invalidConfiguration();
        return credential(fingerprint, expiryTime, { id, workspace, role, user: subject.data.user_id });
      }
      if (Object.hasOwn(entry, "user_id")) throw invalidConfiguration();
      const memoryRole = parseRole(role);
      return credential(fingerprint, expiryTime, memoryRole === undefined ? { id, workspace } : { id, workspace, role: memoryRole });
    });
  }

  let entries = prepare(configuration);
  return {
    authenticate: (key) => bearer.test(key) ? lookup(entries, key) : undefined,
    replace(next) { entries = prepare(next); },
  };
}
