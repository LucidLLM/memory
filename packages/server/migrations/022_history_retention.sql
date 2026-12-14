-- Existing predecessors keep the legacy, unset read deadline.
ALTER TABLE lucid_memory.memory_revisions
  ADD COLUMN history_expires_at timestamptz(3),
  ADD CONSTRAINT memory_revision_history_expiry CHECK (
    history_expires_at IS NULL OR
    (isfinite(history_expires_at) AND (history_until IS NULL OR history_expires_at > history_until))
  ) NOT VALID;
