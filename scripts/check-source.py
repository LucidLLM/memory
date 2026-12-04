"""Verify the standalone source inventory and repository Markdown links."""

import argparse
from collections import Counter
from filecmp import cmp
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent
GENERATED_DIRS = {".git", ".venv", "node_modules", "dist", "web-dist", "coverage", "__pycache__", ".pytest_cache"}
GENERATED_SUFFIXES = (".pyc", ".pyo", ".tsbuildinfo", ".tgz", ".whl", ".tar.gz", ".dump", ".dump.sha256")
INLINE_LINK = re.compile(r"\]\(\s*(?:<([^>]+)>|([^\s)]+))")
REFERENCE_LINK = re.compile(r"^\s*\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))")
HEADING = re.compile(r"^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$")


def inventory(root=ROOT):
    if (root / ".git").exists():
        encoded = subprocess.check_output(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
            cwd=root,
        )
        return sorted(set(os.fsdecode(encoded).rstrip("\0").split("\0")) - {""})

    paths = []
    for directory, subdirs, filenames in os.walk(root):
        subdirs[:] = sorted(set(subdirs) - GENERATED_DIRS)
        for name in [*filenames, *(name for name in subdirs if (Path(directory) / name).is_symlink())]:
            paths.append((Path(directory) / name).relative_to(root).as_posix())
    return sorted(paths)


def generated_file(name):
    filename = PurePosixPath(name).name
    return filename.endswith(GENERATED_SUFFIXES) or filename == ".coverage" or filename.startswith(".coverage.")


def allowed(name, root=ROOT):
    parts = PurePosixPath(name).parts
    if PurePosixPath(name).is_absolute() or ".." in parts or GENERATED_DIRS.intersection(parts):
        return False
    filename = parts[-1]
    if generated_file(name):
        return False
    if filename == ".env" or filename.startswith(".env.") and not filename.endswith(".example"):
        return False
    if filename in {".npmrc", ".netrc", "id_rsa", "id_ed25519"} or filename.endswith((".pem", ".key", ".p12")):
        return False
    path = root / name
    return path.is_file() and not any((root.joinpath(*parts[:index])).is_symlink() for index in range(1, len(parts) + 1))


def markdown_lines(path):
    fence = ""
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if marker and not fence:
            fence = marker[1]
        elif marker and marker[1].startswith(fence):
            fence = ""
        elif not fence:
            yield number, re.sub(r"`+[^`]+`+", "", line)


def anchors(path):
    seen = Counter()
    values = set()
    if path.suffix.lower() != ".md" or not path.is_file():
        return values
    for _, line in markdown_lines(path):
        match = HEADING.match(line)
        if match:
            slug = re.sub(r"[^\w\s-]", "", match[1].lower()).replace(" ", "-")
            occurrence = seen[slug]
            seen[slug] += 1
            values.add(f"{slug}-{occurrence}" if occurrence else slug)
        values.update(re.findall(r"<a\s+(?:id|name)=[\"']([^\"']+)", line))
    return values


def check_docs(paths):
    errors = []
    count = 0
    available = {ROOT / name for name in paths}
    directories = {parent for path in available for parent in path.parents if parent.is_relative_to(ROOT)}
    for name in paths:
        source = ROOT / name
        if source.suffix.lower() != ".md":
            continue
        for number, line in markdown_lines(source):
            for match in [*INLINE_LINK.finditer(line), *REFERENCE_LINK.finditer(line)]:
                link = match[1] or match[2]
                url = urlsplit(link)
                if url.scheme or url.netloc:
                    continue
                fragment = unquote(url.fragment)
                pathname = unquote(url.path)
                destination = source
                if pathname:
                    destination = Path(os.path.abspath(source.parent / pathname))
                count += 1
                if destination not in available and destination not in directories:
                    errors.append(f"{name}:{number}: missing local target {link}")
                elif fragment and fragment not in anchors(destination):
                    errors.append(f"{name}:{number}: missing local anchor {link}")
    if errors:
        raise SystemExit("\n".join(errors))
    print(f"Checked {count} local Markdown paths and anchors.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("distribution", "docs", "snapshot", "compare"))
    parser.add_argument("destination", type=Path, nargs="?")
    args = parser.parse_args()

    paths = inventory()
    if args.mode == "compare":
        checkout = args.destination
        if checkout is None or not checkout.is_dir() or checkout == ROOT:
            raise SystemExit("Supply the source checkout to compare with the tested snapshot.")
        tested = [name for name in paths if not generated_file(name)]
        current = inventory(checkout)
        if tested != current:
            raise SystemExit("The checkout source inventory changed during verification.")
        for name in tested:
            if not allowed(name, checkout) or not allowed(name) or not cmp(ROOT / name, checkout / name, shallow=False):
                raise SystemExit(f"The checkout source changed during verification at {name}.")
        print(f"Compared {len(tested)} tested source files to the unchanged checkout.")
        return
    if not paths:
        raise SystemExit("No source paths found. Run the verifier in the LucidLLM Memory checkout.")
    for name in paths:
        if not allowed(name):
            raise SystemExit(f"Unsafe or missing source path: {name}. Inspect Git status and the source allowlist.")
    if (ROOT / "LICENSE").read_bytes() != (ROOT / "packages/python/LICENSE").read_bytes():
        raise SystemExit("The Python distribution license differs from the repository license.")
    if (ROOT / "NOTICE").read_bytes() != (ROOT / "packages/python/NOTICE").read_bytes():
        raise SystemExit("The Python distribution NOTICE differs from the repository NOTICE.")

    if args.mode == "docs":
        check_docs(paths)
    elif args.mode == "snapshot":
        if args.destination is None or args.destination.exists() or args.destination.resolve().is_relative_to(ROOT):
            raise SystemExit("Supply a new snapshot path outside the checkout.")
        args.destination.mkdir()
        for name in paths:
            target = args.destination / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, target)
        print(f"Copied {len(paths)} source files to isolated verification workspace.")
    else:
        print(f"Checked {len(paths)} standalone source files.")


if __name__ == "__main__":
    main()
