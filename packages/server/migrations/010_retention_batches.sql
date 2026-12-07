-- Keep a content-free marker for a successfully deleted set of reviewed revisions.
CREATE TABLE lucid_memory.retention_batches (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  batch text NOT NULL CHECK (batch COLLATE "C" ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (workspace_id, user_id, batch)
);
