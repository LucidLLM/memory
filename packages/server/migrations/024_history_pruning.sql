CREATE TABLE lucid_memory.history_prune_receipts (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  key_hash text NOT NULL CHECK (key_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  pruned_count integer NOT NULL CHECK (pruned_count BETWEEN 0 AND 100),
  PRIMARY KEY (workspace_id, user_id, key_hash)
);

CREATE INDEX memory_revisions_expiry_batch
  ON lucid_memory.memory_revisions (workspace_id, user_id, history_expires_at, memory_id, revision)
  WHERE history_expires_at IS NOT NULL;

CREATE FUNCTION lucid_memory.valid_history_prune_audit_effects(effects jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path TO pg_catalog
AS $function$
  SELECT CASE WHEN jsonb_typeof(effects) = 'array' THEN
    jsonb_array_length(effects) BETWEEN 1 AND 100 AND NOT EXISTS (
      SELECT 1 FROM (
        SELECT pair, ordinality, lag(pair) OVER (ORDER BY ordinality) AS previous
        FROM jsonb_array_elements(effects) WITH ORDINALITY AS item(pair, ordinality)
      ) AS ordered
      WHERE (
        (pair ->> 0) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND (pair ->> 1) COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND pair = jsonb_build_array(pair ->> 0, pair ->> 1)
        AND (
          ordinality = 1 OR
          ((previous ->> 0) COLLATE "C", (previous ->> 1) COLLATE "C")
            < ((pair ->> 0) COLLATE "C", (pair ->> 1) COLLATE "C")
        )
      ) IS NOT TRUE
    )
  ELSE false END;
$function$;

-- Preserve existing check branches and ledger rows.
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
        OR (operation = 'history.pruned' AND lucid_memory.valid_history_prune_audit_effects(effects))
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
