CREATE TABLE lucid_memory.memories (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL,
  text text,
  metadata jsonb,
  created_at timestamptz(3) NOT NULL,
  updated_at timestamptz(3) NOT NULL,
  deleted_at timestamptz(3),
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, text)) STORED,
  PRIMARY KEY (workspace_id, user_id, id),
  CHECK (
    (deleted_at IS NULL AND text IS NOT NULL AND metadata IS NOT NULL AND jsonb_typeof(metadata) = 'object')
    OR (deleted_at IS NOT NULL AND text IS NULL AND metadata IS NULL)
  )
);

CREATE INDEX memories_scoped_page
  ON lucid_memory.memories (workspace_id, user_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX memories_live_search
  ON lucid_memory.memories USING gin (search_vector)
  WHERE deleted_at IS NULL;

CREATE TABLE lucid_memory.add_receipts (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  idempotency_key text NOT NULL,
  fingerprint text NOT NULL,
  memory_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL,
  PRIMARY KEY (workspace_id, user_id, idempotency_key),
  FOREIGN KEY (workspace_id, user_id, memory_id)
    REFERENCES lucid_memory.memories (workspace_id, user_id, id)
    DEFERRABLE INITIALLY DEFERRED
);
