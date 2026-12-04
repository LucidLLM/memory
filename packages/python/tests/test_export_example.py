"""Cover the local export file boundaries independently of the live CLI run."""

from datetime import datetime, UTC
import importlib.util
import json
import os
import sys
from pathlib import Path
from stat import S_IMODE, S_ISDIR
from types import SimpleNamespace

import pytest

from lucidnodes_memory import Memory, MemoryApiError, Page

example_path = Path(__file__).resolve().parents[3] / "examples/python/memory_example.py"
spec = importlib.util.spec_from_file_location("memory_example", example_path)
example = importlib.util.module_from_spec(spec)
spec.loader.exec_module(example)

_OWNER = "fixture-export-owner"
_NOW = datetime(2026, 1, 2, 3, 4, 5, 678000, tzinfo=UTC)


def memory(id="fixture-1", user=_OWNER):
    return Memory(id, _NOW, user, "Synthetic Zürich memory.", {"Nested": [True, None]}, _NOW, "Note.Ref", "revision")


def client_for(items, cursor=None):
    def read(*, user_id, limit):
        assert (user_id, limit) == (_OWNER, 100)
        return Page(items, cursor)
    return SimpleNamespace(list=read)


def test_export_projects_live_data_and_publishes_a_private_new_file(tmp_path):
    destination = tmp_path / "new.json"
    previous = os.umask(0o777)
    try:
        assert example.export_memories(client_for([memory()]), _OWNER, destination) == {"exported": 1}
    finally:
        os.umask(previous)
    assert json.loads(destination.read_text()) == {
        "format": "lucid-memory-export", "version": 1, "user_id": _OWNER,
        "items": [{
            "id": "fixture-1", "text": "Synthetic Zürich memory.", "metadata": {"Nested": [True, None]},
            "source_ref": "Note.Ref", "created_at": "2026-01-02T03:04:05.678Z", "updated_at": "2026-01-02T03:04:05.678Z",
        }],
    }
    assert S_IMODE(destination.stat().st_mode) == 0o600
    assert list(tmp_path.iterdir()) == [destination]


@pytest.mark.parametrize(("items", "cursor", "code"), [
    ([memory()], "fixture-cursor", "export_scope_too_large"),
    ([memory(user=_OWNER.upper())], None, "export_invalid_scope"),
    ([memory(), memory()], None, "export_invalid_scope"),
    ([memory("a26692a0-ac1d-45d8-9289-f5aa035b8aa9"),
      memory("A26692A0-AC1D-45D8-9289-F5AA035B8AA9")], None, "export_invalid_scope"),
])
def test_invalid_scope_never_creates_output(tmp_path, items, cursor, code):
    with pytest.raises(example.ExportError, match=f"^{code}$"):
        example.export_memories(client_for(items, cursor), _OWNER, tmp_path / "refused.json")
    assert not list(tmp_path.iterdir())


def test_late_destination_is_preserved_and_the_owned_temp_removed(tmp_path, monkeypatch):
    original_link = os.link
    target = tmp_path / "race.json"

    def competitor(source, destination, **options):
        target.write_text("existing competitor")
        return original_link(source, destination, **options)

    monkeypatch.setattr(example.os, "link", competitor)
    with pytest.raises(example.ExportError, match="^export_destination_exists$"):
        example.export_memories(client_for([memory()]), _OWNER, target)
    assert target.read_text() == "existing competitor"
    assert list(tmp_path.iterdir()) == [target]


def test_failed_data_sync_cleans_temp_without_publishing(tmp_path, monkeypatch):
    def reject_sync(_descriptor):
        raise OSError("synthetic private diagnostic")

    monkeypatch.setattr(example.os, "fsync", reject_sync)
    with pytest.raises(example.ExportError, match="^export_write_failed$"):
        example.export_memories(client_for([memory()]), _OWNER, tmp_path / "unsynced.json")
    assert not list(tmp_path.iterdir())


def test_failed_directory_sync_reports_uncertainty_and_preserves_complete_file(tmp_path, monkeypatch):
    original_sync = os.fsync

    def reject_directory_sync(descriptor):
        if S_ISDIR(os.fstat(descriptor).st_mode):
            raise OSError("synthetic directory sync diagnostic")
        original_sync(descriptor)

    destination = tmp_path / "uncertain.json"
    monkeypatch.setattr(example.os, "fsync", reject_directory_sync)
    with pytest.raises(example.ExportError, match="^export_commit_uncertain$"):
        example.export_memories(client_for([memory()]), _OWNER, destination)
    assert json.loads(destination.read_text())["items"][0]["id"] == "fixture-1"
    assert list(tmp_path.iterdir()) == [destination]


def test_export_cli_never_relays_unknown_upstream_codes_or_paths(tmp_path, monkeypatch, capsys):
    class FailingClient:
        def __init__(self, **_settings):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_details):
            pass

        def list(self, **_input):
            raise MemoryApiError("http", code="private-upstream-body", request_id="fixture-id")

    monkeypatch.setattr("lucidnodes_memory.MemoryClient", FailingClient)
    monkeypatch.setattr(sys, "argv", ["memory_example.py", "export", "--output", str(tmp_path / "private.json")])
    monkeypatch.setenv("MEMORY_BASE_URL", "http://127.0.0.1:8787")
    monkeypatch.setenv("MEMORY_API_KEY", "fixture-private-key")
    monkeypatch.setenv("MEMORY_USER_ID", _OWNER)
    assert example.main() == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert json.loads(captured.err) == {"error": "http", "request_id": "fixture-id"}
    assert not list(tmp_path.iterdir())


def test_replaced_directory_during_read_prevents_file_creation(tmp_path):
    destination_dir = tmp_path / "export"
    destination_dir.mkdir(mode=0o700)
    moved = tmp_path / "moved"

    def move_before_write(**_kwargs):
        destination_dir.rename(moved)
        destination_dir.mkdir(mode=0o700)
        return Page([memory()], None)

    with pytest.raises(example.ExportError, match="^export_destination_changed$"):
        example.export_memories(SimpleNamespace(list=move_before_write), _OWNER, destination_dir / "result.json")
    assert not list(destination_dir.iterdir())
    assert not list(moved.iterdir())


def test_replaced_directory_after_publication_is_reported_uncertain(tmp_path, monkeypatch):
    destination_dir = tmp_path / "export"
    destination_dir.mkdir(mode=0o700)
    moved = tmp_path / "moved"
    original_link = os.link

    def move_after_write(source, target, **options):
        original_link(source, target, **options)
        destination_dir.rename(moved)
        destination_dir.mkdir(mode=0o700)

    monkeypatch.setattr(example.os, "link", move_after_write)
    with pytest.raises(example.ExportError, match="^export_commit_uncertain$"):
        example.export_memories(client_for([memory()]), _OWNER, destination_dir / "result.json")
    assert not list(destination_dir.iterdir())
    written = moved / "result.json"
    assert json.loads(written.read_text())["items"][0]["id"] == "fixture-1"
    assert list(moved.iterdir()) == [written]


# Fixed E07 v1 output shape, including the original writer's ASCII escapes and LF.
_LEGACY_OWNER = "fixture-export-owner"
_LEGACY_ID = "fabb4fc5-7222-4da4-89ae-be63db4d3d81"
_LEGACY = (
    b'{"format":"lucid-memory-export","version":1,"user_id":"fixture-export-owner","items":['
    b'{"id":"fabb4fc5-7222-4da4-89ae-be63db4d3d81","text":"Synthetic private Z\\u00fcrich content.",'
    b'"metadata":{"Nested":[true,null,"\\ud83d\\ude03"]},"created_at":"2026-01-02T03:04:05.678Z",'
    b'"updated_at":"2026-01-02T03:04:05.678Z","source_ref":"Note.Ref"}]}\n'
)


def private_export(tmp_path, data=_LEGACY):
    input_path = tmp_path / "private-source.json"
    input_path.write_bytes(data)
    input_path.chmod(0o600)
    return input_path


def test_verify_legacy_export_without_credentials_or_mutation(tmp_path, monkeypatch, capsys):
    input_path = private_export(tmp_path)
    before = input_path.stat()
    for key in ("MEMORY_BASE_URL", "MEMORY_API_KEY", "MEMORY_USER_ID"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr("lucidnodes_memory.MemoryClient", lambda **_: pytest.fail("Offline validation constructed a client."))
    monkeypatch.setattr(sys, "argv", [
        "memory_example.py", "verify-export", "--input", str(input_path), "--expected-user-id", _LEGACY_OWNER,
    ])
    assert example.main() == 0
    output = capsys.readouterr()
    assert json.loads(output.out) == {"version": 1, "verified": 1}
    assert output.err == ""
    after = input_path.stat()
    assert input_path.read_bytes() == _LEGACY
    assert (before.st_ino, before.st_mtime_ns, before.st_mode) == (after.st_ino, after.st_mtime_ns, after.st_mode)


def test_verify_safely_reports_wrong_user(tmp_path, monkeypatch, capsys):
    input_path = private_export(tmp_path)
    monkeypatch.setenv("MEMORY_BASE_URL", "http://offline.invalid")
    monkeypatch.setenv("MEMORY_API_KEY", "fixture-private-credential")
    monkeypatch.setenv("MEMORY_USER_ID", _LEGACY_OWNER)
    monkeypatch.setattr("lucidnodes_memory.MemoryClient", lambda **_: pytest.fail("Offline validation constructed a client."))
    monkeypatch.setattr(sys, "argv", [
        "memory_example.py", "verify-export", "--input", str(input_path), "--expected-user-id", _LEGACY_OWNER.upper(),
    ])
    assert example.main() == 1
    output = capsys.readouterr()
    assert output.out == ""
    assert json.loads(output.err) == {"error": "export_scope_mismatch", "request_id": None}
    assert input_path.read_bytes() == _LEGACY


@pytest.mark.parametrize(("data", "code"), [
    (_LEGACY.replace(b'fixture-export-owner', b'  fixture-export-owner'), "export_invalid_format"),
    (_LEGACY.replace(b'fixture-export-owner', b'fixture-export-owner\\t'), "export_invalid_format"),
    (_LEGACY.replace(b'Synthetic private Z\\u00fcrich content.', b'   '), "export_invalid_format"),
    (_LEGACY.replace(b'-4da4-89ae-', b'-fda4-89ae-'), "export_invalid_format"),
    (_LEGACY.replace(b'-4da4-89ae-', b'-4da4-09ae-'), "export_invalid_format"),
    (_LEGACY.replace(b'null', b'9007199254740992'), "export_invalid_format"),
    (_LEGACY.replace(b'"version":1', b'"version":2'), "export_unsupported_version"),
    (_LEGACY.replace(b'"version":1', b'"version":true'), "export_invalid_format"),
    (_LEGACY.replace(b'"format":', b'"revision":"sensitive","format":'), "export_invalid_format"),
    (_LEGACY.replace(b'"text":', b'"revision":"sensitive","text":'), "export_invalid_format"),
    (_LEGACY.replace(b'"source_ref":"Note.Ref"', b'"source_ref":"Note/Ref"'), "export_invalid_format"),
    (_LEGACY.replace(b'"Note.Ref"', b'null'), "export_invalid_format"),
    (_LEGACY.replace(b'"Nested":', b'"Nested":[],"Nested":'), "export_invalid_format"),
    (_LEGACY.replace(b'"version":1', b'"version":1,"version":1'), "export_invalid_format"),
    (_LEGACY.replace(b'03:04:05.678Z', b'03:04:05.678+00:00'), "export_invalid_format"),
    (_LEGACY.replace(b'2026-01-02', b'2026-02-29'), "export_invalid_format"),
    (_LEGACY.replace(b'null', b'NaN'), "export_invalid_format"),
    (_LEGACY.replace(b'null', b'1e99999'), "export_invalid_format"),
    (_LEGACY.replace(b'null', b'"\\ud800"'), "export_invalid_format"),
    (_LEGACY.replace(b'null', b'"\\u0000"'), "export_invalid_format"),
    (_LEGACY.replace(b'null', b'[' * 20 + b'0' + b']' * 20), "export_invalid_format"),
    (_LEGACY.replace(b'null', b'[' * 1200 + b'0' + b']' * 1200), "export_invalid_format"),
    (_LEGACY + b'{}', "export_invalid_format"),
    (b'\xff' + _LEGACY, "export_invalid_format"),
    (_LEGACY.replace(b'"metadata":{', b'"metadata":['), "export_invalid_format"),
])
def test_verify_refuses_malformed_files_with_fixed_codes(tmp_path, data, code):
    input_path = private_export(tmp_path, data)
    with pytest.raises(example.ExportError, match=f"^{code}$"):
        example.verify_export(input_path, _LEGACY_OWNER)
    assert input_path.read_bytes() == data


def test_verify_duplicate_ids_order_and_overflow(tmp_path):
    payload = json.loads(_LEGACY)
    record = payload["items"][0]
    input_path = private_export(tmp_path)
    for records in [
        [record, {**record, "id": _LEGACY_ID.upper()}],
        [{**record, "id": "0" + _LEGACY_ID[1:]}, record],
        [record] * 101,
    ]:
        input_path.write_text(json.dumps({**payload, "items": records}))
        with pytest.raises(example.ExportError, match="^export_invalid_format$"):
            example.verify_export(input_path, _LEGACY_OWNER)


def test_verify_accepts_an_escape_heavy_full_legacy_export(tmp_path):
    payload = json.loads(_LEGACY)
    record = payload["items"][0]
    data = {**payload, "items": [
        {**record, "id": f"fabb4fc5-7222-4da4-89ae-{index:012x}", "text": "\u0001" * 32768,
         "metadata": {"content": "ż" * 8000}}
        for index in reversed(range(100))
    ]}
    encoded = (json.dumps(data, separators=(",", ":")) + "\n").encode()
    assert len(encoded) > 16 * 1024 * 1024
    input_path = private_export(tmp_path, encoded)
    assert example.verify_export(input_path, _LEGACY_OWNER) == {"version": 1, "verified": 100}


def test_verify_refuses_unprivate_paths_and_unbounded_inputs(tmp_path):
    input_path = private_export(tmp_path)
    open_file = tmp_path / "shared.json"
    open_file.touch()
    open_file.chmod(0o644)
    link = tmp_path / "file-link.json"
    link.symlink_to(input_path)
    folder = tmp_path / "folder"
    folder.mkdir(mode=0o755)
    folder.chmod(0o755)
    bad_parent = folder / "private.json"
    bad_parent.touch(mode=0o600)
    folder_link = tmp_path / "folder-link"
    folder_link.symlink_to(tmp_path, target_is_directory=True)
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo, mode=0o600)
    for name in (open_file, link, folder, bad_parent, folder_link / input_path.name, fifo, Path(input_path.name)):
        with pytest.raises(example.ExportError, match="^export_private_input_required$"):
            example.verify_export(name, _LEGACY_OWNER)
    with input_path.open("r+b") as stream:
        stream.truncate(example.EXPORT_MAX_BYTES + 1)
    with pytest.raises(example.ExportError, match="^export_input_too_large$"):
        example.verify_export(input_path, _LEGACY_OWNER)


def test_verify_detects_file_replacement_after_read(tmp_path, monkeypatch):
    input_path = private_export(tmp_path)
    replaced = tmp_path / "renamed.json"
    original = example.same_export_directory

    def replace_during_read(path, directory):
        path.rename(replaced)
        private_export(tmp_path, b"replacement")
        return original(path, directory)

    monkeypatch.setattr(example, "same_export_directory", replace_during_read)
    with pytest.raises(example.ExportError, match="^export_input_changed$"):
        example.verify_export(input_path, _LEGACY_OWNER)
    assert input_path.read_bytes() == b"replacement" and replaced.read_bytes() == _LEGACY


def test_verify_uses_the_original_canonical_metadata_budget(tmp_path):
    payload = json.loads(_LEGACY)
    # Canonical JSON uses 1, 1e-7 and 0.000001. Old export bytes use Python's own spelling.
    metadata = {"nums": [1.0, 1e-7, 1e-6], "text": ""}
    fixed_bytes = len('{"nums":[1,1e-7,0.000001],"text":""}'.encode("utf-8"))
    metadata["text"] = "x" * (16_384 - fixed_bytes)
    payload["items"][0]["metadata"] = metadata
    input_path = private_export(tmp_path, json.dumps(payload, separators=(",", ":")).encode())
    assert example.verify_export(input_path, _LEGACY_OWNER) == {"version": 1, "verified": 1}
    metadata["text"] += "x"
    input_path.write_bytes(json.dumps(payload, separators=(",", ":")).encode())
    with pytest.raises(example.ExportError, match="^export_invalid_format$"):
        example.verify_export(input_path, _LEGACY_OWNER)


def test_verify_refuses_a_file_that_loses_privacy_during_read(tmp_path, monkeypatch):
    input_path = private_export(tmp_path)
    original = example.same_export_directory

    def change_mode_after_read(path, directory):
        path.chmod(0o644)
        return original(path, directory)

    monkeypatch.setattr(example, "same_export_directory", change_mode_after_read)
    with pytest.raises(example.ExportError, match="^export_input_changed$"):
        example.verify_export(input_path, _LEGACY_OWNER)
    assert input_path.read_bytes() == _LEGACY
