-- Keep a scope-bound marker and a receipt without evidence IDs or memory content.
CREATE TABLE lucid_memory.evidence_withdrawals (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  evidence_hash text NOT NULL CHECK (evidence_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  review_hash text NOT NULL CHECK (review_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  deleted_ids uuid[] NOT NULL,
  kept_ids uuid[] NOT NULL,
  PRIMARY KEY (workspace_id, user_id, evidence_hash),
  CHECK (cardinality(deleted_ids) + cardinality(kept_ids) <= 100)
);
