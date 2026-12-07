"""Exercise installed Python distributions only against the harness-owned service."""

import asyncio
from dataclasses import asdict
from datetime import timedelta
import json
import os
from pathlib import Path
import sys

import lucidllm_memory as sdk

assert Path(sdk.__file__).is_relative_to(Path(sys.prefix))
SETTINGS = {"base_url": os.environ["SDK_BASE_URL"], "api_key": os.environ["SDK_API_KEY"]}
USER = "fixture-sdk-shared"
NODE_ID = os.environ.get("SDK_NODE_ID")
PYTHON_TEXT = "syntheticpython"
PYTHON_SOURCE = "From.Python-1"
PYTHON_EVIDENCE = ["From.Python-Evidence"]
NODE_SOURCE = "From.TypeScript-1"
NODE_EVIDENCE = ["From.TypeScript-Evidence-1", "From.TypeScript-Evidence-2"]
PYTHON_KEY = "sdk-fixture-python"
PYTHON_METADATA = {"PythonKey": ["one", 2], "Live.Python": "", "profile": {"digest": False}}


async def write():
    async with sdk.AsyncMemoryClient(**SETTINGS) as client:
        receipt = await client.add(
            user_id=USER, text=PYTHON_TEXT, metadata=PYTHON_METADATA, source_ref=PYTHON_SOURCE,
            evidence_refs=PYTHON_EVIDENCE, idempotency_key=PYTHON_KEY,
        )
        assert (await client.get(user_id=USER, id=NODE_ID)).text == "syntheticpatchedbyPython"
        created = await client.get(user_id=USER, id=receipt.id)
        assert created.revision and created.evidence_refs == PYTHON_EVIDENCE
        revised = await client.update(user_id=USER, id=receipt.id,
                                      patch={"metadata": PYTHON_METADATA, "if_revision": created.revision,
                                             "retain_history": True, "evidence_refs": ["From.Python-Revised"]})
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
        assert revised.revision
        changed = await client.update(user_id=USER, id=receipt.id, patch={
            "text": "synthetic incorrect profile",
            "metadata": {**PYTHON_METADATA, "profile": {"digest": True}},
            "if_revision": revised.revision,
            "retain_history": True,
        })
        history = await client.history(user_id=USER, id=receipt.id)
        assert history.current_revision == changed.revision
        assert [item.revision for item in history.items] == [revised.revision, created.revision]
        assert [item.evidence_refs for item in history.items] == [["From.Python-Revised"], PYTHON_EVIDENCE]
        assert (await client.refresh_profile(user_id=USER, keys=["digest"])).attributes == [
            sdk.ProfileAttribute("digest", True, sdk.ProfileEvidence(receipt.id, changed.revision, PYTHON_SOURCE)),
        ]

        assert await client.lookup_evidence(user_id=USER, evidence_ref=PYTHON_EVIDENCE[0]) == sdk.EvidenceLookupPage(
            [sdk.EvidenceMatch(receipt.id, changed.revision, False, True)], None,
        )

        selected = history.items[1]
        reason = "Restored the reviewed Python profile"
        live = await client.update(user_id=USER, id=receipt.id, patch={
            "text": selected.text, "metadata": selected.metadata, "evidence_refs": selected.evidence_refs or [],
            "if_revision": history.current_revision, "retain_history": True, "change_reason": reason,
        })
        assert live.id == receipt.id and live.revision not in (selected.revision, changed.revision)
        assert (live.text, live.metadata, live.evidence_refs) == (PYTHON_TEXT, PYTHON_METADATA, PYTHON_EVIDENCE)
        recovered_history = await client.history(user_id=USER, id=receipt.id)
        assert recovered_history.current_revision == live.revision
        assert recovered_history.items[0].revision == changed.revision
        assert recovered_history.items[0].change_reason == reason
        assert recovered_history.items[1:] == history.items
        preview_args = {"user_id": USER, "created_through": created.created_at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                        "source_ref": PYTHON_SOURCE, "metadata_equals": {"key": "Live.Python", "value": ""}}
        expected = sdk.RetentionPreview([sdk.RetentionCandidate(receipt.id, created.created_at, live.revision)], False)
        assert await client.preview_retention(**preview_args) == expected
        assert await client.preview_retention(**preview_args, cursor=None) == expected
        page_args = {"user_id": USER, "created_through": "9999-12-31T23:59:59.999Z", "limit": 1}
        page = await client.preview_retention(**page_args, cursor=None)
        assert page.has_more and page.next_cursor is not None
        end = await client.preview_retention(**page_args, cursor=page.next_cursor)
        assert not end.has_more and end.next_cursor is None
        assert {candidate.id for candidate in page.items + end.items} == {NODE_ID, receipt.id}
        assert (await client.refresh_profile(user_id=USER, keys=["digest"])).attributes == [
            sdk.ProfileAttribute("digest", False, sdk.ProfileEvidence(
                receipt.id, live.revision, PYTHON_SOURCE, PYTHON_EVIDENCE,
            )),
        ]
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
        assert record.evidence_refs == NODE_EVIDENCE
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
            "evidence_refs": ["From.Python-Correction"],
        })
        history = client.previous(user_id=USER, id=NODE_ID)
        assert history.current_revision == updated.revision
        assert history.previous and history.previous.text == record.text and history.previous.metadata == record.metadata
        assert history.previous.revision == record.revision
        assert history.previous.evidence_refs == NODE_EVIDENCE
        assert updated.revision and updated.revision != record.revision
        try:
            client.update(user_id=USER, id=NODE_ID, patch={"text": "stale Python draft", "if_revision": record.revision})
        except sdk.MemoryApiError as failure:
            assert failure.status == 409 and failure.code == "revision_conflict" and failure.request_id and not failure.retryable
        else:
            raise AssertionError("The Python SDK permitted a stale edit.")
        current = client.update(user_id=USER, id=NODE_ID, patch={
            "metadata": updated.metadata, "if_revision": updated.revision, "retain_history": True,
            "change_reason": "Synthetic Python correction",
        })
        history = client.history(user_id=USER, id=NODE_ID)
        assert history.current_revision == current.revision
        assert [item.revision for item in history.items] == [updated.revision, record.revision]
        assert [item.change_reason for item in history.items] == ["Synthetic Python correction", None]
        assert [item.evidence_refs for item in history.items] == [["From.Python-Correction"], NODE_EVIDENCE]
        assert current.evidence_refs is None
        assert client.lookup_evidence(user_id=USER, evidence_ref=NODE_EVIDENCE[0]) == sdk.EvidenceLookupPage(
            [sdk.EvidenceMatch(NODE_ID, current.revision, False, True)], None,
        )
        preview = client.preview_retention(user_id=USER, created_through=cutoff, source_ref=NODE_SOURCE, metadata_equals=label)
        assert preview == sdk.RetentionPreview([sdk.RetentionCandidate(NODE_ID, record.created_at, current.revision)], False)
        assert client.preview_retention(user_id=USER, created_through=cutoff, source_ref=NODE_SOURCE,
                                        metadata_equals=label, cursor=None) == preview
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
            assert history.previous and history.previous.text == "syntheticpatchedbyPython"
            versions = await client.history(user_id=USER, id=NODE_ID)
            assert [item.text for item in versions.items] == ["syntheticpatchedbyPython", "synthetictypescript café"]
            assert [item.change_reason for item in versions.items] == ["Synthetic Python correction", None]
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
            preview = await client.preview_retention(user_id=USER, created_through=cutoff, source_ref=PYTHON_SOURCE)
            assert [item.id for item in preview.items] == [python_id] and not preview.has_more
            filtered_metadata = await client.search(user_id=USER, query=PYTHON_TEXT, metadata_equals={"key": "Live.Python", "value": ""})
            assert [item.id for item in filtered_metadata.items] == [python_id]
            assert (await client.search(user_id=USER, query=PYTHON_TEXT, metadata_equals={"key": "live.python", "value": ""})).items == []
            explained = await client.search(user_id=USER, query=PYTHON_TEXT, source_ref=NODE_SOURCE, explain=True)
            assert explained.items == [] and explained.explanation == sdk.SearchExplanation("lexical", "live_text", True)
            private_user = "fixture-sdk-sdist"
            async def create_temporary():
                return await client.add(user_id=private_user, text="syntheticsdist", idempotency_key="sdk-fixture-sdist")
            temporary = await create_temporary()
            cutoff = temporary.created_at.isoformat(timespec="milliseconds").replace("+00:00", "Z")
            approved = [{"id": temporary.id, "revision": temporary.id}]
            receipt = await client.apply_retention(user_id=private_user, created_through=cutoff, items=approved)
            assert receipt == sdk.RetentionApplyReceipt([temporary.id])
            assert (await create_temporary()).id == temporary.id
            assert (await client.list(user_id=private_user)).items == []

            scope = {"user_id": "fixture-sdk-async-withdrawal"}
            withdrawn = "Fixture.Withdrawn"
            independently_supported = "Fixture.Independent"
            removed = await client.add(**scope, text="syntheticobsolete", evidence_refs=[withdrawn])
            kept = await client.add(**scope, text="syntheticconfirmed", evidence_refs=[withdrawn, independently_supported])
            try:
                preview = await client.preview_evidence_withdrawal(**scope, evidence_ref=withdrawn)
                assert sorted(preview.items, key=lambda item: item.id) == sorted([
                    sdk.EvidenceWithdrawalItem(removed.id, removed.id, "delete", [], 0, 0),
                    sdk.EvidenceWithdrawalItem(kept.id, kept.id, "keep", [independently_supported], 0, 0),
                ], key=lambda item: item.id)
                assert [item.id for item in (await client.search(**scope, query="syntheticobsolete")).items] == [removed.id]
                approved = [{"id": item.id, "revision": item.revision} for item in preview.items]
                receipt = await client.apply_evidence_withdrawal(
                    **scope, evidence_ref=withdrawn, review_token=preview.review_token, items=approved,
                )
                assert receipt == sdk.EvidenceWithdrawalReceipt([removed.id], [kept.id])
                assert (await client.search(**scope, query="syntheticobsolete")).items == []
                surviving = (await client.search(**scope, query="syntheticconfirmed")).items
                assert [(item.id, item.evidence_refs) for item in surviving] == [(kept.id, [independently_supported])]
                assert (await client.lookup_evidence(**scope, evidence_ref=withdrawn)).items == []
            finally:
                await client.delete(**scope, id=removed.id)
                await client.delete(**scope, id=kept.id)
    asyncio.run(read())
    print(json.dumps({"node_id": NODE_ID, "python_id": python_id}))
elif sys.argv[1] == "verify-delete":
    python_id = os.environ["SDK_PYTHON_ID"]
    with sdk.MemoryClient(**SETTINGS) as client:
        assert_absent(client, NODE_ID)
        assert client.refresh_profile(user_id=USER, keys=["digest"]) == sdk.DerivedProfile([])
        user_id = "fixture-sdk-sync-retention"
        temporary = client.add(user_id=user_id, text="synthetic sync retention")
        cutoff = temporary.created_at.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        items = client.preview_retention(user_id=user_id, created_through=cutoff).items
        approved = [{"id": item.id, "revision": item.revision} for item in items]
        assert approved == [{"id": temporary.id, "revision": temporary.id}]
        for _ in range(2):
            assert client.apply_retention(user_id=user_id, created_through=cutoff, items=approved) == sdk.RetentionApplyReceipt([temporary.id])
        assert client.list(user_id=user_id).items == []

        scope = {"user_id": "fixture-sdk-sync-withdrawal", "evidence_ref": "Fixture.Withdrawn"}
        preview = client.preview_evidence_withdrawal(**scope)
        assert preview.items == []
        for _ in range(2):
            receipt = client.apply_evidence_withdrawal(**scope, review_token=preview.review_token, items=[])
            assert receipt == sdk.EvidenceWithdrawalReceipt([], [])
        try:
            client.add(user_id=scope["user_id"], text="synthetic rejected evidence", evidence_refs=[scope["evidence_ref"]])
        except sdk.MemoryApiError as failure:
            assert failure.status == 409 and failure.code == "evidence_revoked" and not failure.retryable
        else:
            raise AssertionError("A withdrawn evidence ID was accepted.")

        assert_absent(client, python_id)
        assert client.delete(user_id=USER, id=python_id) is None
        replay = client.add(
            user_id=USER, text=PYTHON_TEXT, metadata=PYTHON_METADATA, source_ref=PYTHON_SOURCE,
            evidence_refs=PYTHON_EVIDENCE, idempotency_key=PYTHON_KEY,
        )
        assert replay.id == python_id
        assert client.list(user_id=USER).items == []
        assert client.search(user_id=USER, query=PYTHON_TEXT).items == []
        assert_absent(client, python_id)
    print(json.dumps({"node_id": NODE_ID, "python_id": python_id}))
elif sys.argv[1] in ("preview-consolidation", "preview-consolidation-async"):
    options = json.load(sys.stdin)
    arguments = {"user_id": options["userId"], "keep_id": options["keepId"], "remove_id": options["removeId"]}

    async def preview_async():
        async with sdk.AsyncMemoryClient(**SETTINGS) as client:
            candidates = await client.discover_consolidation_candidates(user_id=arguments["user_id"])
            return candidates, await client.preview_consolidation(**arguments)

    if sys.argv[1] == "preview-consolidation":
        with sdk.MemoryClient(**SETTINGS) as client:
            candidates = client.discover_consolidation_candidates(user_id=arguments["user_id"])
            preview = client.preview_consolidation(**arguments)
    else:
        candidates, preview = asyncio.run(preview_async())
    assert candidates == sdk.ConsolidationCandidates([sorted([arguments["keep_id"], arguments["remove_id"]])], 2, False)
    assert isinstance(preview, sdk.ConsolidationPreview)
    assert preview.keep.evidence_refs == ["Fixture.Keep", "Fixture.Shared"]
    assert preview.remove.evidence_refs == ["Fixture.Remove", "Fixture.Shared"]
    assert preview.keep.source_ref is None
    assert preview.remove.source_ref == "Fixture.Import"
    assert preview.replacement.source_ref == "Fixture.Import"
    assert preview.replacement.evidence_refs == ["Fixture.Keep", "Fixture.Shared", "Fixture.Remove"]
    print(json.dumps({"keep": preview.keep.id, "remove": preview.remove.id,
                      "revisions": [preview.keep.revision, preview.remove.revision]}))
elif sys.argv[1] in ("decide-consolidation", "decide-consolidation-async"):
    options = json.load(sys.stdin)
    arguments = {
        "user_id": options["userId"], "keep_id": options["keepId"], "remove_id": options["removeId"],
        "keep_revision": options["keepRevision"], "remove_revision": options["removeRevision"], "decision": options["decision"],
    }
    owner, id = arguments["user_id"], arguments["keep_id"]

    async def decide_async():
        async with sdk.AsyncMemoryClient(**SETTINGS) as client:
            decision = await client.decide_consolidation(**arguments)
            return decision, await client.history(user_id=owner, id=id)

    if sys.argv[1] == "decide-consolidation":
        with sdk.MemoryClient(**SETTINGS) as client:
            receipt = client.decide_consolidation(**arguments)
            history = client.history(user_id=owner, id=id)
    else:
        receipt, history = asyncio.run(decide_async())
    assert isinstance(receipt, sdk.ConsolidationDecisionReceipt)
    assert history.current_revision == receipt.keep_revision
    assert history.items[0].consolidated_from == sdk.ConsolidationLineage(arguments["remove_id"], arguments["remove_revision"])
    assert history.items[0].evidence_refs == ["Fixture.Keep", "Fixture.Shared"]
    print(json.dumps({"keepId": receipt.keep_id, "removeId": receipt.remove_id,
                      "keepRevision": receipt.keep_revision, "decision": receipt.decision}))
elif sys.argv[1] in ("semantic-search", "semantic-search-async"):
    input = json.load(sys.stdin)
    search = {"user_id": input["user_id"], "query": input["query"]}
    index = {key: input[key] for key in ("user_id", "id", "if_revision")} if "id" in input else None

    async def compare():
        async with sdk.AsyncMemoryClient(**SETTINGS) as client:
            receipt = await client.index_memory(**index) if index is not None else None
            lexical = await client.search(**search)
            semantic = await client.search(**search, mode="semantic", explain=True)
            coverage = await client.semantic_index_coverage(user_id=input["user_id"])
            return receipt, lexical, semantic, coverage

    if sys.argv[1] == "semantic-search":
        with sdk.MemoryClient(**SETTINGS) as client:
            receipt = client.index_memory(**index) if index is not None else None
            lexical = client.search(**search)
            semantic = client.search(**search, mode="semantic", explain=True)
            coverage = client.semantic_index_coverage(user_id=input["user_id"])
    else:
        receipt, lexical, semantic, coverage = asyncio.run(compare())
    if index is not None:
        assert isinstance(receipt, sdk.SemanticIndexReceipt)
        assert receipt.id == input["id"] and receipt.revision == input["if_revision"]
    assert not lexical.items
    assert semantic.explanation == sdk.SearchExplanation("semantic", "live_embedding", False)
    assert isinstance(coverage, sdk.SemanticIndexCoverage)
    print(json.dumps({"ids": [item.id for item in semantic.items], "coverage": asdict(coverage)}))
elif sys.argv[1] in ("filtered-semantic-coverage", "filtered-semantic-coverage-async"):
    arguments = json.load(sys.stdin)

    async def inspect_coverage():
        async with sdk.AsyncMemoryClient(**SETTINGS) as client:
            return await client.filtered_semantic_index_coverage(**arguments)

    if sys.argv[1] == "filtered-semantic-coverage":
        with sdk.MemoryClient(**SETTINGS) as client:
            coverage = client.filtered_semantic_index_coverage(**arguments)
    else:
        coverage = asyncio.run(inspect_coverage())
    assert isinstance(coverage, sdk.FilteredSemanticIndexCoverage)
    print(json.dumps(asdict(coverage)))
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
