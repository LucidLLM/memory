import json
from pathlib import Path
import runpy

import pytest


ROOT = Path(__file__).resolve().parents[3]
GATE = runpy.run_path(str(ROOT / "scripts/check-package-coverage.py"))
CoverageError = GATE["CoverageError"]
NODE_FILE = "packages/demo/dist/index.js"
PYTHON_FILE = "packages/python/src/lucidnodes_memory/client.py"
NODE_RECORD = (
    f"TN:\nSF:{NODE_FILE}\nDA:1,1\nDA:2,0\nBRDA:1,0,0,1\n"
    "BRF:1\nBRH:1\nLF:2\nLH:1\nend_of_record\n"
)


def source_file(root, name):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.touch()


def python_report(branch_coverage=True):
    return {
        "meta": {"branch_coverage": branch_coverage},
        "files": {
            PYTHON_FILE: {
                "summary": {"covered_lines": 1, "num_statements": 2, "covered_branches": 1, "num_branches": 1},
                "executed_lines": [1],
                "missing_lines": [2],
                "excluded_lines": [],
                "executed_branches": [[1, 2]],
                "missing_branches": [],
            }
        },
    }


def test_native_node_inventory_includes_new_modules(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    source_file(tmp_path, NODE_FILE)
    extra = "packages/demo/dist/additional.js"
    source_file(tmp_path, extra)
    report = tmp_path / "node.lcov"
    report.write_text(NODE_RECORD + NODE_RECORD.replace(NODE_FILE, extra))
    reports = GATE["node_reports"](report)
    assert GATE["workspaces"](reports) == {"packages/demo": {"lines": [2, 4], "branches": [2, 2]}}


@pytest.mark.parametrize(
    ("replacement", "reason"),
    [
        (lambda value: value.replace(NODE_FILE, "packages/demo/dist/substitute.js"), "missing and 1 unexpected"),
        (lambda value: value + value, "repeats or does not close"),
        (lambda value: value.replace("LF:2", "LF:3"), "summary and detail"),
        (lambda value: value.replace("LH:1", "LH:1\nLH:1"), "repeats or misplaces"),
        (lambda value: value.replace("end_of_record\n", ""), "unterminated"),
        (lambda value: value.replace("BRDA:1,0,0,1", "BRDA:0,0,0,1"), "invalid branch position"),
        (lambda value: value.replace("DA:1,1", "DA:1", 1), "malformed line detail"),
        (lambda value: value.replace("DA:1,1", "DA:0,1", 1), "invalid executable line"),
        (lambda value: value.replace("BRDA:1,0,0,1", "BRDA:1,0,0"), "malformed branch detail"),
        (lambda value: value.replace("DA:1,1", "DA:1,1\nDA:1,1", 1), "misplaces coverage detail"),
        (lambda value: value.replace("LF:2\n", ""), "incomplete source record"),
    ],
    ids=("incorrect-inventory", "duplicate-file", "denominator-mismatch", "duplicate-metric",
         "truncated-record", "invalid-branch-position", "malformed-line", "invalid-executable-line",
         "malformed-branch", "duplicate-line", "incomplete-summary"),
)
def test_node_coverage_rejects_incomplete_or_invalid_report(tmp_path, monkeypatch, replacement, reason):
    monkeypatch.chdir(tmp_path)
    source_file(tmp_path, NODE_FILE)
    report = tmp_path / "node.lcov"
    report.write_text(replacement(NODE_RECORD))
    with pytest.raises(CoverageError, match=reason):
        GATE["node_reports"](report)


def test_python_coverage_checks_source_lines_and_arcs(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    source_file(tmp_path, PYTHON_FILE)
    report = tmp_path / "python.json"
    report.write_text(json.dumps(python_report()))
    assert GATE["python_reports"](report) == {PYTHON_FILE: {"lines": [1, 2], "branches": [1, 1]}}


@pytest.mark.parametrize("defect", ["branch-mode", "inventory", "duplicate-arcs", "excluded-line", "branch-pragma", "bad-arc", "bad-line"])
def test_python_coverage_rejects_incomplete_data(tmp_path, monkeypatch, defect):
    monkeypatch.chdir(tmp_path)
    source_file(tmp_path, PYTHON_FILE)
    raw = python_report(branch_coverage=defect != "branch-mode")
    record = raw["files"][PYTHON_FILE]
    if defect == "inventory":
        raw["files"] = {PYTHON_FILE.replace("client.py", "other.py"): record}
    elif defect == "duplicate-arcs":
        record["missing_branches"] = [[1, 2]]
        record["summary"]["num_branches"] = 2
    elif defect == "excluded-line":
        record["excluded_lines"] = [2]
        record["missing_lines"] = []
        record["summary"]["num_statements"] = 1
    elif defect == "branch-pragma":
        (tmp_path / PYTHON_FILE).write_text("if True:  # pragma: no branch\n    pass\n")
    elif defect == "bad-arc":
        record["executed_branches"] = [[1, 2, 3]]
    elif defect == "bad-line":
        record["executed_lines"] = [0]
    report = tmp_path / "python.json"
    report.write_text(json.dumps(raw))
    with pytest.raises(CoverageError):
        GATE["python_reports"](report)


def test_python_example_allows_only_type_checking_imports(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    name = "examples/python/memory_example.py"
    source_file(tmp_path, name)
    (tmp_path / name).write_text(
        "from typing import TYPE_CHECKING\n\nif TYPE_CHECKING:\n    from lucidnodes_memory import Memory, MemoryClient\n"
    )
    GATE["check_python_exclusions"](name, [2, 3, 4])
    with pytest.raises(CoverageError, match="outside the approved"):
        GATE["check_python_exclusions"](name, [1])
    (tmp_path / name).write_text("if TYPE_CHECKING:\n    from lucidnodes_memory import Memory\n")
    with pytest.raises(CoverageError, match="outside the approved"):
        GATE["check_python_exclusions"](name, [1, 2])


def test_clearing_a_baseline_workspace_cannot_disable_its_floor(tmp_path):
    verified = GATE["read_baseline"](ROOT / GATE["BASELINE"])
    del verified["node"]["packages/client"]
    modified = tmp_path / "baseline.json"
    modified.write_text(json.dumps(verified))
    with pytest.raises(CoverageError, match="verified dev13 package baseline was changed"):
        GATE["read_baseline"](modified)


def test_package_coverage_uses_unrounded_ratios_and_rejects_a_lost_denominator():
    baseline = {"packages/demo": {"lines": [4, 5], "branches": [2, 3]}}
    equal = {"packages/demo": {"lines": [8000, 10000], "branches": [4, 6]}}
    lower = {"packages/demo": {"lines": [7999, 10000], "branches": [0, 0]}}
    assert GATE["compare"]("Node", equal, baseline) == []
    assert GATE["compare"]("Node", lower, baseline) == ["Node packages/demo lines", "Node packages/demo branches"]
    with pytest.raises(CoverageError, match="hit count or denominator is invalid"):
        GATE["compare"]("Node", equal, {"packages/demo": {"lines": [6, 5]}})
    with pytest.raises(CoverageError, match="omits baseline workspaces"):
        GATE["compare"]("Node", {}, baseline)


@pytest.mark.parametrize(
    ("invalid_report", "expected_error"),
    [
        ('{"example": 1, "example": 2}', "repeats an object field"),
        ('{"example": ', "Expecting value"),
    ],
)
def test_json_rejects_ambiguous_or_truncated_input(tmp_path, invalid_report, expected_error):
    report = tmp_path / "python.json"
    report.write_text(invalid_report)
    with pytest.raises(ValueError, match=expected_error):
        GATE["read_json"](report)


@pytest.mark.parametrize("directive", ["/* node:coverage ignore next 2 */", "/* node:coverage disable */"])
def test_emitted_node_coverage_exclusions_require_review(tmp_path, monkeypatch, directive):
    monkeypatch.chdir(tmp_path)
    source_file(tmp_path, NODE_FILE)
    (tmp_path / NODE_FILE).write_text(directive + "\nexport const example = true;\n")
    report = tmp_path / "node.lcov"
    report.write_text(NODE_RECORD)
    with pytest.raises(CoverageError, match="coverage exclusion directive"):
        GATE["node_reports"](report)


@pytest.mark.parametrize(
    ("defect", "expected"),
    [
        ("wrong-source", "baseline does not identify the verified dev13 source"),
        ("partial-branches", "configuration adds branch exceptions"),
        ("low-coverage", "Coverage below dev13: Node packages/demo lines."),
        ("missing-report", "missing or malformed coverage data"),
    ],
)
def test_quality_coverage_cli_rejects_invalid_evidence(tmp_path, monkeypatch, capsys, defect, expected):
    monkeypatch.chdir(tmp_path)
    config = Path("packages/python/pyproject.toml")
    config.parent.mkdir(parents=True)
    config.write_text("[tool.coverage.report]\n" + ('partial_branches = ["skip"]\n' if defect == "partial-branches" else ""))
    baseline = {
        "format": 1,
        "source": "invalid" if defect == "wrong-source" else "ce97f8dc0ef87daec0ddc3955109a14ef6a08190",
        "node": {"packages/demo": {"lines": [2, 2], "branches": [1, 1]}},
        "python": {},
    }
    monkeypatch.setitem(GATE["main"].__globals__, "read_baseline", lambda _: baseline)
    node_report = Path("node.lcov")
    python_path = Path("python.json")
    source_file(tmp_path, NODE_FILE)
    source_file(tmp_path, PYTHON_FILE)
    if defect != "missing-report":
        node_report.write_text(NODE_RECORD)
        python_path.write_text(json.dumps(python_report()))
    monkeypatch.setattr("sys.argv", ["check-package-coverage.py", str(node_report), str(python_path)])
    assert GATE["main"]() == 1
    assert expected in capsys.readouterr().err
