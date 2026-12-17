BEGIN;
SET LOCAL ROLE memory_migrator;
GRANT USAGE ON SCHEMA lucid_memory TO memory_runtime;
GRANT SELECT ON lucid_memory.schema_migrations TO memory_runtime;
GRANT SELECT, INSERT, UPDATE ON lucid_memory.memories TO memory_runtime;
GRANT SELECT, INSERT ON lucid_memory.add_receipts TO memory_runtime;
DO $grant$
BEGIN
  IF to_regclass('lucid_memory.memory_revisions') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON lucid_memory.memory_revisions TO memory_runtime;
  END IF;
  IF to_regclass('lucid_memory.consolidation_decisions') IS NOT NULL THEN
    GRANT SELECT, INSERT ON lucid_memory.consolidation_decisions TO memory_runtime;
  END IF;
  IF to_regclass('lucid_memory.retention_batches') IS NOT NULL THEN
    GRANT SELECT, INSERT ON lucid_memory.retention_batches TO memory_runtime;
  END IF;
  IF to_regclass('lucid_memory.evidence_withdrawals') IS NOT NULL THEN
    GRANT SELECT, INSERT ON lucid_memory.evidence_withdrawals TO memory_runtime;
  END IF;
  IF to_regclass('lucid_memory.history_holds') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON lucid_memory.history_holds TO memory_runtime;
  END IF;
  IF to_regclass('lucid_memory.history_hold_receipts') IS NOT NULL THEN
    GRANT SELECT, INSERT ON lucid_memory.history_hold_receipts TO memory_runtime;
  END IF;
  IF to_regclass('lucid_memory.memory_erase_receipts') IS NOT NULL THEN
    GRANT SELECT, INSERT ON lucid_memory.memory_erase_receipts TO memory_runtime;
  END IF;
  IF to_regclass('lucid_memory.history_prune_receipts') IS NOT NULL THEN
    GRANT SELECT, INSERT ON lucid_memory.history_prune_receipts TO memory_runtime;
  END IF;
  IF to_regclass('lucid_memory.assistant_keys') IS NOT NULL THEN
    GRANT SELECT, INSERT ON lucid_memory.assistant_keys, lucid_memory.assistant_receipts TO memory_runtime;
  END IF;
  IF to_regclass('lucid_memory.lexical_recall_receipts') IS NOT NULL THEN
    GRANT INSERT ON lucid_memory.lexical_recall_receipts TO memory_runtime;
  END IF;
  IF to_regprocedure('lucid_memory.valid_history_prune_audit_effects(jsonb)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION lucid_memory.valid_history_prune_audit_effects(jsonb) TO memory_runtime;
  END IF;
  IF to_regclass('lucid_memory.withdrawal_audit_events') IS NOT NULL THEN
    GRANT SELECT, INSERT ON lucid_memory.withdrawal_audit_events TO memory_runtime;
  END IF;
  IF to_regprocedure('lucid_memory.valid_retention_audit_effects(jsonb)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION lucid_memory.valid_retention_audit_effects(jsonb) TO memory_runtime;
  END IF;
END;
$grant$;
COMMIT;
