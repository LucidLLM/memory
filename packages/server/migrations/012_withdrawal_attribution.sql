-- Existing receipts predate attribution and keep both fields null.
ALTER TABLE lucid_memory.evidence_withdrawals
  ADD COLUMN principal_id text,
  ADD COLUMN actor text,
  ADD CONSTRAINT evidence_withdrawal_attribution_format CHECK (
    (principal_id IS NULL OR principal_id COLLATE "C" ~ '^[A-Za-z0-9._~-]{1,128}$')
    AND (actor IS NULL OR (principal_id IS NOT NULL AND actor COLLATE "C" ~ '^[A-Za-z0-9._~:-]{1,128}$'))
  ) NOT VALID;
