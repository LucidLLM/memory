-- Existing snapshots have no caller-supplied reason.
ALTER TABLE lucid_memory.memories
  ADD COLUMN previous_change_reason text,
  ADD CONSTRAINT memory_previous_reason_bounded CHECK (
    previous_change_reason IS NULL OR (
      deleted_at IS NULL AND previous_revision IS NOT NULL
      AND octet_length(previous_change_reason) BETWEEN 1 AND 512
    )
  ) NOT VALID;
