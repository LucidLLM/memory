import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { Scope } from "./storage.js";

export type WithdrawalEffect = [
  id: string, reviewedRevision: string, resultingRevision: string | null, retainedRemoved: number, retainedUpdated: number,
];

const formatVersion = 1;
const operation = "evidence.withdrawn";
const genesisHash = "0".repeat(64);

/** Called within the withdrawal transaction while it holds the exclusive evidence scope lock. */
export async function appendWithdrawalAudit(
  client: PoolClient, scope: Scope, principalId: string, approvalDigest: string, effects: WithdrawalEffect[],
): Promise<string> {
  const { workspace, user } = scope;
  const { rows: [previous] } = await client.query<{ sequence: string; event_hash: string }>(`
    SELECT event.sequence::text, event.event_hash FROM lucid_memory.withdrawal_audit_events AS event
    WHERE event.workspace_id = $1 AND event.user_id = $2 ORDER BY event.sequence DESC LIMIT 1
  `, [workspace, user]);
  const sequence = (BigInt(previous?.sequence ?? "0") + 1n).toString();
  const previousHash = previous?.event_hash ?? genesisHash;
  const occurredAt = new Date().toISOString();
  const eventHash = createHash("sha256").update(JSON.stringify([
    "lucid-memory-audit", formatVersion, operation, workspace, user, sequence, previousHash, occurredAt, principalId, approvalDigest, effects,
  ])).digest("hex");
  const inserted = await client.query(`
    INSERT INTO lucid_memory.withdrawal_audit_events
      (workspace_id, user_id, sequence, format_version, operation, occurred_at, principal_id, approval_digest, effects, previous_hash, event_hash)
    VALUES ($1, $2, $3::bigint, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
  `, [workspace, user, sequence, formatVersion, operation, occurredAt, principalId, approvalDigest, JSON.stringify(effects), previousHash, eventHash]);
  if (inserted.rowCount !== 1) throw new Error("The evidence withdrawal audit event could not be stored.");
  return sequence;
}
