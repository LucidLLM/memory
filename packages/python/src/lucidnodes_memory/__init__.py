"""Public TypeScript-compatible HTTP models and clients for Lucid Nodes Memory."""

from typing import Final, Literal

from .client import AsyncMemoryClient, MemoryClient
from .models import FailureKind, Json, JsonObject, Memory, MemoryApiError, Page, Patch, Receipt, SearchResult, Status

scaffold_state: Final[Literal["scaffold"]] = "scaffold"

__all__ = [
    "AsyncMemoryClient", "FailureKind", "Json", "JsonObject", "Memory", "MemoryApiError",
    "MemoryClient", "Page", "Patch", "Receipt", "SearchResult", "Status", "scaffold_state",
]
