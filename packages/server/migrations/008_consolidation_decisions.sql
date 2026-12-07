-- Previous revisions can identify the duplicate superseded by the transition.
ALTER TABLE lucid_memory.memories
  ADD COLUMN previous_consolidated_id uuid,
  ADD COLUMN previous_consolidated_revision uuid,
  ADD CONSTRAINT memory_previous_consolidation_complete CHECK (
    (previous_consolidated_id IS NULL AND previous_consolidated_revision IS NULL)
    OR (deleted_at IS NULL AND previous_revision IS NOT NULL AND previous_change_reason IS NULL
      AND previous_consolidated_id IS NOT NULL AND previous_consolidated_id <> id AND previous_consolidated_revision IS NOT NULL)
  ) NOT VALID;

-- Only immutable identifiers and the decision are retained for safe replay.
CREATE TABLE lucid_memory.consolidation_decisions (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  keep_id uuid NOT NULL,
  remove_id uuid NOT NULL,
  reviewed_keep_revision uuid NOT NULL,
  reviewed_remove_revision uuid NOT NULL,
  decision text NOT NULL,
  keep_revision uuid NOT NULL,
  PRIMARY KEY (workspace_id, user_id, keep_id, remove_id, reviewed_keep_revision, reviewed_remove_revision),
  CHECK (keep_id <> remove_id),
  CHECK ((decision = 'approve' AND keep_revision <> reviewed_keep_revision)
    OR (decision = 'reject' AND keep_revision = reviewed_keep_revision))
);
