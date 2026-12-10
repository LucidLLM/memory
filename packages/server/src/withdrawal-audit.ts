import { createHash } from "node:crypto";
import { schemas, type AuditEventHeader, type ConsolidationDecisionReceipt, type Receipt } from "@lucidllm/memory-contracts";
import type { Pool, PoolClient } from "pg";
import type { Scope } from "./storage.js";

export type WithdrawalEffect = [
  id: string, reviewedRevision: string, resultingRevision: string | null, retainedRemoved: number, retainedUpdated: number,
];

type PatchEffect = [id: string, previousRevision: string, resultingRevision: string];
type RevisionEffect = [id: string, revision: string];
type ConsolidationEffects = [
  keep: PatchEffect,
  remove: [id: string, previousRevision: string, resultingRevision: string | null],
];

type Mutation =
  | [format: 1, operation: "evidence.withdrawn", digest: string, effects: WithdrawalEffect[]]
  | [format: 2, operation: "memory.created", digest: null, effects: [[id: string, revision: string]]]
  | [format: 2, operation: "memory.patched", digest: null, effects: [PatchEffect]]
  | [format: 2, operation: "memory.deleted", digest: null, effects: [[id: string, previousRevision: string]]]
  | [format: 2, operation: "memory.indexed", digest: null, effects: [[id: string, revision: string]]]
  | [format: 2, operation: "consolidation.applied" | "consolidation.rejected", digest: null, effects: ConsolidationEffects]
  | [format: 2, operation: "retention.applied", digest: null, effects: RevisionEffect[]];

const genesisHash = "0".repeat(64);

export async function readAuditEventHeader(pool: Pool, scope: Scope, sequence: string): Promise<AuditEventHeader | undefined> {
  const { rows: [row] } = await pool.query<Omit<AuditEventHeader, "occurred_at"> & { occurred_at: Date }>(`
    SELECT workspace_id, user_id, sequence::text, format_version, operation, occurred_at,
      principal_id, previous_hash, event_hash
    FROM lucid_memory.withdrawal_audit_events
    WHERE workspace_id = $1 AND user_id = $2 AND sequence = $3::bigint
  `, [scope.workspace, scope.user, sequence]);
  if (!row) return undefined;
  const { workspace_id, user_id, format_version, operation, principal_id, previous_hash, event_hash } = row;
  return schemas.AuditEventHeader.parse({ workspace_id, user_id, sequence: row.sequence, format_version, operation,
    occurred_at: row.occurred_at.toISOString(), principal_id, previous_hash, event_hash });
}

/** Acquire after any evidence scope lock. This lock also covers creates without evidence. */
async function appendAudit(
  client: PoolClient, scope: Scope, principalId: string, occurredAt: string, mutation: Mutation,
): Promise<string> {
  const { workspace, user } = scope;
  const [formatVersion, operation, approvalDigest, effects] = mutation;
  // PostgreSQL's two-key lock space is separate from the single-key evidence lock space.
  await client.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext($1), pg_catalog.hashtext($2))",
    [workspace, user]);
  const { rows: [previous] } = await client.query<{ sequence: string; event_hash: string }>(`
    SELECT event.sequence::text, event.event_hash FROM lucid_memory.withdrawal_audit_events AS event
    WHERE event.workspace_id = $1 AND event.user_id = $2 ORDER BY event.sequence DESC LIMIT 1
  `, [workspace, user]);
  const sequence = (BigInt(previous?.sequence ?? "0") + 1n).toString();
  const previousHash = previous?.event_hash ?? genesisHash;
  const eventHash = createHash("sha256").update(JSON.stringify([
    "lucid-memory-audit", formatVersion, operation, workspace, user, sequence, previousHash, occurredAt, principalId, approvalDigest, effects,
  ])).digest("hex");
  const inserted = await client.query(`
    INSERT INTO lucid_memory.withdrawal_audit_events
      (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id, approval_digest, effects, previous_hash, event_hash)
    VALUES ($1, $2, $3::bigint, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
  `, [workspace, user, sequence, formatVersion, operation, occurredAt, principalId, approvalDigest, JSON.stringify(effects), previousHash, eventHash]);
  if (inserted.rowCount !== 1) throw new Error("The audit event could not be stored.");
  return sequence;
}

export function appendWithdrawalAudit(
  client: PoolClient, scope: Scope, principalId: string, approvalDigest: string, effects: WithdrawalEffect[],
): Promise<string> {
  return appendAudit(client, scope, principalId, new Date().toISOString(), [1, "evidence.withdrawn", approvalDigest, effects]);
}

export function appendCreateAudit(client: PoolClient, scope: Scope, principalId: string, receipt: Receipt): Promise<string> {
  return appendAudit(client, scope, principalId, receipt.created_at, [2, "memory.created", null, [[receipt.id, receipt.id]]]);
}

export function appendPatchAudit(
  client: PoolClient, scope: Scope, principalId: string, previousRevision: string,
  updated: { id: string; revision: string; updated_at: string },
): Promise<string> {
  return appendAudit(client, scope, principalId, updated.updated_at, [
    2, "memory.patched", null, [[updated.id, previousRevision, updated.revision]],
  ]);
}

export function appendDeleteAudit(
  client: PoolClient, scope: Scope, principalId: string, id: string, previousRevision: string, deletedAt: Date,
): Promise<string> {
  return appendAudit(client, scope, principalId, deletedAt.toISOString(), [2, "memory.deleted", null, [[id, previousRevision]]]);
}

export function appendIndexAudit(
  client: PoolClient, scope: Scope, principalId: string, indexed: { id: string; revision: string }, indexedAt: Date,
): Promise<string> {
  return appendAudit(client, scope, principalId, indexedAt.toISOString(), [2, "memory.indexed", null, [[indexed.id, indexed.revision]]]);
}

export function appendConsolidationAudit(
  client: PoolClient, scope: Scope, principalId: string, receipt: ConsolidationDecisionReceipt,
  [keepRevision, removeRevision]: [keep: string, remove: string], occurredAt: Date,
): Promise<string> {
  const approved = receipt.decision === "approve";
  return appendAudit(client, scope, principalId, occurredAt.toISOString(), [
    2, approved ? "consolidation.applied" : "consolidation.rejected", null,
    [[receipt.keep_id, keepRevision, receipt.keep_revision], [receipt.remove_id, removeRevision, approved ? null : removeRevision]],
  ]);
}

export function appendRetentionAudit(
  client: PoolClient, scope: Scope, principalId: string, effects: RevisionEffect[], occurredAt: Date,
): Promise<string> {
  return appendAudit(client, scope, principalId, occurredAt.toISOString(), [2, "retention.applied", null, effects]);
}
