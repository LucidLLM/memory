CREATE TABLE lucid_memory.lexical_recall_receipts (
  request_id uuid PRIMARY KEY,
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  principal_id text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  revision_ids uuid[] NOT NULL CHECK (
    cardinality(revision_ids) <= 100
    AND CASE WHEN coalesce(array_ndims(revision_ids), 1) = 1
      THEN array_position(revision_ids, NULL) IS NULL ELSE false END
  )
);
