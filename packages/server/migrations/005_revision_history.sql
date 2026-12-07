-- Keep the immediate predecessor in the original columns. No backfill is needed.
ALTER TABLE lucid_memory.memories
  ADD COLUMN older_versions jsonb,
  ADD CONSTRAINT memory_older_versions_bounded CHECK (
    older_versions IS NULL OR (
      deleted_at IS NULL AND previous_revision IS NOT NULL AND
      CASE WHEN jsonb_typeof(older_versions) = 'array'
        THEN jsonb_array_length(older_versions) BETWEEN 1 AND 4 ELSE false END
    )
  ) NOT VALID;
