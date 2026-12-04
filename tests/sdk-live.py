"""Exercise installed Python distributions only against the harness-owned service."""

import asyncio
from datetime import timedelta
import json
import os
from pathlib import Path
import sys

import lucidnodes_memory as sdk

assert Path(sdk.__file__).is_relative_to(Path(sys.prefix))
SETTINGS = {"base_url": os.environ["SDK_BASE_URL"], "api_key": os.environ["SDK_API_KEY"]}
USER = "fixture-sdk-shared"
NODE_ID = os.environ["SDK_NODE_ID"]
PYTHON_TEXT = "syntheticpython"
PYTHON_SOURCE = "From.Python-1"
NODE_SOURCE = "From.TypeScript-1"
PYTHON_KEY = "sdk-fixture-python"
PYTHON_METADATA = {"PythonKey": ["one", 2], "Live.Python": ""}


async def write():
    async with sdk.AsyncMemoryClient(**SETTINGS) as client:
        receipt = await client.add(user_id=USER, text=PYTHON_TEXT, metadata=PYTHON_METADATA, source_ref=PYTHON_SOURCE, idempotency_key=PYTHON_KEY)
        assert (await client.get(user_id=USER, id=NODE_ID)).text == "syntheticpatchedbyPython"
        created = await client.get(user_id=USER, id=receipt.id)
        assert created.revision
        revised = await client.update(user_id=USER, id=receipt.id,
                                      patch={"metadata": PYTHON_METADATA, "if_revision": created.revision})
        assert revised.revision and revised.revision != created.revision
        assert any(item.id == receipt.id and item.revision == revised.revision
                   for item in (await client.list(user_id=USER)).items)
        try:
            await client.get(user_id="fixture-sdk-other", id=receipt.id)
        except sdk.MemoryApiError as failure:
            assert failure.status == 404 and failure.code == "not_found" and failure.request_id
        else:
            raise AssertionError("Record appeared outside its scope.")
        try:
            await client.add(user_id=USER, text="synthetic changed", metadata=PYTHON_METADATA, idempotency_key=PYTHON_KEY)
        except sdk.MemoryApiError as failure:
            assert failure.status == 409 and failure.code == "idempotency_conflict" and failure.request_id
        else:
            raise AssertionError("Changed request replay was accepted.")
        return receipt.id


def assert_absent(client, record_id):
    try:
        client.get(user_id=USER, id=record_id)
    except sdk.MemoryApiError as failure:
        assert failure.status == 404 and failure.code == "not_found" and failure.request_id
    else:
        raise AssertionError("Deleted fixture survived.")


if sys.argv[1] == "read-write":
    with sdk.MemoryClient(**SETTINGS) as client:
        assert client.health().status == "ok" and client.ready().status == "ok"
        record = client.get(user_id=USER, id=NODE_ID)
        assert record.source_ref == NODE_SOURCE
        assert record.metadata == {"MixedCase": {"tags": [1, True, None]}, "Live.Category": "1", "BooleanTag": False}
        assert record.created_at.utcoffset().total_seconds() == 0
        assert client.search(user_id=USER, query="café").items[0].id == NODE_ID
        assert [item.id for item in client.search(user_id=USER, query="café", source_ref=NODE_SOURCE).items] == [NODE_ID]
        assert client.search(user_id=USER, query="café", source_ref=NODE_SOURCE.lower()).items == []
        cutoff = record.created_at.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        later = (record.created_at + timedelta(milliseconds=1)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        assert [item.id for item in client.search(user_id=USER, query="café", created_from=cutoff).items] == [NODE_ID]
        assert client.search(user_id=USER, query="café", created_from=later).items == []
        label: sdk.MetadataEquals = {"key": "Live.Category", "value": "1"}
        assert [item.id for item in client.search(user_id=USER, query="café", metadata_equals=label).items] == [NODE_ID]
        assert client.search(user_id=USER, query="café", metadata_equals={"key": "BooleanTag", "value": "false"}).items == []
        explained = client.search(user_id=USER, query="café", explain=True)
        assert [item.id for item in explained.items] == [NODE_ID]
        assert explained.explanation == sdk.SearchExplanation("lexical", "live_text", False)
        assert record.revision
        assert client.previous(user_id=USER, id=NODE_ID).previous is None
        updated = client.update(user_id=USER, id=NODE_ID, patch={
            "text": "syntheticpatchedbyPython", "if_revision": record.revision, "retain_previous": True,
        })
        history = client.previous(user_id=USER, id=NODE_ID)
        assert history.current_revision == updated.revision
        assert history.previous and history.previous.text == record.text and history.previous.metadata == record.metadata
        assert history.previous.revision == record.revision
        assert updated.revision and updated.revision != record.revision
        try:
            client.update(user_id=USER, id=NODE_ID, patch={"text": "stale Python draft", "if_revision": record.revision})
        except sdk.MemoryApiError as failure:
            assert failure.status == 409 and failure.code == "revision_conflict" and failure.request_id and not failure.retryable
        else:
            raise AssertionError("The Python SDK permitted a stale edit.")
        assert updated.id == NODE_ID and updated.metadata == record.metadata and updated.source_ref == NODE_SOURCE
    print(json.dumps({"node_id": NODE_ID, "python_id": asyncio.run(write())}))
elif sys.argv[1] == "read-sdist":
    python_id = os.environ["SDK_PYTHON_ID"]

    async def read():
        async with sdk.AsyncMemoryClient(**SETTINGS) as client:
            assert (await client.get(user_id=USER, id=NODE_ID)).text == "syntheticpatchedbyPython"
            assert (await client.get(user_id=USER, id=python_id)).source_ref == PYTHON_SOURCE
            assert (await client.get(user_id=USER, id=NODE_ID)).source_ref == NODE_SOURCE
            history = await client.previous(user_id=USER, id=NODE_ID)
            assert history.previous and history.previous.text == "synthetictypescript café"
            assert (await client.get(user_id=USER, id=python_id)).metadata == PYTHON_METADATA
            assert (await client.search(user_id=USER, query=PYTHON_TEXT)).items[0].id == python_id
            filtered = await client.search(user_id=USER, query=PYTHON_TEXT, source_ref=PYTHON_SOURCE)
            assert [item.id for item in filtered.items] == [python_id]
            assert (await client.search(user_id=USER, query=PYTHON_TEXT, source_ref=NODE_SOURCE)).items == []
            created = (await client.get(user_id=USER, id=python_id)).created_at
            cutoff = created.isoformat(timespec="milliseconds").replace("+00:00", "Z")
            later = (created + timedelta(milliseconds=1)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            assert [item.id for item in (await client.search(user_id=USER, query=PYTHON_TEXT, created_from=cutoff)).items] == [python_id]
            assert (await client.search(user_id=USER, query=PYTHON_TEXT, created_from=later)).items == []
            filtered_metadata = await client.search(user_id=USER, query=PYTHON_TEXT, metadata_equals={"key": "Live.Python", "value": ""})
            assert [item.id for item in filtered_metadata.items] == [python_id]
            assert (await client.search(user_id=USER, query=PYTHON_TEXT, metadata_equals={"key": "live.python", "value": ""})).items == []
            explained = await client.search(user_id=USER, query=PYTHON_TEXT, source_ref=NODE_SOURCE, explain=True)
            assert explained.items == [] and explained.explanation == sdk.SearchExplanation("lexical", "live_text", True)
            private_user = "fixture-sdk-sdist"
            async def create_temporary():
                return await client.add(user_id=private_user, text="syntheticsdist", idempotency_key="sdk-fixture-sdist")
            temporary = await create_temporary()
            assert await client.delete(user_id=private_user, id=temporary.id) is None
            assert (await create_temporary()).id == temporary.id
            assert (await client.list(user_id=private_user)).items == []
    asyncio.run(read())
    print(json.dumps({"node_id": NODE_ID, "python_id": python_id}))
elif sys.argv[1] == "verify-delete":
    python_id = os.environ["SDK_PYTHON_ID"]
    with sdk.MemoryClient(**SETTINGS) as client:
        assert_absent(client, NODE_ID)
        assert_absent(client, python_id)
        assert client.delete(user_id=USER, id=python_id) is None
        assert client.add(user_id=USER, text=PYTHON_TEXT, metadata=PYTHON_METADATA, source_ref=PYTHON_SOURCE, idempotency_key=PYTHON_KEY).id == python_id
        assert client.list(user_id=USER).items == []
        assert client.search(user_id=USER, query=PYTHON_TEXT).items == []
        assert_absent(client, python_id)
    print(json.dumps({"node_id": NODE_ID, "python_id": python_id}))
elif sys.argv[1] == "page":
    options = json.load(sys.stdin)
    with sdk.MemoryClient(**SETTINGS) as client:
        page = client.list(user_id=options["userId"], limit=options["limit"], cursor=options["cursor"])
    print(json.dumps({
        "items": [[item.id, item.created_at.isoformat(timespec="milliseconds").replace("+00:00", "Z")]
                  for item in page.items],
        "next_cursor": page.next_cursor,
    }))
else:
    raise SystemExit("Unknown installed SDK exercise.")
