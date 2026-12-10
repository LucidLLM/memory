-- Schema 13 already enforces the withdrawal branch. Avoid rescanning the chain.
ALTER TABLE lucid_memory.withdrawal_audit_events
  ALTER COLUMN approval_digest DROP NOT NULL,
  DROP CONSTRAINT withdrawal_audit_events_format_version_check,
  DROP CONSTRAINT withdrawal_audit_events_operation_check,
  ADD CONSTRAINT withdrawal_audit_events_mutation_check CHECK ((
    (format_version = 1 AND operation = 'evidence.withdrawn' AND approval_digest IS NOT NULL)
    OR (
      format_version = 2 AND operation = 'memory.created' AND approval_digest IS NULL
      AND (effects -> 0 ->> 0) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND effects = jsonb_build_array(jsonb_build_array(effects -> 0 ->> 0, effects -> 0 ->> 0))
    )
  ) IS TRUE) NOT VALID;
