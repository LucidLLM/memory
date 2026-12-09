#!/usr/bin/env python3
"""Verify provenance and publish LucidLLM Memory candidates from GitHub Actions."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from urllib.parse import urlencode


RELEASE_BRANCHES = {"main", "automation/lucid-memory-subscription"}
BUILD_PATH = ".github/workflows/lucid-memory-campaign.yml"
HELPER_PATH = ".github/scripts/lucid-memory-release.py"
RELEASE_MARKER = "Lucid-Memory-Release: prerelease"
PHASE_PREFIX = "Lucid-Memory-Phase: "
PHASE_PATTERN = re.compile(r"1D|E(?:0[1-9]|1[0-2])")
SHA_PATTERN = re.compile(r"[0-9a-f]{40}")
REPO_PATTERN = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
ASSET_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+-]*")
EXPECTED_COUNTS = {".tgz": 5, ".whl": 1, ".tar.gz": 1}
MANIFEST = "SHA256SUMS"


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def release_phase(message: str) -> str | None:
    lines = message.splitlines()
    if RELEASE_MARKER not in lines:
        return None
    requested = [line.removeprefix(PHASE_PREFIX) for line in lines if line.startswith(PHASE_PREFIX)]
    require(
        lines.count(RELEASE_MARKER) == 1
        and len(requested) == 1
        and bool(PHASE_PATTERN.fullmatch(requested[0])),
        "A release commit requires one release marker and exactly one 1D or E01–E12 phase line.",
    )
    return requested[0]


def event_payload() -> dict:
    return json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))


def outputs(**values) -> None:
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as stream:
        for key, value in values.items():
            require("\n" not in str(value) and "\r" not in str(value), "Invalid multiline output.")
            stream.write(f"{key}={value}\n")


def identify_push() -> None:
    event = event_payload()
    head = event.get("head_commit") or {}
    require(event.get("ref") in {f"refs/heads/{branch}" for branch in RELEASE_BRANCHES}, "Unexpected build branch.")
    require(head.get("id") == os.environ["GITHUB_SHA"], "The checkout SHA differs from the push.")
    phase = release_phase(head.get("message", ""))
    require(phase is not None, "The release marker must occupy its own exact line.")
    outputs(phase=phase)


def gh(*arguments: str, missing_ok: bool = False, timeout: int = 90) -> str | None:
    completed = subprocess.run(
        ["gh", *arguments], capture_output=True, text=True, timeout=timeout, check=False,
        env={**os.environ, "GH_HOST": "github.com", "GH_PROMPT_DISABLED": "1"},
    )
    if completed.returncode == 0:
        return completed.stdout
    if missing_ok and "HTTP 404" in completed.stderr:
        return None
    # GitHub CLI redacts its token normally. Redact it again before reporting errors.
    detail = completed.stderr.strip()
    if token := os.environ.get("GH_TOKEN"):
        detail = detail.replace(token, "[redacted]")
    raise ValueError(f"gh {' '.join(arguments[:2])} failed: {detail[:1500]}")


def api(endpoint: str, *arguments: str, paginated: bool = False, missing_ok: bool = False):
    options = ["--paginate", "--slurp"] if paginated else []
    response = gh(
        "api", "-H", "X-GitHub-Api-Version: 2026-03-10", *options, endpoint, *arguments,
        missing_ok=missing_ok,
    )
    if response is None:
        return None
    if not response.strip():
        return {}
    result = json.loads(response)
    return [item for page in result for item in page] if paginated else result


def repository() -> str:
    repo = os.environ["GITHUB_REPOSITORY"]
    require(bool(REPO_PATTERN.fullmatch(repo)), "Invalid GitHub repository name.")
    return repo


def require_private_repository(repo: str) -> None:
    metadata = api(f"repos/{repo}")
    require(
        isinstance(metadata, dict) and metadata.get("private") is True
        and metadata.get("visibility") == "private",
        "Automated prereleases require a private GitHub repository.",
    )


def file_sha(repo: str, path: str, revision: str) -> str:
    result = api(f"repos/{repo}/contents/{path}?{urlencode({'ref': revision})}")
    require(result.get("type") == "file", f"Expected a regular repository file at {path}.")
    return result["sha"]


def select_run() -> None:
    event = event_payload()
    run = event["workflow_run"]
    repo = repository()
    sha = run.get("head_sha", "")
    base = os.environ["GITHUB_SHA"]
    run_id = run.get("id")
    attempt = run.get("run_attempt")
    workflow_id = run.get("workflow_id")
    require(bool(SHA_PATTERN.fullmatch(sha)), "Invalid candidate commit SHA.")
    require(bool(SHA_PATTERN.fullmatch(base)), "Invalid controller commit SHA.")
    require(all(type(n) is int and n > 0 for n in (run_id, attempt, workflow_id)), "Invalid producer run IDs.")
    require(
        run.get("head_branch") in RELEASE_BRANCHES and run.get("event") == "push"
        and run.get("conclusion") == "success"
        and (run.get("head_repository") or {}).get("full_name") == repo,
        "The producer must be a successful push workflow from an approved branch of this repository.",
    )
    commit = api(f"repos/{repo}/commits/{sha}")
    require(commit.get("sha") == sha, "The producer commit could not be verified.")
    phase = release_phase(commit["commit"]["message"])
    if phase is None:
        # The producer is also triggered by ordinary checkpoints with a skipped release job.
        outputs(publish="false")
        return

    workflow = api(f"repos/{repo}/actions/workflows/{workflow_id}")
    require(workflow.get("path") == BUILD_PATH, "The producer is not the approved verification workflow.")
    for path in (BUILD_PATH, HELPER_PATH):
        require(
            file_sha(repo, path, sha) == file_sha(repo, path, base),
            f"The campaign has changed trusted release control file {path}.",
        )

    jobs = api(f"repos/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")
    valid = [job for job in jobs["jobs"] if job.get("name") == "Verify release candidate"]
    require(len(valid) == 1 and valid[0].get("conclusion") == "success", "The candidate gate did not pass.")
    outputs(
        publish="true", phase=phase, sha=sha, run_id=run_id,
        artifact=f"lucid-memory-{sha}-attempt-{attempt}",
    )


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inventory(directory: Path, *, require_manifest: bool) -> dict[str, tuple[Path, str]]:
    require(directory.is_dir() and not directory.is_symlink(), "Missing or unsafe candidate directory.")
    result = {}
    for path in sorted(directory.iterdir()):
        require(path.is_file() and not path.is_symlink(), f"Unexpected artifact entry: {path.name}.")
        require(bool(ASSET_PATTERN.fullmatch(path.name)), f"Unsafe artifact name: {path.name}.")
        require(path.stat().st_size > 0, f"Empty artifact: {path.name}.")
        if path.name != MANIFEST:
            result[path.name] = (path, digest(path))
    counts = {suffix: sum(name.endswith(suffix) for name in result) for suffix in EXPECTED_COUNTS}
    require(
        len(result) == sum(EXPECTED_COUNTS.values()) and counts == EXPECTED_COUNTS,
        "Expected exactly five npm .tgz files, one Python wheel and one Python sdist.",
    )

    manifest = directory / MANIFEST
    expected_text = "".join(f"{sha}  {name}\n" for name, (_, sha) in result.items())
    if manifest.exists():
        require(manifest.read_bytes() == expected_text.encode(), "The package checksum manifest disagrees.")
    elif require_manifest:
        raise ValueError("The downloaded artifact is missing SHA256SUMS.")
    return result


def stage(source: Path, destination: Path) -> None:
    assets = inventory(source, require_manifest=False)
    destination.mkdir(mode=0o700)
    for name, (path, _) in assets.items():
        shutil.copyfile(path, destination / name)
    manifest = "".join(f"{sha}  {name}\n" for name, (_, sha) in assets.items())
    (destination / MANIFEST).write_text(manifest, encoding="utf-8")
    inventory(destination, require_manifest=True)


def tag_sha(repo: str, tag: str) -> str | None:
    ref = api(f"repos/{repo}/git/ref/tags/{tag}", missing_ok=True)
    if ref is None:
        return None
    require(ref.get("ref") == f"refs/tags/{tag}" and ref["object"].get("type") == "commit",
            f"Unexpected GitHub ref for {tag}.")
    return ref["object"]["sha"]


def read_release(repo: str, tag: str, source_sha: str) -> dict | None:
    releases = api(f"repos/{repo}/releases?per_page=100", paginated=True)
    matches = [release for release in releases if release.get("tag_name") == tag]
    if not matches:
        return None
    require(len(matches) == 1, f"Conflicting releases for {tag}.")
    release = matches[0]
    # Older prereleases used the former brand in the exact source marker.
    accepted_provenance = {
        f"Verified LucidLLM Memory source: {source_sha}",
        f"Verified Lucid Memory source: {source_sha}",
    }
    require(
        release.get("prerelease") and not accepted_provenance.isdisjoint((release.get("body") or "").splitlines()),
        f"The existing release {tag} is outside this workflow's scope.",
    )
    return release


def remote_assets(repo: str, release: dict, assets: dict[str, tuple[Path, str]]) -> set[str]:
    records = api(f"repos/{repo}/releases/{release['id']}/assets?per_page=100", paginated=True)
    present = set()
    for record in records:
        name = record.get("name")
        require(name in assets and name not in present, f"Unexpected GitHub release asset {name!r}.")
        path, checksum = assets[name]
        if release["draft"] and record.get("state") == "starter" and record.get("size") == 0:
            # The REST API can leave a zero-byte placeholder after an interrupted upload.
            api(f"repos/{repo}/releases/assets/{record['id']}", "--method", "DELETE")
            continue
        require(
            record.get("state") == "uploaded"
            and record.get("size") == path.stat().st_size
            and record.get("digest") == f"sha256:{checksum}",
            f"GitHub release asset {name!r} disagrees with verified bytes.",
        )
        present.add(name)
    return present


def publish(directory: Path) -> None:
    repo = repository()
    require_private_repository(repo)
    sha = os.environ["LUCID_SOURCE_SHA"]
    phase = os.environ["LUCID_PHASE"]
    run_id = os.environ["LUCID_SOURCE_RUN"]
    require(bool(SHA_PATTERN.fullmatch(sha)), "Invalid tested commit SHA.")
    require(bool(PHASE_PATTERN.fullmatch(phase)), "Invalid release phase.")
    require(bool(re.fullmatch(r"[1-9][0-9]*", run_id)), "Invalid source run.")
    assets = inventory(directory, require_manifest=True)
    manifest = directory / MANIFEST
    assets[MANIFEST] = (manifest, digest(manifest))

    tag = f"lucid-memory-prerelease-{sha}"
    provenance = f"Verified LucidLLM Memory source: {sha}"
    release = read_release(repo, tag, sha)
    current = tag_sha(repo, tag)
    if current is None:
        require(release is None, "An existing release has lost its verified source tag.")
        api(
            f"repos/{repo}/git/refs", "--method", "POST",
            "-f", f"ref=refs/tags/{tag}", "-f", f"sha={sha}",
        )
    require(tag_sha(repo, tag) == sha, "The prerelease tag points somewhere other than the verified commit.")

    if release is None:
        notes = (
            f"LucidLLM Memory campaign phase {phase}.\n\n{provenance}\n\n"
            f"[Verification run](https://github.com/{repo}/actions/runs/{run_id}). "
            "See SHA256SUMS for the verified assets."
        )
        gh(
            "release", "create", tag, "--repo", repo, "--verify-tag", "--draft", "--prerelease",
            "--title", f"LucidLLM Memory {phase} ({sha[:12]})", "--notes", notes,
        )
        release = read_release(repo, tag, sha)
        require(release is not None, "GitHub has not exposed the new draft release yet.")

    present = remote_assets(repo, release, assets)
    missing = [str(path) for name, (path, _) in assets.items() if name not in present]
    if release["draft"]:
        if missing:
            gh("release", "upload", tag, "--repo", repo, *missing, timeout=360)
        require(remote_assets(repo, release, assets) == set(assets), "The draft has incomplete verified assets.")
        require(tag_sha(repo, tag) == sha, "The verified tag changed before publication.")
        require_private_repository(repo)
        gh("release", "edit", tag, "--repo", repo, "--draft=false", "--prerelease")
        release = read_release(repo, tag, sha)
        require(release is not None and not release["draft"], "GitHub has not exposed the published release yet.")
    require(remote_assets(repo, release, assets) == set(assets), "The published release has incomplete verified assets.")
    require(tag_sha(repo, tag) == sha, "The published tag changed.")
    print(f"Verified prerelease https://github.com/{repo}/releases/tag/{tag}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("identify-push")
    commands.add_parser("select-run")
    stage_parser = commands.add_parser("stage")
    stage_parser.add_argument("source", type=Path)
    stage_parser.add_argument("destination", type=Path)
    publish_parser = commands.add_parser("publish")
    publish_parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "identify-push":
            identify_push()
        elif args.command == "select-run":
            select_run()
        elif args.command == "stage":
            stage(args.source, args.destination)
        else:
            publish(args.directory)
    except (KeyError, OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, f"LucidLLM Memory release: {error}\n")


if __name__ == "__main__":
    main()
