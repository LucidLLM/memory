import hashlib
import json
from pathlib import Path
import runpy
import subprocess

import pytest


GATE = runpy.run_path(str(Path(__file__).resolve().parents[3] / "scripts/check-changed-coverage.py"))
EvidenceError = GATE["EvidenceError"]
TYPESCRIPT = "packages/server/src/fixture.ts"
PYTHON = "examples/python/example.py"


def git(*command):
    return subprocess.check_output(["git", *command], text=True).strip()


def write(name, content):
    path = Path(name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)
    return path


def commit(message):
    git("add", "--all")
    git("-c", "user.email=quality@example.invalid", "-c", "user.name=Quality fixture", "commit", "-qm", message)
    return git("rev-parse", "HEAD")


def test_diff_uses_candidate_coordinates_and_marks_removed_continuation(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    git("init", "-q")
    original = "if (value > 0\n    and value < 3\n):\n    keep()\n"
    write(PYTHON, original)
    ts_path = write(TYPESCRIPT, "export const value = 1;\n")
    old = commit("older caller")
    write(PYTHON, original.replace("    and value < 3\n", ""))
    rename = str(ts_path.with_name("replacement.ts"))
    ts_path.rename(rename)
    write("packages/server/migrations/999_fixture.sql", "SELECT 1;\n")
    compose = write("compose.yaml", "services: {}\n")
    candidate = commit("changed source")
    result = GATE["capture"](old)
    assert result["candidate"] == candidate
    assert result["tree"] == git("rev-parse", "HEAD^{tree}")
    assert list(result["removed_sources"]) == [TYPESCRIPT]
    assert list(result["integration_boundaries"]) == ["compose.yaml", "packages/server/migrations/999_fixture.sql"]
    assert result["integration_boundaries"]["compose.yaml"] == hashlib.sha256(compose.read_bytes()).hexdigest()
    assert result["typescript"][rename]["lines"] == [1]
    assert result["typescript"][rename]["added"] is True
    python = result["python"][PYTHON]
    assert python["lines"] == [1, 2]
    assert python["sha256"] == hashlib.sha256(Path(PYTHON).read_bytes()).hexdigest()
    GATE["verify_source"](result)
    manifest = tmp_path / ".git" / "evidence.json"
    manifest.write_text(json.dumps(result))
    GATE["verify_checkout"](tmp_path, manifest, old)
    write(PYTHON, "synthetic dirty checkout\n")
    with pytest.raises(EvidenceError, match="clean checkout"):
        GATE["capture"](old)
    with pytest.raises(EvidenceError, match="no longer matches"):
        GATE["verify_source"](result)
    with pytest.raises(EvidenceError, match="original commit"):
        GATE["verify_checkout"](tmp_path, manifest, old)
    with pytest.raises(EvidenceError, match="full 40-character"):
        GATE["capture"]("HEAD")


def test_sdk_package_relocation_preserves_changed_source_and_unpaired_removals(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    git("init", "-q")
    old_client = write(GATE["DEV13_PYTHON_SDK"] + "client.py", "value = 1\nother = 2\n")
    old_models = write(GATE["DEV13_PYTHON_SDK"] + "models.py", "model = 1\n")
    removed_wire = write(GATE["DEV13_PYTHON_SDK"] + "wire.py", "wire = 1\n")
    baseline = commit("previous package identity")
    relocated = GATE["PYTHON_SDK"]
    write(relocated + "client.py", "value = 1\nother = 3\n")
    write(relocated + "models.py", "model = 1\n")
    for old in (old_client, old_models, removed_wire):
        old.unlink()
    commit("rename package identity")

    manifest = GATE["capture"](baseline)
    assert manifest["python"][relocated + "client.py"]["lines"] == [2]
    assert manifest["python"][relocated + "models.py"]["lines"] == []
    assert list(manifest["removed_sources"]) == [str(removed_wire)]
    evidence = write(".git/rename-evidence.json", json.dumps(manifest))
    GATE["verify_checkout"](tmp_path, evidence, baseline)
    del manifest["python"][relocated + "models.py"]
    evidence.write_text(json.dumps(manifest))
    with pytest.raises(EvidenceError, match="Python source paths differ"):
        GATE["verify_checkout"](tmp_path, evidence, baseline)


def test_multiline_python_condition_and_negative_exit_arc(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    write("packages/python/pyproject.toml", "[tool.coverage.report]\n")
    write(PYTHON, "def score(value):\n    if (value > 0\n        and value < 3\n    ):\n        return 1\n")
    data = {"meta": {"branch_coverage": True}, "files": {PYTHON: {
        "summary": {"covered_lines": 3, "num_statements": 3, "covered_branches": 1, "num_branches": 2},
        "executed_lines": [1, 2, 5], "missing_lines": [], "excluded_lines": [],
        "executed_branches": [[2, 5]], "missing_branches": [[2, -1]],
    }}}
    report = write("coverage.json", json.dumps(data))
    counts = list(GATE["python_counts"]({PYTHON: {"lines": [3]}}, report))
    assert counts[0][1] == [True]
    assert sorted(counts[0][2]) == [False, True]
    assert list(GATE["python_counts"]({PYTHON: {"lines": [5]}}, report)) == [(PYTHON, [True], [])]


def test_python_comment_only_continuation_does_not_count_executable_code():
    source = "item = (\n    # explanation\n    'retained text'\n)\n"
    assert GATE["python_anchors"](source, [2]) == set()
    assert GATE["python_anchors"](source, [3]) == {1, 3, 4}


def test_python_bare_local_annotation_does_not_require_a_counter(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    write("packages/python/pyproject.toml", "[tool.coverage.report]\n")
    write(PYTHON, "async def score():\n    error: RuntimeError\n    return 1\n")
    report = write("coverage.json", json.dumps({"meta": {"branch_coverage": True}, "files": {PYTHON: {
        "summary": {"covered_lines": 1, "num_statements": 2, "covered_branches": 0, "num_branches": 0},
        "executed_lines": [1], "missing_lines": [3], "excluded_lines": [],
        "executed_branches": [], "missing_branches": [],
    }}}))
    assert list(GATE["python_counts"]({PYTHON: {"lines": [2, 3]}}, report)) == [(PYTHON, [False], [])]


def test_python_annotations_only_ignore_isolated_function_local_names():
    source = (
        "top: int\n"
        "def apply(flag):\n"
        "    if flag:\n"
        "        local: list[\n"
        "            str\n"
        "        ]  # no value\n"
        "    initialized: int = 42\n"
        "    target.attr: int\n"
        "    sibling: int; callback()\n"
        "    if flag: inline: int\n"
        "    class Inner:\n"
        "        attribute: int\n"
        "        def apply(self):\n"
        "            local: int\n"
    )
    assert GATE["python_non_executable"](source) == {4, 5, 6, 14}


@pytest.mark.parametrize(
    "lines,branches,passes",
    [(19, 9, True), (18, 9, False), (19, 8, False), (20, 10, True)],
)
def test_exact_changed_thresholds(lines, branches, passes):
    results = [("synthetic", [True] * lines + [False] * (20 - lines),
                [True] * branches + [False] * (10 - branches))]
    if passes:
        GATE["enforce"](results)
    else:
        with pytest.raises(EvidenceError, match="95%.*90%"):
            GATE["enforce"](results)


@pytest.mark.parametrize(
    "defect,diagnostic",
    [
        ("line-absent", "Missing native line"),
        ("report-absent", "Missing native TypeScript"),
        ("owner-absent", "Unresolved TypeScript branch ownership"),
        ("stale-source", "Unresolved TypeScript branch ownership"),
        ("branch-absent", "Missing reviewed branch counters"),
        ("branch-uncovered", "Uncovered reviewed branch"),
        ("unrelated-anchor", "do not cover their TypeScript owners"),
    ],
)
def test_typescript_negative_controls_detect_unchanged_owner(tmp_path, defect, diagnostic):
    source = {TYPESCRIPT: {"sha256": "abc"}}
    syntax = {TYPESCRIPT: {"lines": [4], "owners": [2], "ownerSpans": {"2": 4}}}
    report = tmp_path / "native.lcov"
    outcomes = "BRDA:2,1,0,2\n"
    if defect != "branch-absent":
        outcomes += "BRDA:2,1,1," + ("0" if defect == "branch-uncovered" else "1") + "\n"
    line_count = 1 if defect == "line-absent" else 2
    branch_count = 1 if defect == "branch-absent" else 2
    hit_branches = 1 if defect == "branch-uncovered" else branch_count
    report.write_text(f"TN:\nSF:{TYPESCRIPT}\nDA:3,1\n" +
                      ("" if defect == "line-absent" else "DA:4,1\n") + outcomes +
                      f"LF:{line_count}\nLH:{line_count}\nBRF:{branch_count}\nBRH:{hit_branches}\nend_of_record\n")
    native = GATE["read_lcov"](report)
    descriptor = {TYPESCRIPT: {
        "sha256": "other" if defect == "stale-source" else "abc",
        "owners": [2], "anchors": {"7" if defect == "unrelated-anchor" else "2": 2},
        "checks": ["Both condition outcomes"],
    }}
    with pytest.raises(EvidenceError, match=diagnostic):
        list(GATE["typescript_counts"](
            source, syntax, {} if defect == "report-absent" else native,
            {} if defect == "owner-absent" else descriptor,
        ))


@pytest.fixture
def owner_reviews():
    source = {TYPESCRIPT: {"sha256": "same-source"}}
    narrow = {"lines": [4], "owners": [2], "ownerSpans": {"2": 4}}
    broad = {"lines": [4, 10], "owners": [2, 8], "ownerSpans": {"2": 4, "8": 10}}
    native = {TYPESCRIPT: ({4: 1, 10: 2}, {(2, 0, 0): 1, (8, 1, 0): 2, (8, 1, 1): 1})}
    reviewed = {TYPESCRIPT: {"sha256": "same-source", "reviews": [
        {"owners": [8, 2], "anchors": {"2": 1, "8": 2}, "checks": ["Broad replay and recovery"]},
        {"owners": [2], "anchors": {"2": 1}, "checks": ["Narrow replay"]},
    ]}}
    return source, narrow, broad, native, reviewed


@pytest.mark.parametrize("reverse_reviews", [False, True])
def test_exact_owner_review_selects_only_its_own_anchors_and_checks(owner_reviews, capsys, reverse_reviews):
    source, narrow, broad, native, reviewed = owner_reviews
    if reverse_reviews:
        reviewed[TYPESCRIPT]["reviews"].reverse()
    assert list(GATE["typescript_counts"](source, {TYPESCRIPT: narrow}, native, reviewed)) == [
        (TYPESCRIPT, [True], [True]),
    ]
    assert capsys.readouterr().out == f"Changed critical checks {TYPESCRIPT}: Narrow replay\n"
    assert list(GATE["typescript_counts"](source, {TYPESCRIPT: broad}, native, reviewed)) == [
        (TYPESCRIPT, [True, True], [True, True, True]),
    ]
    assert capsys.readouterr().out == f"Changed critical checks {TYPESCRIPT}: Broad replay and recovery\n"


def test_review_revisions_preserve_historical_anchors_and_select_the_exact_source(owner_reviews):
    _, narrow, _, native, legacy = owner_reviews
    old_sha, new_sha, other_sha = (digit * 64 for digit in "123")
    legacy[TYPESCRIPT]["sha256"] = old_sha
    new_anchors = {"4": 1}
    entry = {"reviews": [{"owners": [2], "anchors": new_anchors, "checks": ["Revised replay"]}]}
    revisions = {TYPESCRIPT: {new_sha: entry}}
    measured = {TYPESCRIPT: (native[TYPESCRIPT][0], {**native[TYPESCRIPT][1], (4, 0, 0): 1})}

    def check(sha):
        scope = {TYPESCRIPT: {"sha256": sha}}
        reviewed = GATE["reviews_for_sources"](scope, legacy, revisions)
        return list(GATE["typescript_counts"](scope, {TYPESCRIPT: narrow}, measured, reviewed))

    assert check(old_sha) == [(TYPESCRIPT, [True], [True, True])]
    assert check(new_sha) == [(TYPESCRIPT, [True], [True])]
    assert legacy[TYPESCRIPT]["sha256"] == old_sha
    with pytest.raises(EvidenceError, match="Unresolved TypeScript branch ownership"):
        check(other_sha)
    revisions[TYPESCRIPT][old_sha] = entry
    with pytest.raises(EvidenceError, match="Duplicate TypeScript branch review revision"):
        check(old_sha)
    revisions[TYPESCRIPT][new_sha] = {**entry, "sha256": old_sha}
    with pytest.raises(EvidenceError, match="Malformed TypeScript branch review revision"):
        check(new_sha)


def test_supplemental_owner_proof_never_replaces_native_branches(owner_reviews):
    source, _, broad, native, reviewed = owner_reviews
    del reviewed[TYPESCRIPT]["reviews"][0]["anchors"]["8"]
    lines, _ = native[TYPESCRIPT]
    branches = {(2, 0, 0): 1, (4, 1, 0): 0, (None, 2, 0): 1}
    syntax = {TYPESCRIPT: broad}
    supplement = {TYPESCRIPT: {8}}
    with pytest.raises(EvidenceError, match="do not cover their TypeScript owners"):
        list(GATE["typescript_counts"](source, syntax, {TYPESCRIPT: (lines, branches)}, reviewed))
    assert list(GATE["typescript_counts"](source, syntax, {TYPESCRIPT: (lines, branches)}, reviewed, supplement)) == [
        (TYPESCRIPT, [True, True], [True, False, False]),
    ]
    for count in (0, 1):
        measured = {TYPESCRIPT: (lines, {**branches, (9, 3, 0): count})}
        with pytest.raises(EvidenceError, match="do not cover their TypeScript owners"):
            list(GATE["typescript_counts"](source, syntax, measured, reviewed, supplement))


@pytest.mark.parametrize(("defect", "diagnostic"), [
    ("no-exact-review", "No exact TypeScript branch review"),
    ("duplicate-review", "Ambiguous TypeScript branch reviews"),
    ("stale-source", "Unresolved TypeScript branch ownership"),
    ("mixed-form", "Malformed TypeScript branch reviews"),
    ("duplicate-owner", "Malformed TypeScript branch review"),
    ("bool-owner", "Malformed TypeScript branch review"),
    ("blank-check", "Malformed TypeScript branch review"),
    ("noncanonical-anchor", "Malformed TypeScript branch review"),
    ("unrelated-anchor", "do not cover their TypeScript owners"),
    ("incorrect-count", "Missing reviewed branch counters"),
    ("zero-hit", "Uncovered reviewed branch"),
])
def test_exact_owner_review_rejects_invalid_or_unproven_evidence(owner_reviews, defect, diagnostic):
    source, narrow, _, native, reviewed = owner_reviews
    file_review = reviewed[TYPESCRIPT]
    broad_review, narrow_review = file_review["reviews"]
    if defect == "no-exact-review":
        file_review["reviews"].remove(narrow_review)
    elif defect == "duplicate-review":
        file_review["reviews"].append({**broad_review, "owners": [2, 8]})
    elif defect == "stale-source":
        file_review["sha256"] = "old-source"
    elif defect == "mixed-form":
        file_review.update(narrow_review)
    elif defect == "duplicate-owner":
        narrow_review["owners"] = [2, 2]
    elif defect == "bool-owner":
        narrow_review["owners"] = [True]
    elif defect == "blank-check":
        narrow_review["checks"] = ["  "]
    elif defect == "noncanonical-anchor":
        narrow_review["anchors"] = {"02": 1}
    elif defect == "unrelated-anchor":
        narrow_review["anchors"]["8"] = 2
    elif defect == "incorrect-count":
        narrow_review["anchors"]["2"] = 2
    elif defect == "zero-hit":
        native[TYPESCRIPT][1][(2, 0, 0)] = 0
    with pytest.raises(EvidenceError, match=diagnostic):
        list(GATE["typescript_counts"](source, {TYPESCRIPT: narrow}, native, reviewed))


def test_delete_operand_between_comments_still_measures_the_surviving_condition():
    earlier = (
        "if (value > 0\n"
        "    # old upper bound\n"
        "    and value < 3\n"
        "    # end upper bound\n"
        "):\n"
        "    keep()\n"
    )
    candidate = earlier.replace("    and value < 3\n", "")
    assert 1 in GATE["deletion_anchors"](earlier, candidate, 3, 1, 2, True)


def test_git_rejects_index_masked_source_different_from_candidate(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    git("init", "-q")
    write(TYPESCRIPT, "export const value = 1;\n")
    base = commit("older source")
    write(TYPESCRIPT, "export const value = 2;\n")
    commit("tested source")
    git("update-index", "--assume-unchanged", TYPESCRIPT)
    write(TYPESCRIPT, "export const value = 3;\n")
    assert git("status", "--porcelain") == ""
    with pytest.raises(EvidenceError, match="differs from the candidate Git blob"):
        GATE["capture"](base)


@pytest.mark.parametrize("path", ["packages/server/migrations/999_example.sql", "compose.yaml"])
def test_boundary_requires_exact_content_evidence(tmp_path, monkeypatch, path):
    monkeypatch.chdir(tmp_path)
    fixture = "tests/fixtures/changed-coverage-boundaries.json"
    manifest = {"integration_boundaries": {path: "tracked"}, "removed_sources": {}}
    write(fixture, "{}")
    with pytest.raises(EvidenceError, match="Missing reviewed integration"):
        GATE["verify_compensating_evidence"](manifest)
    tests = "tests/integration/service.test.mjs"
    write(tests, "")
    entry = {"sha256": "stale", "tests": tests, "acceptance": "Scoped persistence", "fault": "Missing restriction"}
    write(fixture, json.dumps({path: entry}))
    with pytest.raises(EvidenceError, match="Missing reviewed integration"):
        GATE["verify_compensating_evidence"](manifest)
    write(fixture, json.dumps({path: {**entry, "sha256": "tracked"}}))
    GATE["verify_compensating_evidence"](manifest)


@pytest.mark.parametrize("mode", ["missing-file", "missing-line"])
def test_python_missing_evidence_cannot_count_as_zero(tmp_path, monkeypatch, mode):
    monkeypatch.chdir(tmp_path)
    write("packages/python/pyproject.toml", "[tool.coverage.report]\n")
    write(PYTHON, "def score():\n    return 1\n")
    data = {"meta": {"branch_coverage": True}, "files": {}}
    if mode == "missing-line":
        data["files"][PYTHON] = {
            "summary": {"covered_lines": 1, "num_statements": 1, "covered_branches": 0, "num_branches": 0},
            "executed_lines": [1], "missing_lines": [], "excluded_lines": [],
            "executed_branches": [], "missing_branches": [],
        }
    report = write("coverage.json", json.dumps(data))
    with pytest.raises(ValueError, match="Python coverage inventory|Missing native Python line counters"):
        list(GATE["python_counts"]({PYTHON: {"lines": [2]}}, report))


def test_source_mapped_native_report_rejects_reduced_branch_detail(tmp_path):
    record = (
        f"SF:{TYPESCRIPT}\nDA:4,1\nBRDA:2,1,0,1\n"
        "LF:2\nLH:2\nBRF:2\nBRH:1\nend_of_record\n"
    )
    report = tmp_path / "source.lcov"
    report.write_text(record)
    with pytest.raises(ValueError, match="summary and detail"):
        GATE["read_lcov"](report)
    report.write_text(record.replace("BRF:2", "BRF:1"))
    assert GATE["read_lcov"](report)[TYPESCRIPT] == ({4: 1}, {(2, 1, 0): 1})


def test_source_mapped_unpositioned_branch_retains_totals_without_source_credit(tmp_path):
    report = tmp_path / "source.lcov"
    record = (
        f"SF:{TYPESCRIPT}\nFN:undefined,<instance_members_initializer>\n"
        "DA:4,1\nBRDA:4,0,0,1\nBRDA:undefined,1,0,172\n"
        "LF:1\nLH:1\nBRF:2\nBRH:2\nend_of_record\n"
    )
    report.write_text(record)
    native = GATE["read_lcov"](report)
    assert native[TYPESCRIPT] == ({4: 1}, {(4, 0, 0): 1, (None, 1, 0): 172})
    source = {TYPESCRIPT: {"sha256": "source"}}
    syntax = {TYPESCRIPT: {"lines": [4], "owners": [4], "ownerSpans": {"4": 4}}}
    review = {TYPESCRIPT: {"sha256": "source", "owners": [4], "anchors": {"4": 1}, "checks": ["Validated branch"]}}
    counts = list(GATE["typescript_counts"](source, syntax, native, review))
    assert counts == [(TYPESCRIPT, [True], [True, False])]
    with pytest.raises(EvidenceError, match="95%.*90%"):
        GATE["enforce"](counts)

    with pytest.raises(ValueError):
        GATE["PACKAGE_CHECK"]["read_node_lcov"](report)
    for malformed in (
        record.replace("BRH:2", "BRH:1"),
        record.replace("BRDA:undefined,1,0,172\n", "BRDA:undefined,1,0,172\n" * 2),
        record.replace("BRDA:undefined,", "BRDA:unknown,"),
        record.replace("undefined,1,0,172", "undefined,-1,0,172"),
        record.replace("undefined,1,0,172", "undefined,1,0,-2"),
        record.replace("DA:4,1", "DA:undefined,1"),
    ):
        report.write_text(malformed)
        with pytest.raises(ValueError):
            GATE["read_lcov"](report)


def test_cli_captures_and_checks_exact_committed_archive(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    git("init", "-q")
    write("README.md", "Older fixture\n")
    base = commit("first fixture")
    write("README.md", "Later fixture\n")
    head = commit("later fixture")
    manifest = tmp_path / ".git" / "manifest.json"
    archive = tmp_path / ".git" / "candidate.tar"
    monkeypatch.setattr("sys.argv", ["coverage", "capture", base, str(manifest), str(archive)])
    assert GATE["main"]() == 0
    assert json.loads(manifest.read_text())["candidate"] == head
    assert archive.stat().st_size > 0
    monkeypatch.setattr("sys.argv", ["coverage", "verify-checkout", str(tmp_path), str(manifest), base])
    assert GATE["main"]() == 0
    monkeypatch.setattr("sys.argv", ["coverage", "measure", str(manifest), "unused", "unused", "unused"])
    assert GATE["main"]() == 0
    assert "no measurable source files" in capsys.readouterr().out
    manifest.write_text("malformed JSON")
    assert GATE["main"]() == 1
    assert "Changed coverage rejected" in capsys.readouterr().err


def test_measure_command_combines_exact_file_binding_with_native_counters(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    ts = write(TYPESCRIPT, "if (enabled) {\n  run();\n}\n")
    py = write(PYTHON, '"""Example documentation."""\n\ndef use():\n    return 1\n')
    write("packages/python/pyproject.toml", "[tool.coverage.report]\n")
    digest = hashlib.sha256(ts.read_bytes()).hexdigest()
    manifest = {
        "typescript": {TYPESCRIPT: {"sha256": digest, "lines": [2]}},
        "python": {PYTHON: {"sha256": hashlib.sha256(py.read_bytes()).hexdigest(), "lines": [1, 4]}},
        "integration_boundaries": {}, "removed_sources": {},
        "base": "older", "candidate": "current", "tree": "tree",
    }
    write("manifest.json", json.dumps(manifest))
    write("syntax.json", json.dumps({TYPESCRIPT: {"lines": [2], "owners": [1], "ownerSpans": {"1": 3}}}))
    write("tests/fixtures/changed-coverage-branches.json", json.dumps({TYPESCRIPT: {
        "sha256": digest, "owners": [1], "anchors": {"1": 2}, "checks": ["Applicable branch outcomes"],
    }}))
    write("tests/fixtures/changed-coverage-branch-revisions.json", "{}\n")
    write("node.lcov", (
        f"SF:{TYPESCRIPT}\nDA:2,3\nBRDA:1,0,0,3\nBRDA:1,0,1,2\n"
        "LF:1\nLH:1\nBRF:2\nBRH:2\nend_of_record\n"
    ))
    write("python.json", json.dumps({"meta": {"branch_coverage": True}, "files": {PYTHON: {
        "summary": {"covered_lines": 2, "num_statements": 2, "covered_branches": 0, "num_branches": 0},
        "executed_lines": [3, 4], "missing_lines": [], "excluded_lines": [],
        "executed_branches": [], "missing_branches": [],
    }}}))
    monkeypatch.setattr("sys.argv", ["coverage", "measure", "manifest.json", "syntax.json", "node.lcov", "python.json"])
    assert GATE["main"]() == 0
    output = capsys.readouterr().out
    assert f"Changed critical checks {TYPESCRIPT}: Applicable branch outcomes" in output
    assert "Changed coverage TypeScript: lines 1/1, branches 2/2." in output
    assert "Changed coverage Python: lines 1/1, branches 0/0." in output


def test_addition_diagnostic_counts_every_native_branch_without_accepting_unreviewed_owners(
    tmp_path, monkeypatch, capsys,
):
    monkeypatch.chdir(tmp_path)
    git("init", "-q")
    added = "packages/server/src/added.ts"
    erased = "packages/server/src/erased.ts"
    fixture = "tests/fixtures/changed-coverage-branches.json"
    source = "if (enabled) {\n  run();\n}\n"
    write(TYPESCRIPT, "export const previous = 1;\n")
    base = commit("older source")
    write("README.md", "Unchanged TypeScript comparison for another valid ancestor.\n")
    same_scope_base = commit("documentation only")
    write(TYPESCRIPT, source)
    write(added, source)
    write(erased, "export interface Option {}\n")
    write(fixture, "{}\n")
    write("tests/fixtures/changed-coverage-branch-revisions.json", "{}\n")
    commit("complete rewrite and equivalent addition")
    captured = GATE["capture"](base)
    assert captured["typescript"][added]["added"] is True
    assert captured["typescript"][TYPESCRIPT]["added"] is False
    assert captured["typescript"][added]["sha256"] == captured["typescript"][TYPESCRIPT]["sha256"]
    assert captured["typescript"][added]["lines"] == captured["typescript"][TYPESCRIPT]["lines"]
    manifest = write(".git/manifest.json", json.dumps(captured))
    GATE["verify_checkout"](tmp_path, manifest, base)

    decision = {"lines": [1, 2], "owners": [1], "ownerSpans": {"1": 3}}
    types_only = {"lines": [], "owners": [], "ownerSpans": {}}
    syntax = write(".git/syntax.json", json.dumps({added: decision, TYPESCRIPT: decision, erased: types_only}))
    lines = "DA:1,1\nDA:2,1\nLF:2\nLH:2\n"
    # Line 3 has native entries outside the executable AST selection. Block and
    # branch indices distinguish different outcomes even at a single coordinate.
    positives = "".join(f"BRDA:3,{index},0,1\n" for index in range(20))
    misses = "BRDA:3,0,1,0\nBRDA:undefined,20,0,1\n"
    added_record = f"SF:{added}\n{lines}{positives}{misses}BRF:22\nBRH:21\nend_of_record\n"
    modified_record = f"SF:{TYPESCRIPT}\n{lines}BRDA:1,0,0,1\nBRF:1\nBRH:1\nend_of_record\n"
    report = write(".git/report.lcov", added_record + modified_record)
    monkeypatch.setattr("sys.argv", ["coverage", "measure", str(manifest), str(syntax), str(report), "unused"])
    assert GATE["main"]() == 1
    observed = capsys.readouterr()
    assert "(diagnostic only): files 2, lines 2/2, branches 20/22." in observed.out
    assert "Changed coverage TypeScript:" not in observed.out
    assert f"Unresolved TypeScript branch ownership for {added}" in observed.err
    report.write_text(modified_record)
    assert GATE["main"]() == 1
    assert f"Missing native TypeScript source coverage for {added}" in capsys.readouterr().err
    report.write_text(added_record.replace("BRDA:3,0,1,0", "BRDA:3,0,0,0") + modified_record)
    assert GATE["main"]() == 1
    assert "repeats or misplaces coverage detail" in capsys.readouterr().err

    assert GATE["capture"](same_scope_base)["typescript"] == captured["typescript"]
    for change, reason in (
        ({"tree": captured["candidate"]}, "tested Git tree differs"),
        ({"base": same_scope_base}, "comparison base differs from the requested commit"),
        ({"typescript": {
            **captured["typescript"], TYPESCRIPT: {**captured["typescript"][TYPESCRIPT], "added": True},
        }}, "additions differ from the verified Git comparison"),
    ):
        manifest.write_text(json.dumps({**captured, **change}))
        with pytest.raises(EvidenceError, match=reason):
            GATE["verify_checkout"](tmp_path, manifest, base)


def test_addition_without_syntax_owners_counts_available_native_branches(capsys):
    file = {TYPESCRIPT: {"added": True}}
    syntax = {TYPESCRIPT: {"lines": [1], "owners": [], "ownerSpans": {}}}
    GATE["new_typescript_diagnostic"](file, syntax, {TYPESCRIPT: ({1: 2}, {(1, 0, 0): 2})})
    assert "(diagnostic only): files 1, lines 1/1, branches 1/1." in capsys.readouterr().out


def test_compilation_only_types_do_not_require_a_native_report():
    source = {TYPESCRIPT: {"sha256": "source"}}
    syntax = {TYPESCRIPT: {"lines": [], "owners": [], "ownerSpans": {}}}
    assert list(GATE["typescript_counts"](source, syntax, {}, {})) == [(TYPESCRIPT, [], [])]


def test_deleted_typescript_operand_crosses_retained_line_comments():
    older = "if (active\n  // note\n  && supported\n  // comment\n) act();\n"
    newer = older.replace("  && supported\n", "")
    assert GATE["deletion_anchors"](older, newer, 3, 1, 2, False) == {1, 2, 3, 4}
