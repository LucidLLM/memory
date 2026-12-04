"""Verify that the artifacts contain the Python package and its metadata."""

from pathlib import Path, PurePosixPath
import sys
import tarfile
import tomllib
from zipfile import ZipFile


def require_inventory(names, required, allowed):
    unexpected = sorted(set(names) - allowed)
    missing = sorted(required - set(names))
    if missing or unexpected or len(names) != len(set(names)):
        raise SystemExit(f"Invalid package inventory: missing={missing}, unexpected={unexpected}")


wheel, sdist = map(Path, sys.argv[1:])
project = Path("packages/python")
notices = (project / "THIRD_PARTY_NOTICES.txt").read_bytes()
version = tomllib.loads((project / "pyproject.toml").read_text())["project"]["version"]
archive_root = f"lucidnodes_memory-{version}"
module = {"__init__.py", "client.py", "models.py", "wire.py", "py.typed"}
with ZipFile(wheel) as archive:
    names = [member.filename for member in archive.infolist() if not member.is_dir()]
    metadata = f"{archive_root}.dist-info/"
    expected = {f"lucidnodes_memory/{name}" for name in module} | {
        f"{metadata}{name}" for name in ("METADATA", "WHEEL", "RECORD", "licenses/LICENSE", "licenses/THIRD_PARTY_NOTICES.txt")
    }
    require_inventory(names, expected, expected)
    if archive.read(f"{metadata}licenses/THIRD_PARTY_NOTICES.txt") != notices:
        raise SystemExit("Python wheel notice bytes differ from the source inventory.")

with tarfile.open(sdist, "r:gz") as archive:
    members = archive.getmembers()
    if any(not member.isfile() and not member.isdir() for member in members):
        raise SystemExit("Python source distribution contains a special file.")
    names = []
    for member in members:
        if member.isfile():
            path = PurePosixPath(member.name)
            if path.is_absolute() or ".." in path.parts or path.parts[0] != archive_root:
                raise SystemExit("Python source distribution has an unsafe path.")
            names.append(PurePosixPath(*path.parts[1:]).as_posix())
    expected = {f"src/lucidnodes_memory/{name}" for name in module} | {
        "LICENSE", "README.md", "PKG-INFO", "pyproject.toml", "THIRD_PARTY_NOTICES.txt",
    }
    if archive.extractfile(f"{archive_root}/THIRD_PARTY_NOTICES.txt").read() != notices:
        raise SystemExit("Python source notice bytes differ from the source inventory.")
    require_inventory(names, expected, expected | {"uv.lock", "tests/test_scaffold.py", "tests/test_sdk.py", ".python-version"})

print("Inspected Python wheel and source distribution inventories.")
