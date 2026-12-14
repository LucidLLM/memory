CREATE TABLE lucid_memory.withdrawal_audit_events (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  sequence bigint NOT NULL CHECK (sequence > 0),
  format_version smallint NOT NULL CHECK (format_version = 1),
  operation text NOT NULL CHECK (operation = 'evidence.withdrawn'),
  occurred_at timestamptz(3) NOT NULL,
  principal_id text NOT NULL CHECK (principal_id COLLATE "C" ~ '^[A-Za-z0-9._~-]{1,128}$'),
  approval_digest text NOT NULL CHECK (approval_digest COLLATE "C" ~ '^[0-9a-f]{64}$'),
  effects jsonb NOT NULL CHECK (jsonb_typeof(effects) = 'array' AND jsonb_array_length(effects) <= 100),
  previous_hash text NOT NULL CHECK (previous_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  event_hash text NOT NULL CHECK (event_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (workspace_id, user_id, sequence),
  UNIQUE (workspace_id, user_id, sequence, approval_digest)
);

-- The null link preserves pre-pilot receipts without manufacturing audit history.
ALTER TABLE lucid_memory.evidence_withdrawals
  ADD COLUMN audit_sequence bigint,
  ADD CONSTRAINT evidence_withdrawal_audit_event
    FOREIGN KEY (workspace_id, user_id, audit_sequence, review_hash)
    REFERENCES lucid_memory.withdrawal_audit_events (workspace_id, user_id, sequence, approval_digest)
    NOT VALID;

CREATE UNIQUE INDEX evidence_withdrawal_one_receipt_per_event
  ON lucid_memory.evidence_withdrawals (workspace_id, user_id, audit_sequence)
  WHERE audit_sequence IS NOT NULL;
