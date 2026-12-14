-- Preserve the schema-16 rules and add semantic indexing without rescanning the ledger.
ALTER TABLE lucid_memory.withdrawal_audit_events
  DROP CONSTRAINT withdrawal_audit_events_mutation_check,
  ADD CONSTRAINT withdrawal_audit_events_mutation_check CHECK ((
    (format_version = 1 AND operation = 'evidence.withdrawn' AND approval_digest IS NOT NULL)
    OR (
      format_version = 2 AND approval_digest IS NULL
      AND (effects -> 0 ->> 0) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND (
        (operation = 'memory.created' AND effects = jsonb_build_array(jsonb_build_array(effects -> 0 ->> 0, effects -> 0 ->> 0)))
        OR (
          operation IN ('memory.deleted', 'memory.indexed')
          AND (effects -> 0 ->> 1) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND effects = jsonb_build_array(jsonb_build_array(effects -> 0 ->> 0, effects -> 0 ->> 1))
        )
        OR (
          operation = 'memory.patched'
          AND (effects -> 0 ->> 1) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND (effects -> 0 ->> 2) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND (effects -> 0 ->> 1) COLLATE "C" <> (effects -> 0 ->> 2) COLLATE "C"
          AND effects = jsonb_build_array(jsonb_build_array(effects -> 0 ->> 0, effects -> 0 ->> 1, effects -> 0 ->> 2))
        )
      )
    )
  ) IS TRUE) NOT VALID;
