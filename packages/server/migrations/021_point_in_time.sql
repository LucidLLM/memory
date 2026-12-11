-- Legacy revisions have no effective interval and are kept for the existing history reads.
ALTER TABLE lucid_memory.memories
  ADD COLUMN history_at timestamptz(3) CHECK (isfinite(history_at) AND history_at >= created_at),
  ADD COLUMN history_tracked boolean NOT NULL DEFAULT false,
  ADD COLUMN history_cutoff timestamptz(3) CHECK (isfinite(history_cutoff)),
  ADD CONSTRAINT memory_history_live_boundary CHECK (
    NOT history_tracked OR (deleted_at IS NULL AND history_at IS NOT NULL)
  ),
  ADD CONSTRAINT memory_history_cutoff_boundary CHECK (
    history_cutoff IS NULL OR (history_at IS NOT NULL AND history_cutoff <= history_at)
  );

ALTER TABLE lucid_memory.memory_revisions
  ADD COLUMN history_from timestamptz(3),
  ADD COLUMN history_until timestamptz(3),
  ADD COLUMN history_source_ref text,
  ADD CONSTRAINT memory_revision_history_interval CHECK (
    (history_from IS NULL AND history_until IS NULL AND history_source_ref IS NULL) OR
    (history_from IS NOT NULL AND history_until IS NOT NULL AND
     isfinite(history_from) AND isfinite(history_until) AND history_from <= history_until)
  );
