-- Existing rows have NULL in the new column. Enforce the checks on new writes
-- without scanning the previous table under an exclusive migration lock.
ALTER TABLE lucid_memory.memories
  ADD COLUMN source_ref text,
  ADD CONSTRAINT memory_source_reference_format CHECK (
    source_ref IS NULL OR source_ref COLLATE "C" ~ '^[A-Za-z0-9._~-]{1,128}$'
  ) NOT VALID,
  ADD CONSTRAINT deleted_memory_has_no_source_reference CHECK (
    deleted_at IS NULL OR source_ref IS NULL
  ) NOT VALID;
