"""Asynchronous transport and synchronous facade over an owned event loop."""

import asyncio
import builtins
from collections.abc import Callable, Coroutine
from typing import Any, Literal, Self

import httpx

from . import wire
from .models import (
    AssistantApplyReceipt, AssistantResolveResult, AssistantTarget, AuditEvent, AuditEventHeader, ConsolidationCandidates, ConsolidationDecision, ConsolidationDecisionReceipt, ConsolidationPreview, DerivedProfile, EvidenceLookupPage,
    EvidenceWithdrawalPreview, EvidenceWithdrawalReceipt, EvidenceWithdrawalTarget, FilteredSemanticIndexCoverage, HistoryHoldReceipt, HistoryPruneReceipt, JsonObject, Memory, MemoryApiError, MetadataEquals, Page, Patch, PreviousResult,
    Receipt, RetentionApplyReceipt, RetentionPreview, RetentionTarget, RevisionHistoryResult, SearchMode, SearchResult, SemanticIndexCoverage, SemanticIndexReceipt, Status,
)
from .wire import UNSET, RequestSpec, Unset


class AsyncMemoryClient:
    """Use within one asyncio event loop. Owns only the HTTPX transport it creates."""

    def __init__(
        self, *, base_url: str, api_key: str, timeout: float = 10,
        transport: httpx.AsyncBaseTransport | None = None, client: httpx.AsyncClient | None = None,
    ) -> None:
        valid = False
        if transport is None or client is None:
            try:
                base, budget = wire.settings(base_url, api_key, timeout)
                httpx.URL(base)
                valid = True
            except (ValueError, TypeError, OverflowError, httpx.InvalidURL):
                pass
        if not valid:
            raise MemoryApiError("validation")
        self._base_url = base
        self._timeout = budget
        self._api_key = api_key
        self._http = client
        self._owns_transport = client is None and transport is None
        self._transport = transport
        self._closed = False

    async def _request[T](self, build: Callable[..., RequestSpec[T]], *fields: object, timeout: float | None) -> T:
        if self._closed:
            raise MemoryApiError("validation")
        try:
            budget = self._timeout if timeout is None else wire.deadline(timeout)
            spec = build(*fields)
        except (ValueError, TypeError, OverflowError, RecursionError):
            pass
        else:
            return await self._send(spec, budget)
        raise MemoryApiError("validation")

    async def _send[T](self, spec: RequestSpec[T], budget: float) -> T:
        loop = asyncio.get_running_loop()
        expires = loop.time() + budget
        read = spec.read_only
        error: MemoryApiError
        try:
            async with asyncio.timeout_at(expires):
                headers = {"Accept": "application/json"}
                if spec.protected:
                    headers["Authorization"] = "Bearer " + self._api_key
                if spec.key:
                    headers["Idempotency-Key"] = spec.key
                request = httpx.Request(
                    spec.method, self._base_url + spec.path, headers=headers, json=spec.body,
                    extensions={"timeout": httpx.Timeout(budget).as_dict()},
                )
                if self._http is not None:
                    response = await self._http.send(request, auth=None, follow_redirects=False, stream=True)
                else:
                    if self._transport is None:
                        self._transport = httpx.AsyncHTTPTransport(trust_env=False)
                    response = await self._transport.handle_async_request(request)
                try:
                    raw = b"" if 300 <= response.status_code < 400 else await response.aread()
                    result = wire.decode(spec, response.status_code, response.headers.get("x-request-id", ""),
                                         response.headers.get("content-type", ""), raw)
                finally:
                    await response.aclose()
                if loop.time() >= expires:
                    raise TimeoutError
                return result
        except MemoryApiError as failure:
            error = failure
        except (TimeoutError, httpx.TimeoutException):
            error = MemoryApiError("timeout", retryable=read)
        except httpx.RemoteProtocolError as failure:
            # HTTPX 0.28.1 can parse Location while returning an unfollowed redirect.
            error = (MemoryApiError("redirect") if isinstance(failure.__context__, httpx.InvalidURL)
                     else MemoryApiError("network", retryable=read))
        except Exception:
            error = MemoryApiError("network", retryable=read)
        raise error

    async def health(self, *, timeout: float | None = None) -> Status:
        return await self._request(wire.health, timeout=timeout)

    async def ready(self, *, timeout: float | None = None) -> Status:
        return await self._request(wire.ready, timeout=timeout)

    async def add(
        self, *, user_id: str, text: str, metadata: JsonObject | Unset = UNSET, source_ref: str | Unset = UNSET,
        evidence_refs: list[str] | Unset = UNSET,
        idempotency_key: str | Unset = UNSET, timeout: float | None = None,
    ) -> Receipt:
        return await self._request(wire.add, user_id, text, metadata, source_ref, evidence_refs, idempotency_key, timeout=timeout)

    async def list(
        self, *, user_id: str, limit: int | Unset = UNSET, cursor: str | Unset = UNSET, timeout: float | None = None,
    ) -> Page:
        return await self._request(wire.listing, user_id, limit, cursor, timeout=timeout)

    async def search(
        self, *, user_id: str, query: str, limit: int | Unset = UNSET,
        source_ref: str | Unset = UNSET, created_from: str | Unset = UNSET,
        metadata_equals: MetadataEquals | Unset = UNSET, explain: bool | Unset = UNSET,
        mode: SearchMode | Unset = UNSET, timeout: float | None = None,
    ) -> SearchResult:
        return await self._request(wire.search, user_id, query, limit, source_ref, created_from, metadata_equals, explain, mode, timeout=timeout)

    async def semantic_index_coverage(self, *, user_id: str, timeout: float | None = None) -> SemanticIndexCoverage:
        return await self._request(wire.semantic_index_coverage, user_id, timeout=timeout)

    async def filtered_semantic_index_coverage(
        self, *, user_id: str, source_ref: str | Unset = UNSET, created_from: str | Unset = UNSET,
        metadata_equals: MetadataEquals | Unset = UNSET, timeout: float | None = None,
    ) -> FilteredSemanticIndexCoverage:
        return await self._request(wire.filtered_semantic_index_coverage, user_id, source_ref, created_from,
                                   metadata_equals, timeout=timeout)

    async def index_memory(
        self, *, user_id: str, id: str, if_revision: str, timeout: float | None = None,
    ) -> SemanticIndexReceipt:
        return await self._request(wire.index_memory, user_id, id, if_revision, timeout=timeout)

    async def apply_retention(
        self, *, user_id: str, created_through: str, items: builtins.list[RetentionTarget],
        source_ref: str | Unset = UNSET, metadata_equals: MetadataEquals | Unset = UNSET, timeout: float | None = None,
    ) -> RetentionApplyReceipt:
        return await self._request(wire.apply_retention, user_id, created_through, items, source_ref,
                                   metadata_equals, timeout=timeout)

    async def prune_history(
        self, *, user_id: str, idempotency_key: str, timeout: float | None = None,
    ) -> HistoryPruneReceipt:
        return await self._request(wire.prune_history, user_id, idempotency_key, timeout=timeout)

    async def set_history_hold(
        self, *, user_id: str, held: bool, idempotency_key: str, timeout: float | None = None,
    ) -> HistoryHoldReceipt:
        return await self._request(wire.set_history_hold, user_id, held, idempotency_key, timeout=timeout)

    async def refresh_profile(
        self, *, user_id: str, keys: builtins.list[str], timeout: float | None = None,
    ) -> DerivedProfile:
        return await self._request(wire.refresh_profile, user_id, keys, timeout=timeout)

    async def lookup_evidence(
        self, *, user_id: str, evidence_ref: str, limit: int | Unset = UNSET, cursor: str | Unset = UNSET,
        timeout: float | None = None,
    ) -> EvidenceLookupPage:
        return await self._request(wire.lookup_evidence, user_id, evidence_ref, limit, cursor, timeout=timeout)

    async def preview_evidence_withdrawal(
        self, *, user_id: str, evidence_ref: str, timeout: float | None = None,
    ) -> EvidenceWithdrawalPreview:
        return await self._request(wire.preview_evidence_withdrawal, user_id, evidence_ref, timeout=timeout)

    async def apply_evidence_withdrawal(
        self, *, user_id: str, evidence_ref: str, review_token: str, items: builtins.list[EvidenceWithdrawalTarget],
        actor: str | Unset = UNSET, timeout: float | None = None,
    ) -> EvidenceWithdrawalReceipt:
        return await self._request(wire.apply_evidence_withdrawal, user_id, evidence_ref, review_token, items, actor,
                                   timeout=timeout)

    async def preview_retention(
        self, *, user_id: str, created_through: str, limit: int | Unset = UNSET, cursor: str | None | Unset = UNSET,
        source_ref: str | Unset = UNSET, metadata_equals: MetadataEquals | Unset = UNSET, timeout: float | None = None,
    ) -> RetentionPreview:
        return await self._request(wire.preview_retention, user_id, created_through, limit, source_ref,
                                   metadata_equals, cursor, timeout=timeout)

    async def discover_consolidation_candidates(self, *, user_id: str, timeout: float | None = None) -> ConsolidationCandidates:
        return await self._request(wire.discover_consolidation_candidates, user_id, timeout=timeout)

    async def preview_consolidation(
        self, *, user_id: str, keep_id: str, remove_id: str, timeout: float | None = None,
    ) -> ConsolidationPreview:
        return await self._request(wire.preview_consolidation, user_id, keep_id, remove_id, timeout=timeout)

    async def decide_consolidation(
        self, *, user_id: str, keep_id: str, remove_id: str, keep_revision: str, remove_revision: str,
        decision: ConsolidationDecision, timeout: float | None = None,
    ) -> ConsolidationDecisionReceipt:
        return await self._request(wire.decide_consolidation, user_id, keep_id, remove_id,
                                   keep_revision, remove_revision, decision, timeout=timeout)

    async def get(
        self, *, user_id: str, id: str, as_of: str | wire.Unset = wire.UNSET, timeout: float | None = None,
    ) -> Memory:
        return await self._request(wire.get, user_id, id, as_of, timeout=timeout)

    async def resolve_assistant_key(
        self, *, user_id: str, namespace: str, key: str, timeout: float | None = None,
    ) -> AssistantResolveResult:
        return await self._request(wire.resolve_assistant_key, user_id, namespace, key, timeout=timeout)

    async def apply_assistant_write(
        self, *, user_id: str, namespace: str, key: str, actor: str, expires_at: str, action: Literal["put", "delete"],
        expected: Literal["absent"] | AssistantTarget, idempotency_key: str, text: str | Unset = UNSET,
        timeout: float | None = None,
    ) -> AssistantApplyReceipt:
        return await self._request(wire.apply_assistant_write, user_id, namespace, key, actor, expires_at,
                                   action, expected, idempotency_key, text, timeout=timeout)

    async def get_audit_event_range(
        self, *, user_id: str, start_sequence: str, end_sequence: str, timeout: float | None = None,
    ) -> builtins.list[AuditEvent]:
        return await self._request(wire.get_audit_event_range, user_id, start_sequence, end_sequence, timeout=timeout)

    async def get_audit_event_header(self, *, user_id: str, sequence: str, timeout: float | None = None) -> AuditEventHeader:
        return await self._request(wire.get_audit_event_header, user_id, sequence, timeout=timeout)

    async def previous(self, *, user_id: str, id: str, timeout: float | None = None) -> PreviousResult:
        return await self._request(wire.previous, user_id, id, timeout=timeout)

    async def history(self, *, user_id: str, id: str, timeout: float | None = None) -> RevisionHistoryResult:
        return await self._request(wire.history, user_id, id, timeout=timeout)

    async def update(self, *, user_id: str, id: str, patch: Patch, timeout: float | None = None) -> Memory:
        return await self._request(wire.update, user_id, id, patch, timeout=timeout)

    async def erase_memory(
        self, *, user_id: str, id: str, if_revision: str, idempotency_key: str, timeout: float | None = None,
    ) -> None:
        await self._request(wire.erase_memory, user_id, id, if_revision, idempotency_key, timeout=timeout)

    async def delete(self, *, user_id: str, id: str, timeout: float | None = None) -> None:
        return await self._request(wire.delete, user_id, id, timeout=timeout)

    async def __aenter__(self) -> Self:
        if self._closed:
            raise MemoryApiError("validation")
        return self

    async def __aexit__(self, *_exc: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._owns_transport and self._transport is not None:
            await self._transport.aclose()


class MemoryClient:
    """Synchronous client. Use and close from one thread outside a running event loop."""

    def __init__(
        self, *, base_url: str, api_key: str, timeout: float = 10,
        transport: httpx.AsyncBaseTransport | None = None, client: httpx.AsyncClient | None = None,
    ) -> None:
        self._async = AsyncMemoryClient(base_url=base_url, api_key=api_key, timeout=timeout, transport=transport, client=client)
        self._runner: asyncio.Runner | None = None
        self._closed = False

    @staticmethod
    def _check_loop() -> None:
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        raise MemoryApiError("validation")

    def _run[T](self, method: Callable[..., Coroutine[Any, Any, T]], **options: object) -> T:
        self._check_loop()
        if self._closed:
            raise MemoryApiError("validation")
        if self._runner is None:
            self._runner = asyncio.Runner()
        return self._runner.run(method(**options))

    def health(self, *, timeout: float | None = None) -> Status:
        return self._run(self._async.health, timeout=timeout)

    def ready(self, *, timeout: float | None = None) -> Status:
        return self._run(self._async.ready, timeout=timeout)

    def add(
        self, *, user_id: str, text: str, metadata: JsonObject | Unset = UNSET, source_ref: str | Unset = UNSET,
        evidence_refs: list[str] | Unset = UNSET,
        idempotency_key: str | Unset = UNSET, timeout: float | None = None,
    ) -> Receipt:
        return self._run(self._async.add, user_id=user_id, text=text, metadata=metadata, source_ref=source_ref,
                         evidence_refs=evidence_refs, idempotency_key=idempotency_key, timeout=timeout)

    def list(self, *, user_id: str, limit: int | Unset = UNSET, cursor: str | Unset = UNSET, timeout: float | None = None) -> Page:
        return self._run(self._async.list, user_id=user_id, limit=limit, cursor=cursor, timeout=timeout)

    def search(
        self, *, user_id: str, query: str, limit: int | Unset = UNSET,
        source_ref: str | Unset = UNSET, created_from: str | Unset = UNSET,
        metadata_equals: MetadataEquals | Unset = UNSET, explain: bool | Unset = UNSET,
        mode: SearchMode | Unset = UNSET, timeout: float | None = None,
    ) -> SearchResult:
        return self._run(self._async.search, user_id=user_id, query=query, limit=limit, source_ref=source_ref,
                         created_from=created_from, metadata_equals=metadata_equals, explain=explain, mode=mode, timeout=timeout)

    def semantic_index_coverage(self, *, user_id: str, timeout: float | None = None) -> SemanticIndexCoverage:
        return self._run(self._async.semantic_index_coverage, user_id=user_id, timeout=timeout)

    def filtered_semantic_index_coverage(
        self, *, user_id: str, source_ref: str | Unset = UNSET, created_from: str | Unset = UNSET,
        metadata_equals: MetadataEquals | Unset = UNSET, timeout: float | None = None,
    ) -> FilteredSemanticIndexCoverage:
        return self._run(self._async.filtered_semantic_index_coverage, user_id=user_id, source_ref=source_ref,
                         created_from=created_from, metadata_equals=metadata_equals, timeout=timeout)

    def index_memory(
        self, *, user_id: str, id: str, if_revision: str, timeout: float | None = None,
    ) -> SemanticIndexReceipt:
        return self._run(self._async.index_memory, user_id=user_id, id=id, if_revision=if_revision, timeout=timeout)

    def apply_retention(
        self, *, user_id: str, created_through: str, items: builtins.list[RetentionTarget],
        source_ref: str | Unset = UNSET, metadata_equals: MetadataEquals | Unset = UNSET, timeout: float | None = None,
    ) -> RetentionApplyReceipt:
        return self._run(self._async.apply_retention, user_id=user_id, created_through=created_through, items=items,
                         source_ref=source_ref, metadata_equals=metadata_equals, timeout=timeout)

    def prune_history(
        self, *, user_id: str, idempotency_key: str, timeout: float | None = None,
    ) -> HistoryPruneReceipt:
        return self._run(self._async.prune_history, user_id=user_id, idempotency_key=idempotency_key, timeout=timeout)

    def set_history_hold(
        self, *, user_id: str, held: bool, idempotency_key: str, timeout: float | None = None,
    ) -> HistoryHoldReceipt:
        return self._run(self._async.set_history_hold, user_id=user_id, held=held,
                         idempotency_key=idempotency_key, timeout=timeout)

    def refresh_profile(
        self, *, user_id: str, keys: builtins.list[str], timeout: float | None = None,
    ) -> DerivedProfile:
        return self._run(self._async.refresh_profile, user_id=user_id, keys=keys, timeout=timeout)

    def lookup_evidence(
        self, *, user_id: str, evidence_ref: str, limit: int | Unset = UNSET, cursor: str | Unset = UNSET,
        timeout: float | None = None,
    ) -> EvidenceLookupPage:
        return self._run(self._async.lookup_evidence, user_id=user_id, evidence_ref=evidence_ref, limit=limit,
                         cursor=cursor, timeout=timeout)

    def preview_evidence_withdrawal(
        self, *, user_id: str, evidence_ref: str, timeout: float | None = None,
    ) -> EvidenceWithdrawalPreview:
        return self._run(self._async.preview_evidence_withdrawal, user_id=user_id, evidence_ref=evidence_ref,
                         timeout=timeout)

    def apply_evidence_withdrawal(
        self, *, user_id: str, evidence_ref: str, review_token: str, items: builtins.list[EvidenceWithdrawalTarget],
        actor: str | Unset = UNSET, timeout: float | None = None,
    ) -> EvidenceWithdrawalReceipt:
        return self._run(self._async.apply_evidence_withdrawal, user_id=user_id, evidence_ref=evidence_ref,
                         review_token=review_token, items=items, actor=actor, timeout=timeout)

    def preview_retention(
        self, *, user_id: str, created_through: str, limit: int | Unset = UNSET, cursor: str | None | Unset = UNSET,
        source_ref: str | Unset = UNSET, metadata_equals: MetadataEquals | Unset = UNSET, timeout: float | None = None,
    ) -> RetentionPreview:
        return self._run(self._async.preview_retention, user_id=user_id, created_through=created_through, limit=limit,
                         cursor=cursor, source_ref=source_ref, metadata_equals=metadata_equals, timeout=timeout)

    def discover_consolidation_candidates(self, *, user_id: str, timeout: float | None = None) -> ConsolidationCandidates:
        return self._run(self._async.discover_consolidation_candidates, user_id=user_id, timeout=timeout)

    def preview_consolidation(
        self, *, user_id: str, keep_id: str, remove_id: str, timeout: float | None = None,
    ) -> ConsolidationPreview:
        return self._run(self._async.preview_consolidation, user_id=user_id, keep_id=keep_id, remove_id=remove_id, timeout=timeout)

    def decide_consolidation(
        self, *, user_id: str, keep_id: str, remove_id: str, keep_revision: str, remove_revision: str,
        decision: ConsolidationDecision, timeout: float | None = None,
    ) -> ConsolidationDecisionReceipt:
        return self._run(self._async.decide_consolidation, user_id=user_id, keep_id=keep_id, remove_id=remove_id,
                         keep_revision=keep_revision, remove_revision=remove_revision, decision=decision, timeout=timeout)

    def get(
        self, *, user_id: str, id: str, as_of: str | wire.Unset = wire.UNSET, timeout: float | None = None,
    ) -> Memory:
        return self._run(self._async.get, user_id=user_id, id=id, as_of=as_of, timeout=timeout)

    def resolve_assistant_key(
        self, *, user_id: str, namespace: str, key: str, timeout: float | None = None,
    ) -> AssistantResolveResult:
        return self._run(self._async.resolve_assistant_key, user_id=user_id, namespace=namespace, key=key, timeout=timeout)

    def apply_assistant_write(
        self, *, user_id: str, namespace: str, key: str, actor: str, expires_at: str, action: Literal["put", "delete"],
        expected: Literal["absent"] | AssistantTarget, idempotency_key: str, text: str | Unset = UNSET,
        timeout: float | None = None,
    ) -> AssistantApplyReceipt:
        return self._run(self._async.apply_assistant_write, user_id=user_id, namespace=namespace, key=key, actor=actor,
                         expires_at=expires_at, action=action, expected=expected, idempotency_key=idempotency_key,
                         text=text, timeout=timeout)

    def get_audit_event_range(
        self, *, user_id: str, start_sequence: str, end_sequence: str, timeout: float | None = None,
    ) -> builtins.list[AuditEvent]:
        return self._run(self._async.get_audit_event_range, user_id=user_id, start_sequence=start_sequence,
                         end_sequence=end_sequence, timeout=timeout)

    def get_audit_event_header(self, *, user_id: str, sequence: str, timeout: float | None = None) -> AuditEventHeader:
        return self._run(self._async.get_audit_event_header, user_id=user_id, sequence=sequence, timeout=timeout)

    def previous(self, *, user_id: str, id: str, timeout: float | None = None) -> PreviousResult:
        return self._run(self._async.previous, user_id=user_id, id=id, timeout=timeout)

    def history(self, *, user_id: str, id: str, timeout: float | None = None) -> RevisionHistoryResult:
        return self._run(self._async.history, user_id=user_id, id=id, timeout=timeout)

    def update(self, *, user_id: str, id: str, patch: Patch, timeout: float | None = None) -> Memory:
        return self._run(self._async.update, user_id=user_id, id=id, patch=patch, timeout=timeout)

    def erase_memory(
        self, *, user_id: str, id: str, if_revision: str, idempotency_key: str, timeout: float | None = None,
    ) -> None:
        self._run(self._async.erase_memory, user_id=user_id, id=id, if_revision=if_revision,
                  idempotency_key=idempotency_key, timeout=timeout)

    def delete(self, *, user_id: str, id: str, timeout: float | None = None) -> None:
        return self._run(self._async.delete, user_id=user_id, id=id, timeout=timeout)

    def __enter__(self) -> Self:
        if self._closed:
            raise MemoryApiError("validation")
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def close(self) -> None:
        if self._closed:
            return
        self._check_loop()
        self._closed = True
        if self._runner is not None:
            try:
                self._runner.run(self._async.aclose())
            finally:
                self._runner.close()
