CREATE TABLE lucid_memory.history_holds (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  held boolean NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE lucid_memory.history_hold_receipts (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  key_hash text NOT NULL CHECK (key_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  held boolean NOT NULL,
  PRIMARY KEY (workspace_id, user_id, key_hash)
);

-- Hold transitions have no per-memory effects. Leave existing ledger rows intact.
ALTER TABLE lucid_memory.withdrawal_audit_events
  DROP CONSTRAINT withdrawal_audit_events_mutation_check,
  ADD CONSTRAINT withdrawal_audit_events_mutation_check CHECK ((
    (format_version = 1 AND operation = 'evidence.withdrawn' AND approval_digest IS NOT NULL)
    OR (
      format_version = 2 AND operation IN ('history.hold_set', 'history.hold_released')
      AND approval_digest IS NULL AND effects = '[]'::jsonb
    )
    OR (
      format_version = 2 AND approval_digest IS NULL
      AND (effects -> 0 ->> 0) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND (
        (operation = 'retention.applied' AND lucid_memory.valid_retention_audit_effects(effects))
        OR (operation = 'memory.created' AND effects = jsonb_build_array(jsonb_build_array(effects -> 0 ->> 0, effects -> 0 ->> 0)))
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
        OR (
          operation IN ('consolidation.applied', 'consolidation.rejected')
          AND (effects -> 1 ->> 0) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND (effects -> 0 ->> 0) COLLATE "C" <> (effects -> 1 ->> 0) COLLATE "C"
          AND (effects -> 0 ->> 1) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND (effects -> 1 ->> 1) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND (
            (
              operation = 'consolidation.applied'
              AND (effects -> 0 ->> 2) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              AND (effects -> 0 ->> 1) COLLATE "C" <> (effects -> 0 ->> 2) COLLATE "C"
              AND effects = jsonb_build_array(
                jsonb_build_array(effects -> 0 ->> 0, effects -> 0 ->> 1, effects -> 0 ->> 2),
                jsonb_build_array(effects -> 1 ->> 0, effects -> 1 ->> 1, NULL::text)
              )
            )
            OR (
              operation = 'consolidation.rejected'
              AND effects = jsonb_build_array(
                jsonb_build_array(effects -> 0 ->> 0, effects -> 0 ->> 1, effects -> 0 ->> 1),
                jsonb_build_array(effects -> 1 ->> 0, effects -> 1 ->> 1, effects -> 1 ->> 1)
              )
            )
          )
        )
      )
    )
  ) IS TRUE) NOT VALID;
