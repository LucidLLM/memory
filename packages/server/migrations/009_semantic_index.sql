ALTER TABLE lucid_memory.memories
  ADD COLUMN embedding_revision uuid,
  ADD COLUMN embedding_identity text,
  ADD COLUMN embedding double precision[],
  ADD CONSTRAINT memory_embedding_is_current CHECK (
    (embedding_revision IS NULL AND embedding_identity IS NULL AND embedding IS NULL)
    OR (deleted_at IS NULL AND embedding_revision IS NOT NULL
      AND embedding_revision = coalesce(edit_revision, id)
      AND embedding_identity IS NOT NULL AND length(embedding_identity) = 64
      AND embedding IS NOT NULL AND cardinality(embedding) BETWEEN 2 AND 4096)
  ) NOT VALID;
