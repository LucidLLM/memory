"""Asynchronous transport and synchronous facade over an owned event loop."""

import asyncio
from collections.abc import Callable, Coroutine
from typing import Any, Self

import httpx

from . import wire
from .models import JsonObject, Memory, MemoryApiError, MetadataEquals, Page, Patch, PreviousResult, Receipt, SearchResult, Status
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
        read = spec.method == "GET" or spec.path == "/v1/memories/search"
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
        idempotency_key: str | Unset = UNSET, timeout: float | None = None,
    ) -> Receipt:
        return await self._request(wire.add, user_id, text, metadata, source_ref, idempotency_key, timeout=timeout)

    async def list(
        self, *, user_id: str, limit: int | Unset = UNSET, cursor: str | Unset = UNSET, timeout: float | None = None,
    ) -> Page:
        return await self._request(wire.listing, user_id, limit, cursor, timeout=timeout)

    async def search(
        self, *, user_id: str, query: str, limit: int | Unset = UNSET,
        source_ref: str | Unset = UNSET, created_from: str | Unset = UNSET,
        metadata_equals: MetadataEquals | Unset = UNSET, explain: bool | Unset = UNSET, timeout: float | None = None,
    ) -> SearchResult:
        return await self._request(wire.search, user_id, query, limit, source_ref, created_from, metadata_equals, explain, timeout=timeout)

    async def get(self, *, user_id: str, id: str, timeout: float | None = None) -> Memory:
        return await self._request(wire.get, user_id, id, timeout=timeout)

    async def previous(self, *, user_id: str, id: str, timeout: float | None = None) -> PreviousResult:
        return await self._request(wire.previous, user_id, id, timeout=timeout)

    async def update(self, *, user_id: str, id: str, patch: Patch, timeout: float | None = None) -> Memory:
        return await self._request(wire.update, user_id, id, patch, timeout=timeout)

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
        idempotency_key: str | Unset = UNSET, timeout: float | None = None,
    ) -> Receipt:
        return self._run(self._async.add, user_id=user_id, text=text, metadata=metadata, source_ref=source_ref,
                         idempotency_key=idempotency_key, timeout=timeout)

    def list(self, *, user_id: str, limit: int | Unset = UNSET, cursor: str | Unset = UNSET, timeout: float | None = None) -> Page:
        return self._run(self._async.list, user_id=user_id, limit=limit, cursor=cursor, timeout=timeout)

    def search(
        self, *, user_id: str, query: str, limit: int | Unset = UNSET,
        source_ref: str | Unset = UNSET, created_from: str | Unset = UNSET,
        metadata_equals: MetadataEquals | Unset = UNSET, explain: bool | Unset = UNSET, timeout: float | None = None,
    ) -> SearchResult:
        return self._run(self._async.search, user_id=user_id, query=query, limit=limit, source_ref=source_ref,
                         created_from=created_from, metadata_equals=metadata_equals, explain=explain, timeout=timeout)

    def get(self, *, user_id: str, id: str, timeout: float | None = None) -> Memory:
        return self._run(self._async.get, user_id=user_id, id=id, timeout=timeout)

    def previous(self, *, user_id: str, id: str, timeout: float | None = None) -> PreviousResult:
        return self._run(self._async.previous, user_id=user_id, id=id, timeout=timeout)

    def update(self, *, user_id: str, id: str, patch: Patch, timeout: float | None = None) -> Memory:
        return self._run(self._async.update, user_id=user_id, id=id, patch=patch, timeout=timeout)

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
