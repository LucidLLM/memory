-- Run with the Memory service and any other writers stopped.
LOCK TABLE lucid_memory.memories IN ACCESS EXCLUSIVE MODE;

CREATE TABLE lucid_memory.memory_revisions (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  memory_id uuid NOT NULL,
  position bigint NOT NULL CHECK (position > 0),
  revision uuid NOT NULL,
  text text NOT NULL CHECK (octet_length(text) BETWEEN 1 AND 32768),
  metadata jsonb NOT NULL CONSTRAINT memory_revision_metadata_object CHECK (jsonb_typeof(metadata) = 'object'),
  updated_at timestamptz(3) NOT NULL CHECK (isfinite(updated_at)),
  evidence_refs text[] CONSTRAINT memory_revision_evidence_refs_bounded CHECK (
    evidence_refs IS NULL OR (
      CASE WHEN array_ndims(evidence_refs) = 1 THEN
        cardinality(evidence_refs) BETWEEN 1 AND 8 AND array_position(evidence_refs, NULL) IS NULL
      ELSE false END
    )
  ),
  change_reason text CONSTRAINT memory_revision_reason_bounded CHECK (octet_length(change_reason) BETWEEN 1 AND 512),
  consolidated_from_id uuid,
  consolidated_from_revision uuid,
  CONSTRAINT memory_revision_consolidation_complete CHECK (
    (consolidated_from_id IS NULL AND consolidated_from_revision IS NULL) OR
    (consolidated_from_id IS NOT NULL AND consolidated_from_id <> memory_id
      AND consolidated_from_revision IS NOT NULL)
  ),
  PRIMARY KEY (workspace_id, user_id, memory_id, position),
  UNIQUE (workspace_id, user_id, memory_id, revision),
  FOREIGN KEY (workspace_id, user_id, memory_id)
    REFERENCES lucid_memory.memories (workspace_id, user_id, id) ON DELETE CASCADE
);

DO $backfill$
DECLARE
  uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  utc_milliseconds constant text := 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';
BEGIN
  IF EXISTS (
    SELECT 1 FROM lucid_memory.memories AS memory
    WHERE (memory.deleted_at IS NOT NULL OR memory.previous_revision IS NULL) AND (
      memory.previous_revision IS NOT NULL OR memory.previous_text IS NOT NULL OR
      memory.previous_metadata IS NOT NULL OR memory.previous_updated_at IS NOT NULL OR
      memory.previous_evidence_refs IS NOT NULL OR memory.previous_change_reason IS NOT NULL OR
      memory.previous_consolidated_id IS NOT NULL OR memory.previous_consolidated_revision IS NOT NULL OR
      memory.older_versions IS NOT NULL
    )
  ) OR EXISTS (
    SELECT 1
    FROM lucid_memory.memories AS memory
    CROSS JOIN LATERAL jsonb_array_elements(memory.older_versions) AS older(snapshot)
    WHERE CASE WHEN jsonb_typeof(snapshot) = 'object' THEN
      snapshot - ARRAY['revision', 'text', 'metadata', 'updated_at', 'evidence_refs', 'change_reason', 'consolidated_from'] <> '{}'::jsonb OR
      jsonb_typeof(snapshot -> 'revision') IS DISTINCT FROM 'string' OR
      (snapshot ->> 'revision') COLLATE "C" !~ uuid_pattern OR
      jsonb_typeof(snapshot -> 'text') IS DISTINCT FROM 'string' OR
      jsonb_typeof(snapshot -> 'metadata') IS DISTINCT FROM 'object' OR
      jsonb_typeof(snapshot -> 'updated_at') IS DISTINCT FROM 'string' OR
      (snapshot ->> 'updated_at') IS DISTINCT FROM
        to_char((snapshot ->> 'updated_at')::timestamptz AT TIME ZONE 'UTC', utc_milliseconds) OR
      (snapshot ? 'change_reason' AND jsonb_typeof(snapshot -> 'change_reason') IS DISTINCT FROM 'string') OR
      (snapshot ? 'evidence_refs' AND CASE WHEN jsonb_typeof(snapshot -> 'evidence_refs') = 'array' THEN
        EXISTS (SELECT 1 FROM jsonb_array_elements(snapshot -> 'evidence_refs') AS evidence(ref)
          WHERE jsonb_typeof(ref) <> 'string')
      ELSE true END) OR
      (snapshot ? 'consolidated_from' AND CASE WHEN jsonb_typeof(snapshot -> 'consolidated_from') = 'object' THEN
        (snapshot -> 'consolidated_from') - ARRAY['id', 'revision'] <> '{}'::jsonb OR
        jsonb_typeof(snapshot #> '{consolidated_from,id}') IS DISTINCT FROM 'string' OR
        jsonb_typeof(snapshot #> '{consolidated_from,revision}') IS DISTINCT FROM 'string' OR
        (snapshot #>> '{consolidated_from,id}') COLLATE "C" !~ uuid_pattern OR
        (snapshot #>> '{consolidated_from,revision}') COLLATE "C" !~ uuid_pattern
      ELSE true END)
    ELSE true END
  ) THEN
    RAISE EXCEPTION 'Retained revision data must be repaired before migration.';
  END IF;

  INSERT INTO lucid_memory.memory_revisions (
    workspace_id, user_id, memory_id, position, revision, text, metadata, updated_at,
    evidence_refs, change_reason, consolidated_from_id, consolidated_from_revision
  )
  SELECT memory.workspace_id, memory.user_id, memory.id, retained.position, retained.revision,
         retained.text, retained.metadata, retained.updated_at, retained.evidence_refs,
         retained.change_reason, retained.consolidated_from_id, retained.consolidated_from_revision
  FROM lucid_memory.memories AS memory
  CROSS JOIN LATERAL (
    SELECT 5 AS position, memory.previous_revision AS revision, memory.previous_text AS text,
           memory.previous_metadata AS metadata, memory.previous_updated_at AS updated_at,
           memory.previous_evidence_refs AS evidence_refs, memory.previous_change_reason AS change_reason,
           memory.previous_consolidated_id AS consolidated_from_id,
           memory.previous_consolidated_revision AS consolidated_from_revision
    UNION ALL
    SELECT 5 - older.ordinality, (older.snapshot ->> 'revision')::uuid, older.snapshot ->> 'text',
           older.snapshot -> 'metadata', (older.snapshot ->> 'updated_at')::timestamptz,
           CASE WHEN older.snapshot ? 'evidence_refs' THEN ARRAY(
             SELECT reference FROM jsonb_array_elements_text(older.snapshot -> 'evidence_refs')
               WITH ORDINALITY AS evidence(reference, ordinality) ORDER BY ordinality
           ) END,
           older.snapshot ->> 'change_reason', (older.snapshot #>> '{consolidated_from,id}')::uuid,
           (older.snapshot #>> '{consolidated_from,revision}')::uuid
    FROM jsonb_array_elements(memory.older_versions) WITH ORDINALITY AS older(snapshot, ordinality)
  ) AS retained
  WHERE memory.previous_revision IS NOT NULL;
EXCEPTION
  WHEN data_exception OR integrity_constraint_violation THEN
    RAISE EXCEPTION 'Retained revision data must be repaired before migration.';
END;
$backfill$;

ALTER TABLE lucid_memory.memories
  DROP COLUMN previous_revision,
  DROP COLUMN previous_text,
  DROP COLUMN previous_metadata,
  DROP COLUMN previous_updated_at,
  DROP COLUMN previous_evidence_refs,
  DROP COLUMN previous_change_reason,
  DROP COLUMN previous_consolidated_id,
  DROP COLUMN previous_consolidated_revision,
  DROP COLUMN older_versions;
