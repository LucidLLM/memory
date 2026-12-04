"""Stage the exact archives tested in the current Phase 1D verification workspace."""

import argparse
import hashlib
import json
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib

ARCHIVE_DIR = "autodev-release"
SEAL = ".autodev-release.sha256"
WORKSPACES = ("contracts", "core", "server", "client", "react")


def digest(path):
    if path.is_symlink() or not path.is_file() or not path.stat().st_size:
        raise ValueError(f"Expected a nonempty regular archive at {path.name}")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def manifest(directory):
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError("Expected a regular release directory")
    files = sorted(directory.iterdir())
    sizes = tuple(sum(path.name.endswith(suffix) for path in files) for suffix in (".tgz", ".whl", ".tar.gz"))
    if len(files) != 7 or sizes != (5, 1, 1):
        raise ValueError("Release directory must contain exactly five npm archives, one wheel and one sdist")
    return "".join(f"{digest(path)}  {path.name}\n" for path in files)


def exists(path):
    return path.exists() or path.is_symlink()


def prepare(root):
    dist = root / "dist"
    if dist.is_symlink() or (dist.exists() and not dist.is_dir()):
        raise ValueError("Release parent must be a regular directory")
    release, seal = dist / ARCHIVE_DIR, dist / SEAL
    if not exists(release) and not exists(seal):
        return
    if (
        seal.is_symlink() or not seal.is_file() or not release.is_dir() or release.is_symlink()
        or seal.read_text() != manifest(release)
    ):
        raise ValueError("Preserve the existing release path. Inspect unrecognized output before retrying.")
    previous = Path(tempfile.mkdtemp(prefix="autodev-previous-", dir=dist))
    release.rename(previous / ARCHIVE_DIR)
    seal.rename(previous / SEAL)
    print(f"Preserved previous verified artifacts at {previous.name}/{ARCHIVE_DIR}.")


def expected_names(source):
    npm = []
    for name in WORKSPACES:
        package = json.loads((source / "packages" / name / "package.json").read_bytes())
        npm.append(f"{package['name'].lstrip('@').replace('/', '-')}-{package['version']}.tgz")
    project = tomllib.loads((source / "packages/python/pyproject.toml").read_text())["project"]
    python = project["name"].replace("-", "_") + "-" + project["version"]
    names = [*npm, f"{python}-py3-none-any.whl", f"{python}.tar.gz"]
    if len(set(names)) != 7 or any(not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]+", name) for name in names):
        raise ValueError("Package manifests must declare seven distinct safe release filenames")
    return names


def stage(root, artifacts, source):
    dist = root / "dist"
    if dist.is_symlink():
        raise ValueError("Release parent must be a regular directory")
    dist.mkdir(exist_ok=True)
    release, seal = dist / ARCHIVE_DIR, dist / SEAL
    if exists(release) or exists(seal):
        raise ValueError("Release destination changed during verification. Preserve it and inspect the checkout.")
    names = expected_names(source)
    with tempfile.TemporaryDirectory(prefix=".autodev-stage-", dir=dist) as scratch:
        candidate = Path(scratch) / ARCHIVE_DIR
        candidate.mkdir()
        for name in names:
            original = artifacts / name
            checksum = digest(original)
            destination = candidate / name
            shutil.copyfile(original, destination)
            if checksum != digest(destination):
                raise ValueError(f"Archive bytes changed during staging: {name}")
        content = manifest(candidate)
        workflow_stage = [
            sys.executable, "-I", str(source / ".github/scripts/lucid-memory-release.py"),
            "stage", str(candidate), str(Path(scratch) / "workflow-stage"),
        ]
        print("+", *workflow_stage, flush=True)
        subprocess.run(workflow_stage, check=True)
        print("Workflow staging inventory accepted (exit 0).")
        with seal.open("x", encoding="utf-8") as record:
            record.write(content)
        try:
            candidate.rename(release)
        except OSError:
            seal.unlink()
            raise
    if content != manifest(release):
        raise ValueError("The installed release output differs from the tested archives")
    print("Staged exactly seven verified archives (SHA-256).")
    print(content, end="")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    check = commands.add_parser("prepare")
    check.add_argument("checkout", type=Path)
    output = commands.add_parser("stage")
    output.add_argument("checkout", type=Path)
    output.add_argument("artifacts", type=Path)
    output.add_argument("source", type=Path)
    args = parser.parse_args()
    try:
        if args.mode == "prepare":
            prepare(args.checkout)
        else:
            stage(args.checkout, args.artifacts, args.source)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from error


if __name__ == "__main__":
    main()
