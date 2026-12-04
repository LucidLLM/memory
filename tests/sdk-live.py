"""Exercise installed Python distributions only against the harness-owned service."""

import asyncio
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
PYTHON_KEY = "sdk-fixture-python"
PYTHON_METADATA = {"PythonKey": ["one", 2]}


async def write():
    async with sdk.AsyncMemoryClient(**SETTINGS) as client:
        receipt = await client.add(user_id=USER, text=PYTHON_TEXT, metadata=PYTHON_METADATA, idempotency_key=PYTHON_KEY)
        assert (await client.get(user_id=USER, id=NODE_ID)).text == "syntheticpatchedbyPython"
        assert any(item.id == receipt.id for item in (await client.list(user_id=USER)).items)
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
        assert record.metadata == {"MixedCase": {"tags": [1, True, None]}}
        assert record.created_at.utcoffset().total_seconds() == 0
        assert client.search(user_id=USER, query="café").items[0].id == NODE_ID
        updated = client.update(user_id=USER, id=NODE_ID, patch={"text": "syntheticpatchedbyPython"})
        assert updated.id == NODE_ID and updated.metadata == record.metadata
    print(json.dumps({"node_id": NODE_ID, "python_id": asyncio.run(write())}))
elif sys.argv[1] == "read-sdist":
    python_id = os.environ["SDK_PYTHON_ID"]

    async def read():
        async with sdk.AsyncMemoryClient(**SETTINGS) as client:
            assert (await client.get(user_id=USER, id=NODE_ID)).text == "syntheticpatchedbyPython"
            assert (await client.get(user_id=USER, id=python_id)).metadata == PYTHON_METADATA
            assert (await client.search(user_id=USER, query=PYTHON_TEXT)).items[0].id == python_id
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
        assert client.add(user_id=USER, text=PYTHON_TEXT, metadata=PYTHON_METADATA, idempotency_key=PYTHON_KEY).id == python_id
        assert client.list(user_id=USER).items == []
        assert client.search(user_id=USER, query=PYTHON_TEXT).items == []
        assert_absent(client, python_id)
    print(json.dumps({"node_id": NODE_ID, "python_id": python_id}))
else:
    raise SystemExit("Unknown installed SDK exercise.")
