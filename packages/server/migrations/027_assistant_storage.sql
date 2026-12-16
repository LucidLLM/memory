-- Only an explicit assignment creates a binding. A tombstone keeps its original key.
CREATE TABLE lucid_memory.assistant_keys (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  namespace text NOT NULL CHECK (namespace COLLATE "C" ~ '^[a-z0-9_-]{1,64}$'),
  key uuid NOT NULL CHECK (key::text COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  memory_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, user_id, namespace, key),
  UNIQUE (workspace_id, user_id, memory_id),
  -- Include the namespace in the receipt reference to reject mismatched bindings.
  UNIQUE (workspace_id, user_id, memory_id, namespace),
  FOREIGN KEY (workspace_id, user_id, memory_id)
    REFERENCES lucid_memory.memories (workspace_id, user_id, id)
);

CREATE TABLE lucid_memory.assistant_receipts (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  request_key_hash text NOT NULL CHECK (request_key_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  fingerprint text NOT NULL CHECK (fingerprint COLLATE "C" ~ '^[0-9a-f]{64}$'),
  namespace text NOT NULL,
  principal_id text NOT NULL CHECK (principal_id COLLATE "C" ~ '^[A-Za-z0-9._~-]{1,128}$'),
  actor text NOT NULL CHECK (actor COLLATE "C" ~ '^[A-Za-z0-9._~:-]{1,128}$'),
  outcome text NOT NULL CHECK (outcome IN ('created', 'corrected', 'deleted')),
  memory_id uuid NOT NULL,
  revision uuid NOT NULL,
  sequence bigint NOT NULL,
  CHECK (outcome <> 'created' OR revision = memory_id),
  PRIMARY KEY (workspace_id, user_id, request_key_hash),
  UNIQUE (workspace_id, user_id, sequence),
  FOREIGN KEY (workspace_id, user_id, memory_id, namespace)
    REFERENCES lucid_memory.assistant_keys (workspace_id, user_id, memory_id, namespace),
  FOREIGN KEY (workspace_id, user_id, sequence)
    REFERENCES lucid_memory.withdrawal_audit_events (workspace_id, user_id, sequence)
);
