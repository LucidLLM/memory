"""Small terminal consumer of the public Memory SDK."""

from __future__ import annotations

import argparse
from datetime import datetime
from decimal import Decimal
import json
import math
import os
from pathlib import Path
import re
from secrets import token_hex
from stat import S_ISREG
import sys
from typing import TYPE_CHECKING
import unicodedata

if TYPE_CHECKING:
    from lucidnodes_memory import Memory, MemoryClient

EXPORT_MAX_RECORDS = 100
EXPORT_MAX_BYTES = 32 * 1024 * 1024
EXPORT_ITEM_FIELDS = {"id", "text", "metadata", "created_at", "updated_at"}
_EXPORT_TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z")
_EXPORT_SOURCE = re.compile(r"[A-Za-z0-9._~-]{1,128}")
_EXPORT_UUID = re.compile(
    r"(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)", re.IGNORECASE
)
# Freeze the original version-1 string rules independently of any installed SDK.
_EXPORT_TRIM = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006" \
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


class ExportError(Exception):
    """An export failure with a fixed, content-free public code."""


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status")
    commands.add_parser("list")
    commands.add_parser("add").add_argument("text")
    commands.add_parser("search").add_argument("query")
    commands.add_parser("export").add_argument("--output", required=True, type=Path, metavar="ABSOLUTE_PATH")
    verify = commands.add_parser("verify-export", help="Check a private v1 export file offline.")
    verify.add_argument("--input", required=True, type=Path, metavar="ABSOLUTE_PATH")
    verify.add_argument("--expected-user-id", required=True)
    for name in ("get", "show", "delete", "update"):
        command = commands.add_parser(name)
        command.add_argument("id")
        if name == "update":
            command.add_argument("text")
    return parser.parse_args()


def open_export_directory(output: Path) -> int:
    if output.anchor != "/" or not output.name or ".." in output.parts:
        raise ExportError("export_private_destination_required")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    directory = os.open("/", flags)
    try:
        for part in output.parent.parts[1:]:
            next_directory = os.open(part, flags, dir_fd=directory)
            os.close(directory)
            directory = next_directory
        status = os.fstat(directory)
        if status.st_uid != os.geteuid() or status.st_mode & 0o077:
            raise ExportError("export_private_destination_required")
        return directory
    except (OSError, ExportError):
        os.close(directory)
        raise


def same_export_directory(output: Path, directory: int) -> bool:
    try:
        current = open_export_directory(output)
        try:
            return os.path.samestat(os.fstat(directory), os.fstat(current))
        finally:
            os.close(current)
    except (OSError, ExportError):
        return False


def export_item(item: Memory) -> dict:
    record = {
        "id": item.id,
        "text": item.text,
        "metadata": item.metadata,
        "created_at": item.created_at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "updated_at": item.updated_at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }
    if item.source_ref is not None:
        record["source_ref"] = item.source_ref
    return record


def write_export(directory: int, name: str, payload: dict) -> None:
    temporary = f".lucid-memory-export-{token_hex(16)}.tmp"
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
    published = False
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(payload, stream, allow_nan=False, separators=(",", ":"))
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        except FileExistsError:
            raise ExportError("export_destination_exists") from None
        published = True
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except OSError:
            if published:
                raise ExportError("export_cleanup_failed") from None
            raise
    try:
        os.fsync(directory)
    except OSError:
        raise ExportError("export_commit_uncertain") from None


def export_memories(client: MemoryClient, user: str, output: Path) -> dict:
    try:
        directory = open_export_directory(output)
    except OSError:
        raise ExportError("export_private_destination_required") from None
    try:
        try:
            os.stat(output.name, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ExportError("export_destination_exists")

        page = client.list(user_id=user, limit=EXPORT_MAX_RECORDS)
        if page.next_cursor is not None or len(page.items) > EXPORT_MAX_RECORDS:
            raise ExportError("export_scope_too_large")
        if any(item.user_id != user for item in page.items) or len({item.id.lower() for item in page.items}) != len(page.items):
            raise ExportError("export_invalid_scope")
        if not same_export_directory(output, directory):
            raise ExportError("export_destination_changed")
        items = [export_item(item) for item in page.items]
        write_export(directory, output.name, {
            "format": "lucid-memory-export", "version": 1, "user_id": user, "items": items,
        })
        if not same_export_directory(output, directory):
            raise ExportError("export_commit_uncertain")
        return {"exported": len(items)}
    except (OSError, TypeError, ValueError):
        raise ExportError("export_write_failed") from None
    finally:
        os.close(directory)


def private_regular_file(status):
    return S_ISREG(status.st_mode) and status.st_uid == os.geteuid() and not status.st_mode & 0o077


def read_export(path: Path) -> bytes:
    try:
        directory = open_export_directory(path)
    except (OSError, ExportError):
        raise ExportError("export_private_input_required") from None

    try:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
        try:
            named = os.stat(path.name, dir_fd=directory, follow_symlinks=False)
            if not private_regular_file(named):
                raise ExportError("export_private_input_required")
            descriptor = os.open(path.name, flags, dir_fd=directory)
        except OSError:
            raise ExportError("export_private_input_required") from None
        with os.fdopen(descriptor, "rb") as stream:
            before = os.fstat(stream.fileno())
            if not private_regular_file(before) or not os.path.samestat(named, before):
                raise ExportError("export_input_changed")
            if before.st_size > EXPORT_MAX_BYTES:
                raise ExportError("export_input_too_large")
            data = stream.read(EXPORT_MAX_BYTES + 1)
            if len(data) > EXPORT_MAX_BYTES:
                raise ExportError("export_input_too_large")
            if not same_export_directory(path, directory):
                raise ExportError("export_input_changed")
            current = os.stat(path.name, dir_fd=directory, follow_symlinks=False)
            if (not private_regular_file(current) or not os.path.samestat(before, current) or
                    (before.st_size, before.st_mtime_ns, before.st_ctime_ns) !=
                    (current.st_size, current.st_mtime_ns, current.st_ctime_ns) or len(data) != before.st_size):
                raise ExportError("export_input_changed")
        return data
    except OSError:
        raise ExportError("export_input_unreadable") from None
    finally:
        os.close(directory)


def distinct_json_keys(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate JSON key.")
    return fields


def finite_json_number(value):
    result = float(value)
    if not math.isfinite(result):
        raise ValueError("Non-finite JSON number.")
    return result


def export_string_bytes(value):
    if "\0" in value:
        raise ValueError("Invalid string.")
    return value.encode("utf-8")


def valid_export_string(value, maximum):
    return isinstance(value, str) and bool(value.strip(_EXPORT_TRIM)) and len(export_string_bytes(value)) <= maximum


def export_json_size(value, depth=0):
    """Count canonical UTF-8 JSON bytes under the v1 metadata rules."""
    if depth > 16:
        raise ValueError("Unsupported metadata depth.")
    if value is None:
        return 4
    if isinstance(value, bool):
        return 4 if value else 5
    if isinstance(value, str):
        export_string_bytes(value)
        return len(json.dumps(value, ensure_ascii=False).encode("utf-8"))
    if isinstance(value, list):
        return 2 + max(0, len(value) - 1) + sum(export_json_size(entry, depth + 1) for entry in value)
    if isinstance(value, dict):
        return 2 + max(0, len(value) - 1) + sum(
            export_json_size(key, depth) + 1 + export_json_size(entry, depth + 1) for key, entry in value.items()
        )
    # The decoder has already rejected nonfinite numbers and non-JSON constants.
    if isinstance(value, int) or value.is_integer():
        if abs(value) > 9_007_199_254_740_991:
            raise ValueError("Unsupported metadata number.")
        return len(str(int(value)))
    if abs(value) >= 1e-6:
        return len(format(Decimal(repr(value)), "f"))
    mantissa, exponent = repr(value).split("e")
    return len(mantissa) + 1 + len(str(int(exponent)))


def export_position(record):
    if not isinstance(record, dict) or set(record) not in (EXPORT_ITEM_FIELDS, EXPORT_ITEM_FIELDS | {"source_ref"}):
        raise ValueError("Invalid item shape.")
    if (not isinstance(record["id"], str) or not _EXPORT_UUID.fullmatch(record["id"]) or
            not valid_export_string(record["text"], 32_768) or
            not isinstance(record["metadata"], dict)):
        raise ValueError("Invalid item fields.")
    for field in ("created_at", "updated_at"):
        value = record[field]
        if not isinstance(value, str) or not _EXPORT_TIMESTAMP.fullmatch(value):
            raise ValueError("Invalid timestamp.")
        datetime.fromisoformat(value)
    if "source_ref" in record and (not isinstance(record["source_ref"], str) or not _EXPORT_SOURCE.fullmatch(record["source_ref"])):
        raise ValueError("Invalid source reference.")
    if export_json_size(record["metadata"]) > 16_384:
        raise ValueError("Metadata is too large.")
    return record["created_at"], record["id"].lower()


def verify_export(path: Path, expected_user: str) -> dict:
    data = read_export(path)
    try:
        payload = json.loads(data.decode("utf-8"), object_pairs_hook=distinct_json_keys,
                             parse_float=finite_json_number, parse_constant=finite_json_number)
        if not isinstance(payload, dict) or payload.get("format") != "lucid-memory-export" or type(payload.get("version")) is not int:
            raise ValueError("Invalid export envelope.")
        if payload["version"] != 1:
            raise ExportError("export_unsupported_version")
        if set(payload) != {"format", "version", "user_id", "items"} or not valid_export_string(payload["user_id"], 256):
            raise ValueError("Invalid export fields.")
        declared_user = payload["user_id"]
        if declared_user != declared_user.strip(_EXPORT_TRIM) or any(unicodedata.category(c) == "Cc" for c in declared_user):
            raise ValueError("Invalid user declaration.")
        if declared_user != expected_user:
            raise ExportError("export_scope_mismatch")
        items = payload["items"]
        if not isinstance(items, list) or len(items) > EXPORT_MAX_RECORDS:
            raise ValueError("Invalid export item count.")
        positions = [export_position(item) for item in items]
        if len({id for _, id in positions}) != len(positions) or positions != sorted(positions, reverse=True):
            raise ValueError("Invalid export order or duplicate record.")
    except (ValueError, RecursionError):
        raise ExportError("export_invalid_format") from None
    return {"version": 1, "verified": len(items)}


def main():
    args = arguments()
    if args.command == "verify-export":
        try:
            result = verify_export(args.input, args.expected_user_id)
        except ExportError as failure:
            print(json.dumps({"error": str(failure), "request_id": None}), file=sys.stderr)
            return 1
        print(json.dumps(result))
        return 0
    from lucidnodes_memory import MemoryApiError, MemoryClient

    base = os.environ.get("MEMORY_BASE_URL")
    key = os.environ.get("MEMORY_API_KEY")
    user = os.environ.get("MEMORY_USER_ID")
    if not base or not key or not user:
        raise SystemExit("Set MEMORY_BASE_URL, MEMORY_API_KEY and MEMORY_USER_ID.")
    try:
        with MemoryClient(base_url=base, api_key=key) as client:
            if args.command == "status":
                result = {"health": client.health().status, "readiness": client.ready().status}
            elif args.command == "add":
                replay = os.environ.get("MEMORY_IDEMPOTENCY_KEY")
                options = {"idempotency_key": replay} if replay else {}
                receipt = client.add(user_id=user, text=args.text, **options)
                result = {"id": receipt.id}
            elif args.command == "search":
                result = {"ids": [item.id for item in client.search(user_id=user, query=args.query).items]}
            elif args.command == "list":
                result = {"ids": [item.id for item in client.list(user_id=user).items]}
            elif args.command == "export":
                result = export_memories(client, user, args.output)
            elif args.command in ("get", "show"):
                item = client.get(user_id=user, id=args.id)
                result = {"id": item.id}
                if args.command == "show":
                    result.update(text=item.text, metadata=item.metadata)
            elif args.command == "update":
                result = {"id": client.update(user_id=user, id=args.id, patch={"text": args.text}).id}
            else:
                client.delete(user_id=user, id=args.id)
                result = {"id": args.id, "deleted": True}
    except ExportError as failure:
        print(json.dumps({"error": str(failure), "request_id": None}), file=sys.stderr)
        return 1
    except MemoryApiError as failure:
        code = failure.code or failure.kind
        if args.command == "export" and code not in ("unauthenticated", "unavailable", "validation_error", "internal_error"):
            code = failure.kind
        print(json.dumps({"error": code, "request_id": failure.request_id}), file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
