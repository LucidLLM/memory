-- Existing rows start with a NULL edit revision. Live records use their ID
-- as their first revision, and tombstones need no stored revision.
ALTER TABLE lucid_memory.memories
  ADD COLUMN edit_revision uuid,
  ADD CONSTRAINT deleted_memory_has_no_edit_revision CHECK (
    deleted_at IS NULL OR edit_revision IS NULL
  ) NOT VALID;
