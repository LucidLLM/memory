import { limits, type ConsolidationPreview, type ConsolidationRecord, type JsonObject } from "@lucidllm/memory-contracts";
import { canonicalJson } from "./canonical.js";

type Candidate = {
  id: string;
  revision: string;
  text: string;
  metadata: JsonObject;
  source_ref: string | null;
  evidence_refs: string[] | null;
};

function reviewedRecord({ id, revision, source_ref, evidence_refs }: Candidate): ConsolidationRecord {
  return {
    id, revision,
    ...(source_ref === null ? {} : { source_ref }),
    ...(evidence_refs === null ? {} : { evidence_refs }),
  };
}

export function planConsolidation(keep: Candidate, remove: Candidate): ConsolidationPreview | undefined {
  if (keep.text !== remove.text || canonicalJson(keep.metadata) !== canonicalJson(remove.metadata)) return undefined;
  if (keep.source_ref !== null && remove.source_ref !== null && keep.source_ref !== remove.source_ref) return undefined;
  const sourceRef = keep.source_ref ?? remove.source_ref;
  const evidenceRefs = [...new Set([...(keep.evidence_refs ?? []), ...(remove.evidence_refs ?? [])])];
  if (evidenceRefs.length > limits.maxEvidenceRefs) return undefined;
  return {
    keep: reviewedRecord(keep),
    remove: reviewedRecord(remove),
    replacement: {
      text: keep.text, metadata: keep.metadata,
      ...(sourceRef === null ? {} : { source_ref: sourceRef }),
      ...(evidenceRefs.length === 0 ? {} : { evidence_refs: evidenceRefs }),
    },
  };
}
