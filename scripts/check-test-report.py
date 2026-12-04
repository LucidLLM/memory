"""Reject successful runner exits that omit required test or coverage evidence."""

import json
from pathlib import Path
import re
import sys
from xml.etree import ElementTree


def check_node(tap_path):
    report = tap_path.read_text(encoding="utf-8")

    def count(label):
        match = re.search(rf"^# {label} ([0-9]+)$", report, re.MULTILINE)
        return int(match[1]) if match else -1

    if count("tests") < 27 or count("pass") != count("tests"):
        raise SystemExit("The Node runner must pass all tests and execute the 27 workspace, SDK and BFF cases.")
    if any(count(label) != 0 for label in ("fail", "cancelled", "skipped", "todo")):
        raise SystemExit("The Node report must record zero failures, cancellations, skips and todos.")
    workspace_groups = ("packages", "services", "demo", "examples")
    emitted = [
        path
        for group in workspace_groups
        for directory in Path(group).glob("*/dist")
        for path in directory.rglob("*.js")
    ]
    covered = re.findall(r"^#\s+[^\s|]+\.js\s+\|\s+[\d.]+\s+\|\s+[\d.]+\s+\|", report, re.MULTILINE)
    if not emitted or len(covered) != len(emitted):
        raise SystemExit("The Node coverage inventory must include every emitted workspace JavaScript module.")
    print(f"Verified {count('pass')} executed Node tests and {len(covered)} coverage entries.")


def check_python(junit_path, coverage_path):
    report = ElementTree.parse(junit_path)
    suites = list(report.iter("testsuite"))
    count = sum(int(suite.get("tests", 0)) for suite in suites)
    withheld = sum(int(suite.get(label, 0)) for suite in suites for label in ("skipped", "failures", "errors"))
    if count < 40 or withheld:
        raise SystemExit("The Python runner must pass all tests and execute at least the 40 workspace and SDK cases.")
    totals = json.loads(coverage_path.read_text(encoding="utf-8"))["totals"]
    if totals["num_statements"] == 0:
        raise SystemExit("The Python coverage inventory must include executable package statements.")
    print(f"Verified {count} executed Python tests.")
    print("Python line coverage: {covered_lines}/{num_statements}. "
          "Branch coverage: {covered_branches}/{num_branches}.".format(**totals))


def check_live(tap_path, phase):
    report = tap_path.read_text(encoding="utf-8")
    fields = dict(re.findall(r"^# (tests|pass|fail|cancelled|skipped|todo) ([0-9]+)$", report, re.MULTILINE))
    expected = {"tests": "1", "pass": "1", "fail": "0", "cancelled": "0", "skipped": "0", "todo": "0"}
    if fields != expected or len(re.findall(r"^# Phase 1A verified:", report, re.MULTILINE)) != 10:
        raise SystemExit("The live PostgreSQL suite must execute every Phase 1A acceptance group.")
    print("Verified all 10 live PostgreSQL and HTTP acceptance groups.")
    if phase in ("1B", "1C", "1D"):
        if len(re.findall(r"^# Phase 1B verified:", report, re.MULTILINE)) != 2:
            raise SystemExit("The live SDK suite must prove both installed-consumer acceptance groups.")
        print("Verified both live installed SDK acceptance groups.")
    if phase in ("1C", "1D"):
        if len(re.findall(r"^# Phase 1C verified:", report, re.MULTILINE)) != 6:
            raise SystemExit("The browser and standalone examples must execute all six Phase 1C acceptance groups.")
        print("Verified all six browser and standalone example acceptance groups.")


if __name__ == "__main__":
    language, *reports = sys.argv[1:]
    if language == "node":
        check_node(*map(Path, reports))
    elif language == "live":
        check_live(Path(reports[0]), reports[1])
    elif language == "python":
        check_python(*map(Path, reports))
    else:
        raise SystemExit("Supply a Node, Python or live PostgreSQL test report.")
