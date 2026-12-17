"""Run from a clean consumer using the installed artifact and its metadata."""

from importlib.metadata import distribution
from pathlib import Path
import socket
import sys
import threading

attempts = 0


def forbid_side_effect(*_args, **_kwargs):
    global attempts
    attempts += 1
    raise AssertionError("Public import attempted to start networking or a thread.")


socket.socket.connect = forbid_side_effect
socket.create_connection = forbid_side_effect
threading.Thread.start = forbid_side_effect

import lucidllm_memory

assert attempts == 0
assert set(lucidllm_memory.__all__) == {
    "AssistantApplyReceipt", "AssistantResolveResult", "AssistantTarget", "AsyncMemoryClient", "AuditEffect", "AuditEvent", "AuditEventHeader", "ConsolidationCandidates", "ConsolidationDecision", "ConsolidationDecisionReceipt", "ConsolidationLineage", "ConsolidationPreview", "ConsolidationRecord", "ConsolidationReplacement", "DerivedProfile", "EvidenceLookupPage", "EvidenceMatch",
    "EvidenceWithdrawalItem", "EvidenceWithdrawalPreview", "EvidenceWithdrawalReceipt", "EvidenceWithdrawalTarget", "FilteredSemanticIndexCoverage", "FailureKind", "HistoryHoldReceipt", "HistoryPruneReceipt", "Json", "JsonObject", "Memory", "MemoryApiError",
    "MemoryClient", "MetadataEquals", "Page", "Patch", "PreviousResult", "PreviousVersion", "ProfileAttribute", "ProfileEvidence", "Receipt",
    "RetentionApplyReceipt", "RetentionCandidate", "RetentionPreview", "RetentionTarget", "RevisionHistoryResult", "SearchExplanation", "SearchMode", "SearchResult", "SemanticIndexCoverage", "SemanticIndexReceipt", "Status", "scaffold_state",
}
assert callable(lucidllm_memory.MemoryClient) and callable(lucidllm_memory.AsyncMemoryClient)
assert callable(lucidllm_memory.MemoryClient.resolve_assistant_key)
assert callable(lucidllm_memory.AsyncMemoryClient.resolve_assistant_key)
assert callable(lucidllm_memory.MemoryClient.apply_assistant_write)
assert callable(lucidllm_memory.AsyncMemoryClient.apply_assistant_write)
assert lucidllm_memory.AssistantTarget.__required_keys__ == {"id", "revision"}
assert callable(lucidllm_memory.MemoryClient.get_audit_event_range)
assert callable(lucidllm_memory.AsyncMemoryClient.get_audit_event_range)
assert callable(lucidllm_memory.MemoryClient.get_audit_event_header)
assert callable(lucidllm_memory.AsyncMemoryClient.get_audit_event_header)
assert callable(lucidllm_memory.MemoryClient.erase_memory)
assert callable(lucidllm_memory.AsyncMemoryClient.erase_memory)
assert callable(lucidllm_memory.MemoryClient.prune_history)
assert callable(lucidllm_memory.AsyncMemoryClient.prune_history)
assert callable(lucidllm_memory.MemoryClient.set_history_hold)
assert callable(lucidllm_memory.AsyncMemoryClient.set_history_hold)
assert lucidllm_memory.MetadataEquals.__required_keys__ == {"key", "value"}
assert lucidllm_memory.RetentionTarget.__required_keys__ == {"id", "revision"}
assert lucidllm_memory.EvidenceWithdrawalTarget.__required_keys__ == {"id", "revision"}
assert distribution("httpx").version == "0.28.1"
assert Path(sys.modules["httpx"].__file__).is_relative_to(Path(sys.prefix))
assert lucidllm_memory.scaffold_state == "scaffold"
module_path = Path(lucidllm_memory.__file__)
assert module_path.is_relative_to(Path(sys.prefix))
assert module_path.with_name("py.typed").is_file()
metadata = distribution("lucidllm-memory").metadata
assert metadata["Name"] == "lucidllm-memory"
assert metadata["Version"] == sys.argv[1]
assert metadata["Summary"]
assert metadata["Requires-Python"] == ">=3.12"
assert metadata["License-Expression"] == "Apache-2.0"
