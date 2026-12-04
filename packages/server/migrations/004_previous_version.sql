-- Existing memories start with no retained snapshot.
ALTER TABLE lucid_memory.memories
  ADD COLUMN previous_revision uuid,
  ADD COLUMN previous_text text,
  ADD COLUMN previous_metadata jsonb,
  ADD COLUMN previous_updated_at timestamptz(3),
  ADD CONSTRAINT memory_previous_version_complete CHECK (
    (previous_revision IS NULL AND previous_text IS NULL AND previous_metadata IS NULL AND previous_updated_at IS NULL)
    OR (deleted_at IS NULL AND previous_revision IS NOT NULL AND previous_text IS NOT NULL
      AND previous_metadata IS NOT NULL AND jsonb_typeof(previous_metadata) = 'object' AND previous_updated_at IS NOT NULL)
  ) NOT VALID;
