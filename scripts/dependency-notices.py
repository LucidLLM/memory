"""Generate and verify lockfile-based dependency notices using only the Python standard library."""

import argparse
import base64
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from email.parser import BytesParser
import hashlib
from io import BytesIO
import json
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile
import tomllib
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler

NPM_LOCK = Path("package-lock.json")
PYTHON_LOCK = Path("packages/python/uv.lock")
PYTHON_PROJECT = PYTHON_LOCK.with_name("pyproject.toml")
CATALOG = Path("notices/locked.json")
NPM_WORKSPACES = ("contracts", "core", "server", "client", "react")
CONTAINER = "services/memory"
PYTHON = "packages/python"
MAX_ARCHIVE = 64 * 1024 * 1024
MAX_NOTICE = 1024 * 1024
NOTICE_NAME = re.compile(r"^(licen[cs]es?|copying|copyright|notices?)(?:[. _-].*)?$", re.IGNORECASE)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def npm_dependencies(packages, roots):
    found = set()
    pending = list(roots)
    while pending:
        key = pending.pop()
        if key in found:
            continue
        found.add(key)
        item = packages[key]
        if "link" in item:
            pending.append(item["resolved"])
            continue
        for field in ("dependencies", "optionalDependencies", "peerDependencies"):
            for name in item.get(field, {}):
                for parent in (PurePosixPath(key), *PurePosixPath(key).parents):
                    # A node_modules directory is a search result, not a package location.
                    if parent.name == "node_modules":
                        continue
                    candidate = (parent / "node_modules" / name).as_posix()
                    if candidate in packages:
                        pending.append(candidate)
                        break
                else:
                    if field == "dependencies" or (field == "peerDependencies" and not
                            item.get("peerDependenciesMeta", {}).get(name, {}).get("optional")):
                        raise ValueError(f"Unresolved locked dependency {name} from {key}")
    return found


def locked_inventory():
    packages = json.loads(NPM_LOCK.read_bytes())["packages"]
    scopes = defaultdict(list)
    for workspace in (*[f"packages/{name}" for name in NPM_WORKSPACES], CONTAINER):
        for key in npm_dependencies(packages, [workspace]):
            scopes[key].append(workspace)
    npm = []
    for key, item in sorted(packages.items()):
        if not key.startswith("node_modules/") or item.get("link"):
            continue
        npm.append({
            "ecosystem": "npm", "location": key, "name": key.split("node_modules/")[-1],
            "version": item["version"], "url": item["resolved"], "hash": item["integrity"],
            "license": item.get("license"),
            "flags": {k: item[k] for k in ("dev", "optional", "devOptional", "peer", "os", "cpu", "libc") if k in item},
            "scopes": sorted(scopes[key]) or ["workspace"],
        })

    packages = {item["name"]: item for item in tomllib.loads(PYTHON_LOCK.read_text())["package"]}
    roots = [item for item in packages.values() if item["source"] == {"editable": "."}]
    if len(roots) != 1:
        raise ValueError("Expected one editable Python SDK in the lockfile")
    pending = [item["name"] for item in roots[0]["dependencies"]]
    runtime = set()
    while pending:
        name = pending.pop()
        if name in runtime:
            continue
        runtime.add(name)
        pending.extend(item["name"] for item in packages[name].get("dependencies", []))
    markers = defaultdict(set)
    for item in packages.values():
        for dependency in item.get("dependencies", []):
            if "marker" in dependency:
                markers[dependency["name"]].add(dependency["marker"])
    project = tomllib.loads(PYTHON_PROJECT.read_text())
    backend_module = project["build-system"]["build-backend"]
    backend = backend_module.replace("_", "-")
    if project["build-system"]["requires"] != [f"{backend_module}=={packages[backend]['version']}"]:
        raise ValueError("Python build-system inputs differ from the locked backend")
    python = []
    for name, item in sorted(packages.items()):
        if item["source"] == {"editable": "."}:
            continue
        if item["source"] != {"registry": "https://pypi.org/simple"}:
            raise ValueError("Expected a reviewed PyPI registry input")
        python.append({
            "ecosystem": "python", "name": name, "version": item["version"],
            "url": item["sdist"]["url"], "hash": item["sdist"]["hash"],
            "flags": {"marker": sorted(markers[name]), "wheel_count": len(item.get("wheels", [])),
                      "build_backend": name == backend},
            "scopes": [PYTHON] if name in runtime else ["workspace"],
        })
    return {
        "format": 1,
        "tool": f"scripts/dependency-notices.py (Python {sys.version_info.major}.{sys.version_info.minor})",
        "inputs": {str(path): sha256(path.read_bytes()) for path in (NPM_LOCK, PYTHON_LOCK, PYTHON_PROJECT)},
        "packages": [*npm, *python],
    }


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("Registry artifact redirect refused")


def inspect_locked(record):
    url = urlsplit(record["url"])
    host = "registry.npmjs.org" if record["ecosystem"] == "npm" else "files.pythonhosted.org"
    if url.scheme != "https" or url.netloc != host or url.query or url.fragment:
        raise ValueError(f"Unreviewed source for {record['name']}")
    with build_opener(ProxyHandler({}), NoRedirects()).open(url.geturl(), timeout=30) as response:
        data = response.read(MAX_ARCHIVE + 1)
    if len(data) > MAX_ARCHIVE:
        raise ValueError(f"Archive exceeds inspection bound for {record['name']}")
    if record["ecosystem"] == "npm":
        expected = "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")
    else:
        expected = "sha256:" + sha256(data)
    if expected != record["hash"]:
        raise ValueError(f"Archive integrity mismatch for {record['name']}")
    files = {}
    metadata = None
    readme_terms = {}
    with tarfile.open(fileobj=BytesIO(data), mode="r:gz") as archive:
        for member in archive:
            path = PurePosixPath(member.name)
            if not member.isfile() or path.is_absolute() or ".." in path.parts:
                continue
            is_metadata = len(path.parts) == 2 and path.name == "PKG-INFO"
            is_notice = NOTICE_NAME.fullmatch(path.name) or any(
                part.lower() in ("license", "licenses", "licences") for part in path.parts[1:-1])
            is_readme = len(path.parts) == 2 and path.name.lower() in ("readme", "readme.md")
            if not (is_metadata or is_notice or is_readme):
                continue
            if member.size > MAX_NOTICE:
                raise ValueError(f"Notice metadata is too large for {record['name']}")
            value = archive.extractfile(member).read()
            if is_metadata and record["ecosystem"] == "python":
                metadata = BytesParser().parsebytes(value, headersonly=True)
                if metadata["Version"] != record["version"]:
                    raise ValueError(f"Python archive version mismatch for {record['name']}")
            if is_readme:
                section = re.search(rb"(?im)^##? +licen[cs]e[^\S\r\n]*\r?\n", value)
                if section:
                    rest = value[section.end():]
                    next_section = re.search(rb"(?m)^#{1,2} +", rest)
                    text = value[section.start():section.end() + next_section.start()] if next_section else value[section.start():]
                    if b"copyright" in text.lower():
                        readme_terms[path.as_posix() + "#license"] = text
            if is_notice:
                key = path.as_posix()
                if key in files:
                    raise ValueError(f"Duplicate notice path in {record['name']}")
                files[key] = value
    license_text = record.get("license")
    if metadata:
        license_text = metadata["License-Expression"] or metadata["License"] or metadata.get_all("Classifier", [])
        if isinstance(license_text, list):
            license_text = [value for value in license_text if value.startswith("License ::")] or None
    return license_text, files or readme_terms


def package_summary(verified):
    issues = []
    if not verified["declared_license"] or (
            isinstance(verified["declared_license"], str) and
            verified["declared_license"].upper() in ("UNKNOWN", "UNLICENSED")):
        issues.append("missing or unclear declared terms")
    if not verified["notices"]:
        issues.append("no matching notice file in the verified archive")
    return issues


def generate(locked):
    corpus = {}
    records = []
    with ThreadPoolExecutor(max_workers=12) as executor:
        results = executor.map(inspect_locked, locked["packages"])
        for record, (license_text, files) in zip(locked["packages"], results, strict=True):
            verified = {"declared_license": license_text, "notices": {}}
            for path, value in sorted(files.items()):
                digest = sha256(value)
                corpus[digest] = base64.b64encode(value).decode("ascii")
                verified["notices"][path] = digest
            verified["review"] = package_summary(verified)
            records.append({**record, "verified": verified})
    return {**locked, "packages": records, "texts": corpus}


def render(catalog, scope):
    title = "Third-party dependency notices"
    records = [item for item in catalog["packages"] if scope is None or scope in item["scopes"]]
    sections = [f"# {title}\n\nLockfile digests (SHA-256)\n", *[
        f"- {name}  {digest}\n" for name, digest in catalog["inputs"].items()
    ], "\n## Locked dependencies\n"]
    used = {}
    for item in records:
        evidence = item["verified"]
        sections.extend([
            f"\n### {item['name']} {item['version']} ({item['ecosystem']})\n\n",
            f"Source: {item['url']}\n\n",
            f"Integrity: {item['hash']}\n\n",
            f"Declared terms: {json.dumps(evidence['declared_license'], ensure_ascii=False)}\n\n",
            f"Scope: {', '.join(item['scopes'])}\n\n",
        ])
        if evidence["review"]:
            sections.append(f"Review before public distribution: {', '.join(evidence['review'])}.\n\n")
        for path, digest in evidence["notices"].items():
            sections.append(f"- {path} (SHA-256 {digest})\n")
            used[digest] = catalog["texts"][digest]
    sections.append("\n## Upstream license and notice texts\n")
    for digest, encoded in sorted(used.items()):
        value = base64.b64decode(encoded, validate=True)
        try:
            notice = value.decode("utf-8")
        except UnicodeDecodeError:
            notice = "Base64-encoded upstream bytes\n" + encoded
        fence = "~" * max(4, 1 + max((len(chunk) for chunk in re.findall(r"~+", notice)), default=0))
        sections.append(f"\n### SHA-256 {digest}\n\n{fence}text\n{notice}\n{fence}\n")
    return "".join(sections).encode("utf-8")


def check(catalog, locked):
    stripped = {key: catalog[key] for key in locked}
    stripped["packages"] = [{k: v for k, v in item.items() if k != "verified"} for item in catalog["packages"]]
    if stripped != locked:
        raise ValueError("Notice inventory differs from dependency locks. Regenerate and review.")
    used = set()
    unresolved = []
    for item in catalog["packages"]:
        verified = item["verified"]
        if item["ecosystem"] == "npm" and verified["declared_license"] != item["license"]:
            raise ValueError(f"Notice terms differ from npm lock for {item['name']}")
        if verified["review"] != package_summary(verified):
            raise ValueError(f"Notice review record differs for {item['name']}")
        if verified["review"] and item["scopes"] != ["workspace"]:
            unresolved.append(f"{item['name']} {item['version']}")
        used.update(verified["notices"].values())
    if unresolved:
        raise ValueError("Resolve applicable artifact notices for " + ", ".join(unresolved))
    if used != set(catalog["texts"]):
        raise ValueError("Notice text inventory has unreferenced or missing entries")
    for digest, encoded in catalog["texts"].items():
        if digest != sha256(base64.b64decode(encoded, validate=True)):
            raise ValueError("Upstream notice text digest differs")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("generate", "check"))
    args = parser.parse_args()
    locked = locked_inventory()
    if args.mode == "generate":
        catalog = generate(locked)
        CATALOG.parent.mkdir(exist_ok=True)
        CATALOG.write_text(json.dumps(catalog, indent=2, ensure_ascii=False) + "\n")
    else:
        catalog = json.loads(CATALOG.read_bytes())
    check(catalog, locked)
    output = {
        Path("notices/THIRD_PARTY_NOTICES.md"): None,
        **{Path(f"notices/{name}.txt"): f"packages/{name}" for name in NPM_WORKSPACES},
        Path("notices/memory-service.txt"): CONTAINER,
        Path("packages/python/THIRD_PARTY_NOTICES.txt"): PYTHON,
    }
    runtime_inventory = Path("notices/memory-service-npm.json")
    runtime_inventory_bytes = (json.dumps([item["location"] for item in catalog["packages"]
                                         if CONTAINER in item["scopes"]], indent=2) + "\n").encode("utf-8")
    if args.mode == "generate":
        runtime_inventory.write_bytes(runtime_inventory_bytes)
    elif runtime_inventory.read_bytes() != runtime_inventory_bytes:
        raise ValueError(f"Generated runtime dependency inventory differs at {runtime_inventory}")
    for path, scope in output.items():
        expected = render(catalog, scope)
        if args.mode == "generate":
            path.write_bytes(expected)
        elif path.read_bytes() != expected:
            raise ValueError(f"Generated notices differ at {path}")
    issues = [item for item in catalog["packages"] if item["verified"]["review"]]
    print(f"Checked {len(catalog['packages'])} locked dependencies, {len(catalog['texts'])} "
          f"upstream texts, and {len(output)} notice outputs plus the runtime inventory. {len(issues)} entries have review notes.")


if __name__ == "__main__":
    main()
