-- References are optional claims about one revision. Existing revisions have none.
ALTER TABLE lucid_memory.memories
  ADD COLUMN evidence_refs text[],
  ADD COLUMN previous_evidence_refs text[],
  ADD CONSTRAINT memory_evidence_refs_bounded CHECK (
    evidence_refs IS NULL OR (
      deleted_at IS NULL AND cardinality(evidence_refs) BETWEEN 1 AND 8
    )
  ) NOT VALID,
  ADD CONSTRAINT memory_previous_evidence_refs_bounded CHECK (
    previous_evidence_refs IS NULL OR (
      deleted_at IS NULL AND previous_revision IS NOT NULL
      AND cardinality(previous_evidence_refs) BETWEEN 1 AND 8
    )
  ) NOT VALID;
