"""Verify that the artifacts contain the Python package and its metadata."""

from email.parser import BytesParser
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


def require_metadata(data, expected, artifact):
    metadata = BytesParser().parsebytes(data, headersonly=True)
    for field, values in expected.items():
        actual = metadata.get_all(field, [])
        if sorted(actual) != sorted(values):
            raise SystemExit(f"Python {artifact} metadata differs for {field}.")


wheel, sdist = map(Path, sys.argv[1:])
project = Path("packages/python")
notices = (project / "THIRD_PARTY_NOTICES.txt").read_bytes()
license_bytes = Path("LICENSE").read_bytes()
project_notice = Path("NOTICE").read_bytes()
project_metadata = tomllib.loads((project / "pyproject.toml").read_text())["project"]
version = project_metadata["version"]
archive_root = f"lucidllm_memory-{version}"
if project_metadata["name"] != "lucidllm-memory" or project_metadata["license"] != "Apache-2.0":
    raise SystemExit("Expected the reviewed Python package identity and license.")
expected_metadata = {
    "Name": [project_metadata["name"]],
    "Version": [version],
    "Summary": [project_metadata["description"]],
    "Requires-Python": [project_metadata["requires-python"]],
    "Requires-Dist": project_metadata["dependencies"],
    "Project-URL": [f"{name}, {url}" for name, url in project_metadata["urls"].items()],
    "License-Expression": ["Apache-2.0"],
    "License-File": project_metadata["license-files"],
}
module = {"__init__.py", "client.py", "models.py", "wire.py", "py.typed"}
with ZipFile(wheel) as archive:
    names = [member.filename for member in archive.infolist() if not member.is_dir()]
    metadata = f"{archive_root}.dist-info/"
    expected = {f"lucidllm_memory/{name}" for name in module} | {
        f"{metadata}{name}" for name in (
            "METADATA", "WHEEL", "RECORD", "licenses/LICENSE", "licenses/NOTICE", "licenses/THIRD_PARTY_NOTICES.txt",
        )
    }
    require_inventory(names, expected, expected)
    require_metadata(archive.read(f"{metadata}METADATA"), expected_metadata, "wheel")
    if archive.read(f"{metadata}licenses/LICENSE") != license_bytes:
        raise SystemExit("Python wheel license bytes differ from the repository license.")
    if archive.read(f"{metadata}licenses/NOTICE") != project_notice:
        raise SystemExit("Python wheel NOTICE differs from the repository NOTICE.")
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
    expected = {f"src/lucidllm_memory/{name}" for name in module} | {
        "LICENSE", "NOTICE", "README.md", "PKG-INFO", "pyproject.toml", "THIRD_PARTY_NOTICES.txt",
    }
    require_inventory(names, expected, expected | {"uv.lock", "tests/test_scaffold.py", "tests/test_sdk.py", ".python-version"})
    require_metadata(archive.extractfile(f"{archive_root}/PKG-INFO").read(), expected_metadata, "sdist")
    if archive.extractfile(f"{archive_root}/LICENSE").read() != license_bytes:
        raise SystemExit("Python source license bytes differ from the repository license.")
    if archive.extractfile(f"{archive_root}/NOTICE").read() != project_notice:
        raise SystemExit("Python source NOTICE differs from the repository NOTICE.")
    if archive.extractfile(f"{archive_root}/THIRD_PARTY_NOTICES.txt").read() != notices:
        raise SystemExit("Python source notice bytes differ from the source inventory.")

print("Inspected Python wheel and source distribution inventories, metadata, license and notice bytes.")
