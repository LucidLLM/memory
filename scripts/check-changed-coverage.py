"""Measure native coverage at candidate source coordinates."""

import argparse
import ast
import hashlib
import io
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tokenize


PACKAGE_CHECK = runpy.run_path(str(Path(__file__).with_name("check-package-coverage.py")))
SOURCE = re.compile(r"(?:packages|services|demo|examples)/[^/]+/src/(?!.*\.d\.ts$).+\.(?:ts|tsx)$")
PYTHON_SDK = "packages/python/src/lucidllm_memory/"
DEV13_PYTHON_SDK = "packages/python/src/lucidnodes_memory/"
PYTHON = re.compile(r"(?:packages/python/src/(?:lucidllm_memory|lucidnodes_memory)|examples/python)/.+\.py$")
BOUNDARY = re.compile(
    r"(?:compose\.yaml|packages/server/migrations/.*\.sql|(?:packages|services|demo|examples)/[^/]+/src/.*\.(?:[cm]ts|[cm]?js|css))$"
)
HUNK = re.compile(rb"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", re.M)


class EvidenceError(ValueError):
    pass


def git(*args):
    return subprocess.check_output(["git", "--no-optional-locks", *args])


def digest(data):
    return hashlib.sha256(data).hexdigest()


def changed_paths(base, candidate, checkout=Path(".")):
    output = git(
        "-C", str(checkout), "diff", "--no-ext-diff", "--no-renames", "--name-status", "-z", base, candidate,
    )
    fields = output.decode().split("\0")[:-1]
    return dict(zip(fields[1::2], fields[::2], strict=True))


def relocated_python_sources(paths):
    return {
        name: old
        for name, status in paths.items()
        if status == "A" and name.startswith(PYTHON_SDK) and PYTHON.fullmatch(name)
        if paths.get(old := DEV13_PYTHON_SDK + name[len(PYTHON_SDK):]) == "D"
    }


def capture(base):
    if not re.fullmatch(r"[0-9a-f]{40}", base):
        raise EvidenceError("Supply the full 40-character comparison commit SHA.")
    if git("status", "--porcelain", "--untracked-files=normal"):
        raise EvidenceError("Commit the candidate in a clean checkout before measuring changed coverage.")
    candidate = git("rev-parse", "HEAD").decode().strip()
    if git("rev-parse", "--verify", base + "^{commit}").decode().strip() != base:
        raise EvidenceError("The comparison SHA must identify a commit.")
    if subprocess.run(
        ["git", "merge-base", "--is-ancestor", base, candidate], check=False
    ).returncode:
        raise EvidenceError("The comparison commit must be an ancestor of the tested candidate.")
    scopes = {"typescript": {}, "python": {}}
    boundaries, removed = {}, {}
    paths = changed_paths(base, candidate)
    relocations = relocated_python_sources(paths)
    relocated_from = set(relocations.values())
    for name, status in paths.items():
        is_python = bool(PYTHON.fullmatch(name))
        is_typescript = bool(SOURCE.fullmatch(name))
        if BOUNDARY.fullmatch(name):
            boundaries[name] = digest(git("cat-file", "blob", f"{base if status == 'D' else candidate}:{name}"))
        elif is_typescript or is_python:
            if status == "D":
                if name not in relocated_from:
                    removed[name] = digest(git("cat-file", "blob", f"{base}:{name}"))
                continue
            content = git("cat-file", "blob", f"{candidate}:{name}")
            path = Path(name)
            if path.is_symlink() or not path.is_file() or path.read_bytes() != content:
                raise EvidenceError(f"Working source differs from the candidate Git blob for {name}.")
            before_name = relocations.get(name, name)
            diff_inputs = (
                (f"{base}:{before_name}", f"{candidate}:{name}")
                if before_name != name else (base, candidate, "--", ":(literal)" + name)
            )
            revisions = git(
                "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color",
                "--text", "--unified=0", "--inter-hunk-context=0", *diff_inputs,
            )
            changed = set()
            for old_start, old_count, start, count in HUNK.findall(revisions):
                start, count = int(start), int(count or b"1")
                if count:
                    changed.update(range(start, start + count))
                else:
                    old_start, old_count = int(old_start), int(old_count or b"1")
                    before = git("cat-file", "blob", f"{base}:{before_name}").decode()
                    after = content.decode()
                    changed.update(deletion_anchors(before, after, old_start, old_count, start, is_python))
            language = "python" if is_python else "typescript"
            scopes[language][name] = {"sha256": digest(content), "lines": sorted(changed)}
            if is_typescript:
                scopes[language][name]["added"] = status == "A"
    return {
        **scopes, "base": base, "candidate": candidate, "tree": git("rev-parse", "HEAD^{tree}").decode().strip(),
        "integration_boundaries": boundaries, "removed_sources": removed,
    }


def verify_source(manifest):
    for language in ("typescript", "python"):
        for name, record in manifest[language].items():
            if digest(Path(name).read_bytes()) != record["sha256"]:
                raise EvidenceError(f"Changed source no longer matches the snapshot for {name}.")


def read_lcov(path):
    return {name: record[1:] for name, record in PACKAGE_CHECK["read_node_lcov"](path, source_mapped=True).items()}


def typescript_report(name, selected_lines, reports):
    if name not in reports:
        raise EvidenceError(f"Missing native TypeScript source coverage for {name}.")
    lines, branches = reports[name]
    if missing := selected_lines - lines.keys():
        raise EvidenceError(f"Missing native line counters for {name}:{sorted(missing)}.")
    return [lines[line] > 0 for line in selected_lines], branches


def new_typescript_diagnostic(scope, syntax, reports):
    additions = 0
    counts = [0, 0, 0, 0]
    for name, record in scope.items():
        added = record.get("added", False)
        if type(added) is not bool:
            raise EvidenceError(f"Invalid TypeScript addition flag for {name}.")
        if not added:
            continue
        additions += 1
        relevant = syntax[name]
        if not relevant["lines"] and not relevant["owners"] and name not in reports:
            continue
        lines, branches = typescript_report(name, set(relevant["lines"]), reports)
        counts[0] += sum(lines)
        counts[1] += len(lines)
        counts[2] += sum(position is not None and count > 0 for (position, _, _), count in branches.items())
        counts[3] += len(branches)
    if additions:
        line_hits, line_total, branch_hits, branch_total = counts
        print(f"TypeScript whole-file additions (diagnostic only): files {additions}, "
              f"lines {line_hits}/{line_total}, branches {branch_hits}/{branch_total}.")


def reviews_for_sources(scope, legacy, revisions):
    reviewed = dict(legacy)
    for name, record in scope.items():
        versions = revisions.get(name, {})
        if not isinstance(versions, dict) or any(not re.fullmatch(r"[0-9a-f]{64}", sha) for sha in versions):
            raise EvidenceError(f"Malformed TypeScript branch review revisions for {name}.")
        source_digest = record["sha256"]
        if source_digest not in versions:
            continue
        entry = versions[source_digest]
        if not isinstance(entry, dict) or entry.keys() != {"reviews"}:
            raise EvidenceError(f"Malformed TypeScript branch review revision for {name}:{source_digest}.")
        previous = legacy.get(name)
        if isinstance(previous, dict) and previous.get("sha256") == source_digest:
            raise EvidenceError(f"Duplicate TypeScript branch review revision for {name}:{source_digest}.")
        reviewed[name] = {"sha256": source_digest, "reviews": entry["reviews"]}
    return reviewed


def select_branch_review(name, source_digest, owners, entry):
    unresolved = f"Unresolved TypeScript branch ownership for {name}:{owners}."
    if not isinstance(entry, dict) or entry.get("sha256") != source_digest:
        raise EvidenceError(unresolved)
    selected = frozenset(owners)
    if "reviews" not in entry:
        if not selected <= set(entry.get("owners", [])) or not entry.get("checks"):
            raise EvidenceError(unresolved)
        return entry

    reviews = entry["reviews"]
    if entry.keys() != {"sha256", "reviews"} or not isinstance(reviews, list) or not reviews:
        raise EvidenceError(f"Malformed TypeScript branch reviews for {name}.")
    by_owners = {}
    malformed = f"Malformed TypeScript branch review for {name}."
    for review in reviews:
        if not isinstance(review, dict) or review.keys() != {"owners", "anchors", "checks"}:
            raise EvidenceError(malformed)
        starts, anchors, checks = review["owners"], review["anchors"], review["checks"]
        if (not isinstance(starts, list) or not starts or
                any(type(owner) is not int or owner < 1 for owner in starts) or len(set(starts)) != len(starts) or
                not isinstance(anchors, dict) or not anchors or
                any(not isinstance(line, str) or not re.fullmatch(r"[1-9][0-9]*", line) or
                    type(count) is not int or count < 1
                    for line, count in anchors.items()) or
                not isinstance(checks, list) or not checks or
                any(not isinstance(check, str) or not check.strip() for check in checks)):
            raise EvidenceError(malformed)
        key = frozenset(starts)
        if key in by_owners:
            raise EvidenceError(f"Ambiguous TypeScript branch reviews for {name}:{sorted(key)}.")
        by_owners[key] = review
    if selected not in by_owners:
        raise EvidenceError(f"No exact TypeScript branch review for {name}:{owners}.")
    return by_owners[selected]


def typescript_counts(scope, syntax, reports, reviewed, supplemental=None):
    for name, record in scope.items():
        relevant = syntax[name]
        if not relevant["lines"] and not relevant["owners"]:
            yield name, [], []
            continue
        selected_lines = set(relevant["lines"])
        lines, branches = typescript_report(name, selected_lines, reports)
        anchors = set(selected_lines)
        if relevant["owners"]:
            review = select_branch_review(name, record["sha256"], relevant["owners"], reviewed.get(name))
            reviewed_anchors = {int(anchor) for anchor in review["anchors"]}
            owner_spans = relevant["ownerSpans"]
            proven = (supplemental or {}).get(name, ())
            positioned = {position for position, _, _ in branches if position is not None}
            if not all(
                any(owner <= anchor <= owner_spans[str(owner)] for anchor in reviewed_anchors) or
                (owner in proven and not any(owner <= position <= owner_spans[str(owner)] for position in positioned))
                for owner in relevant["owners"]
            ) or not all(
                any(owner <= anchor <= owner_spans[str(owner)] for owner in relevant["owners"])
                for anchor in reviewed_anchors
            ):
                raise EvidenceError(f"Reviewed branch anchors do not cover their TypeScript owners for {name}.")
            for anchor, minimum in review["anchors"].items():
                anchor = int(anchor)
                outcomes = [count for key, count in branches.items() if key[0] == anchor]
                if type(minimum) is not int or minimum < 1 or len(outcomes) != minimum:
                    raise EvidenceError(f"Missing reviewed branch counters for {name}:{anchor}.")
                if 0 in outcomes:
                    raise EvidenceError(f"Uncovered reviewed branch for {name}:{anchor}.")
                anchors.add(anchor)
            print(f"Changed critical checks {name}: " + " | ".join(review["checks"]))
        # An unmapped native branch is retained as uncovered for a measured file.
        yield name, lines, [
            position is not None and count > 0
            for (position, _, _), count in branches.items() if position is None or position in anchors
        ]


def python_statements(source):
    ignored = {tokenize.COMMENT, tokenize.NL, tokenize.INDENT, tokenize.DEDENT, tokenize.ENDMARKER}
    statement = set()
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type == tokenize.NEWLINE:
            if statement:
                yield statement
            statement = set()
        elif token.type not in ignored:
            statement.update(range(token.start[0], token.end[0] + 1))


def python_anchors(source, changed):
    """Expand changed tokens to native line and branch coordinates in their logical statement."""
    changed = set(changed)
    return set().union(*(statement for statement in python_statements(source) if statement & changed))


def deletion_anchors(before, after, old_start, old_count, start, is_python):
    old_lines, current = before.splitlines(), after.splitlines()
    adjacent = set(line for line in (start, start + 1) if 0 < line <= len(current))
    old_end = old_start + old_count - 1
    if is_python:
        for old in python_anchors(before, range(old_start, old_end + 1)):
            if old_start <= old <= old_end:
                continue
            line = start + old - (old_start - 1 if old < old_start else old_end)
            if 0 < line <= len(current) and current[line - 1] == old_lines[old - 1]:
                adjacent.add(line)
    else:
        for step, initial in ((-1, start), (1, start + 1)):
            line = initial
            while 0 < line <= len(current) and (not current[line - 1].strip() or current[line - 1].lstrip().startswith("//")):
                line += step
            if 0 < line <= len(current):
                adjacent.add(line)
    return adjacent


def python_non_executable(source):
    lines = source.split("\n")
    ignored = {line for line, text in enumerate(lines, 1) if text.strip() in {"else:", "finally:"}}
    tree = ast.parse(source)
    nodes = list(ast.walk(tree))
    parents = {child: parent for parent in nodes for child in ast.iter_child_nodes(parent)}
    functions = (ast.FunctionDef, ast.AsyncFunctionDef)
    scopes = (ast.Module, ast.ClassDef, *functions)
    for node in nodes:
        if isinstance(node, scopes) and ast.get_docstring(node):
            docstring = node.body[0]
            ignored.update(range(docstring.lineno, docstring.end_lineno + 1))
        if not isinstance(node, ast.AnnAssign) or not node.simple or node.value is not None:
            continue
        scope = parents[node]
        while not isinstance(scope, scopes):
            scope = parents[scope]
        if not isinstance(scope, functions):
            continue
        # Tokens from a sibling statement on either end of the annotation must still require coverage.
        prefix = lines[node.lineno - 1].encode()[:node.col_offset].strip()
        suffix = lines[node.end_lineno - 1].encode()[node.end_col_offset:].strip()
        if not prefix and (not suffix or suffix.startswith(b"#")):
            ignored.update(range(node.lineno, node.end_lineno + 1))
    return ignored


def python_counts(scope, report_path):
    PACKAGE_CHECK["check_python_config"]()
    PACKAGE_CHECK["python_reports"](report_path)
    report = PACKAGE_CHECK["read_json"](report_path)
    for name, record in scope.items():
        if name not in report["files"]:
            raise EvidenceError(f"Missing native Python source coverage for {name}.")
        detail = report["files"][name]
        source = Path(name).read_text(encoding="utf-8")
        anchors = python_anchors(source, record["lines"])
        hit_lines, miss_lines = set(detail["executed_lines"]), set(detail["missing_lines"])
        known = hit_lines | miss_lines | set(detail["excluded_lines"]) | python_non_executable(source)
        if any(statement & anchors and not statement & known for statement in python_statements(source)):
            raise EvidenceError(f"Missing native Python line counters for {name}.")
        hits = set(map(tuple, detail["executed_branches"]))
        misses = set(map(tuple, detail["missing_branches"]))
        yield name, [line in hit_lines for line in anchors & (hit_lines | miss_lines)], [
            arc in hits for arc in hits | misses if arc[0] in anchors
        ]


def enforce(results, language="total"):
    counts = [0, 0, 0, 0]
    for name, lines, branches in results:
        local = [sum(lines), len(lines), sum(branches), len(branches)]
        print(f"Changed coverage {name}: lines {local[0]}/{local[1]}, branches {local[2]}/{local[3]}.")
        counts = [total + increment for total, increment in zip(counts, local, strict=True)]
    print(f"Changed coverage {language}: lines {counts[0]}/{counts[1]}, branches {counts[2]}/{counts[3]}.")
    if counts[0] * 100 < counts[1] * 95 or counts[2] * 100 < counts[3] * 90:
        raise EvidenceError("Changed coverage must reach 95% of executable lines and 90% of branches.")


def demo_cli_supplement(scope, syntax, reports, reviewed, manifest_path, node_tests):
    """Verify one owner whose native arm positions are absent from the pooled report."""
    name, owner = "demo/server/src/cli.ts", 30
    source = scope.get(name)
    if not source or not source["added"] or owner not in syntax[name]["owners"]:
        return {}
    review = select_branch_review(name, source["sha256"], syntax[name]["owners"], reviewed.get(name))
    end = syntax[name]["ownerSpans"][str(owner)]
    _, branches = reports[name]
    if any(position is not None and owner <= position <= end for position, _, _ in branches):
        return {}
    if node_tests is None:
        raise EvidenceError("Missing native demo CLI test identities for the supplemental owner proof.")
    decision = subprocess.run(
        ["node", "scripts/prove-demo-cli-coverage.mjs", str(manifest_path), str(node_tests)],
        capture_output=True, check=False, text=True,
    )
    if decision.returncode:
        raise EvidenceError(decision.stderr.strip() or "Native demo CLI owner proof failed.")
    result = json.loads(decision.stdout)
    if (result["source"] != name or result["owner"] != owner or
            result["manifestSha256"] != digest(manifest_path.read_bytes()) or result["sourceSha256"] != source["sha256"] or
            any(outcome["name"] not in review["checks"] for outcome in result["outcomes"])):
        raise EvidenceError("Native demo CLI owner proof is outside the exact review.")
    print("Verified supplemental TypeScript branch owner " + json.dumps(result, separators=(",", ":")))
    return {name: {owner}}


def measure(args):
    manifest = PACKAGE_CHECK["read_json"](args.manifest)
    verify_source(manifest)
    print(f"Changed coverage base {manifest['base']} candidate {manifest['candidate']} tree {manifest['tree']}.")
    typescript, python = manifest["typescript"], manifest["python"]
    verify_compensating_evidence(manifest)
    if typescript:
        syntax = PACKAGE_CHECK["read_json"](args.typescript_syntax)
        reviewed = reviews_for_sources(
            typescript,
            PACKAGE_CHECK["read_json"](Path("tests/fixtures/changed-coverage-branches.json")),
            PACKAGE_CHECK["read_json"](Path("tests/fixtures/changed-coverage-branch-revisions.json")),
        )
        reports = read_lcov(args.node_lcov)
        new_typescript_diagnostic(typescript, syntax, reports)
        supplemental = demo_cli_supplement(typescript, syntax, reports, reviewed, args.manifest, args.node_tests)
        enforce(typescript_counts(typescript, syntax, reports, reviewed, supplemental), "TypeScript")
    if python:
        enforce(python_counts(python, args.python_json), "Python")
    if not typescript and not python:
        print("Changed coverage has no measurable source files.")


def verify_compensating_evidence(manifest):
    required = manifest["integration_boundaries"] | manifest["removed_sources"]
    if required:
        entries = PACKAGE_CHECK["read_json"](Path("tests/fixtures/changed-coverage-boundaries.json"))
        for name, source_digest in required.items():
            entry = entries.get(name, {})
            tests = entry.get("tests", "")
            test_path = Path(tests)
            if (entry.get("sha256") != source_digest or not tests.startswith("tests/") or
                    ".." in test_path.parts or not test_path.is_file() or
                    not entry.get("acceptance") or not entry.get("fault")):
                raise EvidenceError(f"Missing reviewed integration or removal evidence for {name}.")
            print(f"Changed boundary checks {name}: {tests} {entry['acceptance']} (fault: {entry['fault']}).")



def verify_checkout(checkout, manifest_path, base):
    manifest = PACKAGE_CHECK["read_json"](manifest_path)
    candidate = git("-C", str(checkout), "rev-parse", "HEAD").decode().strip()
    if candidate != manifest["candidate"] or git("-C", str(checkout), "status", "--porcelain"):
        raise EvidenceError("The tested Git candidate must remain clean and at the original commit.")
    if git("-C", str(checkout), "rev-parse", "HEAD^{tree}").decode().strip() != manifest["tree"]:
        raise EvidenceError("The tested Git tree differs from the captured tree.")
    if manifest["base"] != base:
        raise EvidenceError("The captured comparison base differs from the requested commit.")
    if not re.fullmatch(r"[0-9a-f]{40}", base) or subprocess.run(
        ["git", "-C", str(checkout), "merge-base", "--is-ancestor", base, candidate], check=False
    ).returncode:
        raise EvidenceError("The captured comparison must remain an ancestor of the candidate.")
    paths = changed_paths(base, candidate, checkout)
    expected = {name: status == "A" for name, status in paths.items()
                if SOURCE.fullmatch(name) and status != "D"}
    actual = {name: record.get("added") for name, record in manifest["typescript"].items()}
    if any(type(added) is not bool for added in actual.values()) or actual != expected:
        raise EvidenceError("The captured TypeScript additions differ from the verified Git comparison.")
    expected_python = {name for name, status in paths.items() if PYTHON.fullmatch(name) and status != "D"}
    if set(manifest["python"]) != expected_python:
        raise EvidenceError("The captured Python source paths differ from the verified Git comparison.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    snapshot = commands.add_parser("capture")
    snapshot.add_argument("base")
    snapshot.add_argument("manifest", type=Path)
    snapshot.add_argument("archive", type=Path, nargs="?")
    checkout = commands.add_parser("verify-checkout")
    checkout.add_argument("checkout", type=Path)
    checkout.add_argument("manifest", type=Path)
    checkout.add_argument("base")
    verification = commands.add_parser("measure")
    for argument in ("manifest", "typescript_syntax", "node_lcov", "python_json"):
        verification.add_argument(argument, type=Path)
    verification.add_argument("--node-tests", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "capture":
            manifest = capture(args.base)
            args.manifest.write_text(json.dumps(manifest), encoding="utf-8")
            if args.archive:
                subprocess.run(["git", "archive", "--output", str(args.archive), manifest["candidate"]], check=True)
        elif args.command == "verify-checkout":
            verify_checkout(args.checkout, args.manifest, args.base)
        else:
            measure(args)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError, tokenize.TokenError) as error:
        print(f"Changed coverage rejected: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
