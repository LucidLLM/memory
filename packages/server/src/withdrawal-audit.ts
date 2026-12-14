import { createHash } from "node:crypto";
import { isCompleteAuditEventRange, schemas, type AuditEvent, type AuditEventHeader, type AuditEventRangeQuery,
  type ConsolidationDecisionReceipt, type Receipt } from "@lucidllm/memory-contracts";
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
  | [format: 2, operation: "memory.deleted" | "memory.erased", digest: null, effects: [[id: string, previousRevision: string]]]
  | [format: 2, operation: "memory.indexed", digest: null, effects: [[id: string, revision: string]]]
  | [format: 2, operation: "consolidation.applied" | "consolidation.rejected", digest: null, effects: ConsolidationEffects]
  | [format: 2, operation: "retention.applied" | "history.pruned", digest: null, effects: RevisionEffect[]]
  | [format: 2, operation: "history.hold_set" | "history.hold_released", digest: null, effects: []];

const genesisHash = "0".repeat(64);

class AuditParameters {
  readonly values: (string | number | null)[] = [];

  bind(value: string | number | null): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }

  scopePredicate(scope: Scope, prefix: "" | "event."): string {
    return `${prefix}workspace_id = ${this.bind(scope.workspace)} AND ${prefix}user_id = ${this.bind(scope.user)}`;
  }
}

export async function readAuditEventHeader(pool: Pool, scope: Scope, sequence: string): Promise<AuditEventHeader | undefined> {
  const parameters = new AuditParameters();
  const { rows: [row] } = await pool.query<Omit<AuditEventHeader, "occurred_at"> & { occurred_at: Date }>(`
    SELECT workspace_id, user_id, sequence::text, format_version, operation, occurred_at,
      principal_id, previous_hash, event_hash
    FROM lucid_memory.withdrawal_audit_events
    WHERE ${parameters.scopePredicate(scope, "")} AND sequence = ${parameters.bind(sequence)}::bigint
  `, parameters.values);
  if (!row) return undefined;
  const { workspace_id, user_id, format_version, operation, principal_id, previous_hash, event_hash } = row;
  return schemas.AuditEventHeader.parse({ workspace_id, user_id, sequence: row.sequence, format_version, operation,
    occurred_at: row.occurred_at.toISOString(), principal_id, previous_hash, event_hash });
}

export async function readAuditEventRange(
  pool: Pool, scope: Scope, range: AuditEventRangeQuery,
): Promise<AuditEvent[] | undefined> {
  type AuditRow = Omit<AuditEventHeader, "occurred_at"> & { occurred_at: Date; approval_digest: unknown; effects: unknown };
  const parameters = new AuditParameters();
  const { rows } = await pool.query<AuditRow>(`
    SELECT event.workspace_id, event.user_id, event.sequence::text, event.format_version, event.operation,
      event.occurred_at, event.principal_id, event.previous_hash, event.event_hash, event.approval_digest, event.effects
    FROM lucid_memory.withdrawal_audit_events AS event
    WHERE ${parameters.scopePredicate(scope, "event.")} AND event.sequence > ${parameters.bind(range.start_sequence)}::bigint
      AND event.sequence <= ${parameters.bind(range.end_sequence)}::bigint
    ORDER BY event.sequence
  `, parameters.values);
  if (!isCompleteAuditEventRange(rows, range, scope.workspace)) return undefined;
  return schemas.AuditEventRange.parse(rows.map(({
    workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id,
    previous_hash, event_hash, approval_digest, effects,
  }) => ({
    workspace_id, user_id, sequence, format_version, operation, occurred_at: occurred_at.toISOString(),
    principal_id, previous_hash, event_hash, approval_digest, effects,
  })));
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
  const headParameters = new AuditParameters();
  const { rows: [previous] } = await client.query<{ sequence: string; event_hash: string }>(`
    SELECT event.sequence::text, event.event_hash FROM lucid_memory.withdrawal_audit_events AS event
    WHERE ${headParameters.scopePredicate({ workspace, user }, "event.")} ORDER BY event.sequence DESC LIMIT 1
  `, headParameters.values);
  const sequence = (BigInt(previous?.sequence ?? "0") + 1n).toString();
  const previousHash = previous?.event_hash ?? genesisHash;
  const eventHash = createHash("sha256").update(JSON.stringify([
    "lucid-memory-audit", formatVersion, operation, workspace, user, sequence, previousHash, occurredAt, principalId, approvalDigest, effects,
  ])).digest("hex");
  const insertParameters = new AuditParameters();
  const inserted = await client.query(`
    INSERT INTO lucid_memory.withdrawal_audit_events
      (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id, approval_digest, effects, previous_hash, event_hash)
    VALUES (${insertParameters.bind(workspace)}, ${insertParameters.bind(user)}, ${insertParameters.bind(sequence)}::bigint,
      ${insertParameters.bind(formatVersion)}, ${insertParameters.bind(operation)}, ${insertParameters.bind(occurredAt)},
      ${insertParameters.bind(principalId)}, ${insertParameters.bind(approvalDigest)}, ${insertParameters.bind(JSON.stringify(effects))}::jsonb,
      ${insertParameters.bind(previousHash)}, ${insertParameters.bind(eventHash)})
  `, insertParameters.values);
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

export function appendEraseAudit(
  client: PoolClient, scope: Scope, principalId: string, id: string, revision: string, occurredAt: Date,
): Promise<string> {
  return appendAudit(client, scope, principalId, occurredAt.toISOString(), [2, "memory.erased", null, [[id, revision]]]);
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

export function appendHistoryPruneAudit(
  client: PoolClient, scope: Scope, principalId: string, effects: RevisionEffect[], occurredAt: Date,
): Promise<string> {
  return appendAudit(client, scope, principalId, occurredAt.toISOString(), [2, "history.pruned", null, effects]);
}

export function appendHistoryHoldAudit(
  client: PoolClient, scope: Scope, principalId: string, held: boolean, occurredAt: Date,
): Promise<string> {
  return appendAudit(client, scope, principalId, occurredAt.toISOString(), [
    2, held ? "history.hold_set" : "history.hold_released", null, [],
  ]);
}
