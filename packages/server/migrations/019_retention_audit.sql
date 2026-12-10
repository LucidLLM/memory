-- Keep validation local to the new operation and leave historical rows intact.
CREATE FUNCTION lucid_memory.valid_retention_audit_effects(batch_effects jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $function$
DECLARE
  uuid_pattern CONSTANT text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  batch_size integer;
  effect jsonb;
  memory_id text;
  reviewed_revision text;
  previous_id text := '';
BEGIN
  IF jsonb_typeof(batch_effects) <> 'array' THEN
    RETURN false;
  END IF;
  -- The HTTP retention batch limit is also 100.
  batch_size := jsonb_array_length(batch_effects);
  IF batch_size NOT BETWEEN 1 AND 100 THEN
    RETURN false;
  END IF;
  FOR pair_index IN 0 .. batch_size - 1 LOOP
    effect := batch_effects -> pair_index;
    memory_id := effect ->> 0;
    reviewed_revision := effect ->> 1;
    IF (memory_id COLLATE "C" ~ uuid_pattern
        AND reviewed_revision COLLATE "C" ~ uuid_pattern
        AND memory_id COLLATE "C" > previous_id COLLATE "C"
        AND effect = jsonb_build_array(memory_id, reviewed_revision)) IS NOT TRUE THEN
      RETURN false;
    END IF;
    previous_id := memory_id;
  END LOOP;
  RETURN true;
END;
$function$;

ALTER TABLE lucid_memory.withdrawal_audit_events
  DROP CONSTRAINT withdrawal_audit_events_mutation_check,
  ADD CONSTRAINT withdrawal_audit_events_mutation_check CHECK ((
    (format_version = 1 AND operation = 'evidence.withdrawn' AND approval_digest IS NOT NULL)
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
