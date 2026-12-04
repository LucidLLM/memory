import hashlib
import json
from pathlib import Path
import runpy

import pytest


check_changed_node = runpy.run_path(str(
    Path(__file__).resolve().parents[3] / "scripts/check-test-report.py"
))["check_changed_node"]
APP = Path("demo/frontend/src/app.tsx")
REQUIREMENT = Path("tests/fixtures/changed-dashboard-context.json")
TEST_FILE = "tests/integration/dashboard-save.test.mjs"
TEST_NAME = "dashboard aborts both held context reads before switching scope"


def write_json(path, data):
    path.write_text(json.dumps(data), encoding="utf-8")


@pytest.fixture
def evidence(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    APP.parent.mkdir(parents=True)
    REQUIREMENT.parent.mkdir(parents=True)
    APP.write_text("export const example = true;\n", encoding="utf-8")
    source_digest = hashlib.sha256(APP.read_bytes()).hexdigest()
    manifest = Path("manifest.json")
    write_json(manifest, {"typescript": {APP.as_posix(): {"added": True, "sha256": source_digest}}})
    syntax = Path("syntax.json")
    write_json(syntax, {APP.as_posix(): {"owners": [214]}})
    write_json(REQUIREMENT, {"owner": 214, "sha256": source_digest, "test_file": TEST_FILE, "test_name": TEST_NAME})
    report = {
        "version": 1,
        "manifest_sha256": hashlib.sha256(manifest.read_bytes()).hexdigest(),
        "summary": {"success": True, "tests": 2, "pass": 2, "fail": 0, "cancelled": 0, "skipped": 0, "todo": 0},
        "results": [
            {"file": TEST_FILE, "name": TEST_NAME, "nesting": 0, "passed": True, "directed": False},
            {"file": TEST_FILE, "name": "dashboard retains another draft", "nesting": 0, "passed": True, "directed": False},
        ],
    }
    tap = Path("results.tap")
    tap.write_text("TAP version 13\n# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n", encoding="utf-8")
    return (tap, Path("results.json"), manifest, syntax), report


def test_changed_node_requires_the_named_test_for_a_git_addition(evidence, capsys):
    paths, report = evidence
    write_json(paths[1], report)
    check_changed_node(*paths)
    observed = capsys.readouterr().out
    assert f"Verified dashboard context cancellation {TEST_FILE} — {TEST_NAME}." in observed
    assert "Verified 2 changed-source Node test results against TAP." in observed


def test_partial_dashboard_has_no_addition_specific_requirement(evidence, capsys):
    paths, report = evidence
    manifest = json.loads(paths[2].read_text())
    manifest["typescript"][APP.as_posix()]["added"] = False
    write_json(paths[2], manifest)
    report["manifest_sha256"] = hashlib.sha256(paths[2].read_bytes()).hexdigest()
    report["results"][0]["name"] = "another ordinary dashboard test"
    write_json(paths[1], report)
    check_changed_node(*paths)
    assert capsys.readouterr().out == "Verified 2 changed-source Node test results against TAP.\n"


@pytest.mark.parametrize("defect", [
    {"file": "tests/integration/dashboard-focus.test.mjs"},
    {"name": "dashboard aborts one held context read"},
    {"name": None},
    {"nesting": 1},
    {"directed": True},
])
def test_changed_node_refuses_nonmatching_or_directed_critical_results(evidence, defect):
    paths, report = evidence
    report["results"][0].update(defect)
    write_json(paths[1], report)
    with pytest.raises(SystemExit, match="exactly one ordinary passing context cancellation test"):
        check_changed_node(*paths)


def test_changed_node_refuses_duplicate_critical_result(evidence):
    paths, report = evidence
    report["results"][1] = report["results"][0].copy()
    write_json(paths[1], report)
    with pytest.raises(SystemExit, match="exactly one ordinary passing context cancellation test"):
        check_changed_node(*paths)


@pytest.mark.parametrize(("defect", "message"), [
    ("short-report", "identity report is incomplete"),
    ("contradictory-totals", "totals must match exactly one native TAP summary"),
    ("duplicate-totals", "totals must match exactly one native TAP summary"),
    ("wrong-manifest", "identities must match the changed-source manifest"),
    ("failed-test", "Malformed or unsuccessful result"),
    ("escaping-path", "Malformed or unsuccessful result"),
    ("invalid-addition-flag", "requires its exact Git addition flag"),
    ("unexpected-report-field", "Malformed changed-source Node identity report"),
    ("source-drift", "selected owner in the measured source"),
    ("different-owner", "selected owner in the measured source"),
])
def test_changed_node_refuses_inconsistent_or_stale_evidence(evidence, defect, message):
    paths, report = evidence
    if defect == "short-report":
        report["results"].pop()
    elif defect == "contradictory-totals":
        report["summary"]["tests"] = 1
    elif defect == "duplicate-totals":
        paths[0].write_text(paths[0].read_text() + "# tests 2\n", encoding="utf-8")
    elif defect == "wrong-manifest":
        paths[2].write_text(paths[2].read_text() + "\n", encoding="utf-8")
    elif defect == "failed-test":
        report["results"][0]["passed"] = False
    elif defect == "escaping-path":
        report["results"][0]["file"] = "tests/../outside.test.mjs"
    elif defect == "invalid-addition-flag":
        manifest = json.loads(paths[2].read_text())
        manifest["typescript"][APP.as_posix()]["added"] = 1
        write_json(paths[2], manifest)
        report["manifest_sha256"] = hashlib.sha256(paths[2].read_bytes()).hexdigest()
    elif defect == "unexpected-report-field":
        report["unexpected"] = "unreviewed evidence"
    elif defect == "source-drift":
        APP.write_text("export const replacement = false;\n", encoding="utf-8")
    elif defect == "different-owner":
        write_json(paths[3], {APP.as_posix(): {"owners": [215]}})
    write_json(paths[1], report)
    with pytest.raises(SystemExit, match=message):
        check_changed_node(*paths)
