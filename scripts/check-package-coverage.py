"""Compare exact unit coverage per workspace against the verified dev13 baseline."""

import argparse
import ast
from collections import defaultdict
import hashlib
from io import StringIO
import json
from pathlib import Path
import re
import sys
import tokenize
import tomllib


BASELINE = Path("tests/fixtures/dev13-package-coverage.json")
BASELINE_DIGEST = "f457f4183720df772c181626cd03ab86098e09cc50799789cb9e01b367246491"
METRICS = ("lines", "branches")
SUMMARY_FIELDS = {"LH", "LF", "BRH", "BRF"}
NODE_EXCLUSION = re.compile(r"/\* node:coverage (?:disable |ignore next (?:\d+ )?)\*/")
PYTHON_TYPE_IMPORTS = "if TYPE_CHECKING:\n    from lucidnodes_memory import Memory, MemoryClient"


class CoverageError(ValueError):
    pass


def unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise CoverageError("the JSON report repeats an object field")
    return result


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)


def read_baseline(path):
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != BASELINE_DIGEST:
        raise CoverageError("the verified dev13 package baseline was changed")
    return json.loads(raw, object_pairs_hook=unique_fields)


def validate_pair(pair):
    hit, total = pair
    if any(type(value) is not int for value in pair) or not 0 <= hit <= total:
        raise CoverageError("a coverage hit count or denominator is invalid")


def check_inventory(records, expected, language):
    observed = set(records)
    if not expected or observed != expected:
        raise CoverageError(
            f"the {language} coverage inventory has {len(expected - observed)} missing "
            f"and {len(observed - expected)} unexpected files"
        )


def read_node_lcov(path, *, source_mapped=False):
    reports = {}
    name = None
    summary = {}
    lines = {}
    branches = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        field, _, value = line.partition(":")
        if field == "SF":
            if name is not None or value in reports or not value:
                raise CoverageError("the Node LCOV report repeats or does not close a source record")
            name = value
        elif field in SUMMARY_FIELDS:
            if name is None or field in summary:
                raise CoverageError("the Node LCOV report repeats or misplaces a summary metric")
            summary[field] = int(value)
        elif field in {"DA", "BRDA"}:
            parts = value.split(",")
            if field == "DA":
                if len(parts) not in (2, 3):
                    raise CoverageError("the Node LCOV report has malformed line detail")
                target, key, count = lines, int(parts[0]), int(parts[1])
                if key < 1:
                    raise CoverageError("the Node LCOV report has an invalid executable line")
            else:
                if len(parts) != 4:
                    raise CoverageError("the Node LCOV report has malformed branch detail")
                position = None if source_mapped and parts[0] == "undefined" else int(parts[0])
                block, branch = map(int, parts[1:3])
                target, key = branches, (position, block, branch)
                count = 0 if parts[3] == "-" else int(parts[3])
                if (position is not None and position < 1) or min(block, branch) < 0:
                    raise CoverageError("the Node LCOV report has an invalid branch position")
            if name is None or key in target or count < 0:
                raise CoverageError("the Node LCOV report repeats or misplaces coverage detail")
            target[key] = count
        elif line == "end_of_record":
            if name is None or summary.keys() != SUMMARY_FIELDS:
                raise CoverageError("the Node LCOV report has an incomplete source record")
            counters = {"lines": [summary["LH"], summary["LF"]], "branches": [summary["BRH"], summary["BRF"]]}
            for metric, detail in (("lines", lines), ("branches", branches)):
                hits, total = sum(count > 0 for count in detail.values()), len(detail)
                summary_hits, summary_total = counters[metric]
                if source_mapped and metric == "lines":
                    # Node can count erased-source lines as hit in the summary while omitting those DA rows.
                    matches = summary_hits - hits == summary_total - total and summary_total >= total
                else:
                    matches = [hits, total] == [summary_hits, summary_total]
                if not matches:
                    raise CoverageError("the Node LCOV summary and detail counts disagree")
            reports[name] = (counters, lines, branches)
            name, summary, lines, branches = None, {}, {}, {}
    if name is not None:
        raise CoverageError("the Node LCOV report has an unterminated source record")
    return reports


def node_reports(path):
    reports = {name: record[0] for name, record in read_node_lcov(path).items()}
    expected = {
        path.as_posix()
        for group in ("packages", "services", "demo", "examples")
        for directory in Path(group).glob("*/dist")
        for path in directory.rglob("*.js")
    }
    check_inventory(reports, expected, "Node")
    for name in sorted(expected):
        if NODE_EXCLUSION.search(Path(name).read_text(encoding="utf-8")):
            raise CoverageError("an emitted Node module adds a coverage exclusion directive")
    return reports


def check_python_exclusions(name, excluded):
    source = Path(name).read_text(encoding="utf-8")
    for token in tokenize.generate_tokens(StringIO(source).readline):
        if token.type == tokenize.COMMENT and re.search(r"pragma:\s*no\s*(?:cover|branch)\b", token.string, re.I):
            raise CoverageError("a Python source file adds a coverage exclusion pragma")
    if not excluded:
        return
    approved = set()
    if name == "examples/python/memory_example.py":
        # The standalone example imports SDK types only when type checking.
        guards = [
            statement for statement in ast.parse(source).body
            if isinstance(statement, ast.If) and ast.get_source_segment(source, statement) == PYTHON_TYPE_IMPORTS
        ]
        if len(guards) == 1:
            guard = guards[0]
            lines = source.splitlines()
            start = guard.lineno
            while start > 1 and not lines[start - 2].strip():
                start -= 1
            approved.update(range(start, guard.end_lineno + 1))
    if any(type(line) is not int for line in excluded) or not set(excluded) <= approved:
        raise CoverageError("the Python report excludes lines outside the approved type-only imports")


def python_reports(path):
    raw = read_json(path)
    if raw["meta"]["branch_coverage"] is not True:
        raise CoverageError("the Python report must use branch coverage")
    expected = {
        path.as_posix()
        for root in (Path("packages/python/src/lucidnodes_memory"), Path("examples/python"))
        for path in root.rglob("*.py")
    }
    check_inventory(raw["files"], expected, "Python")

    reports = {}
    for name, detail in raw["files"].items():
        check_python_exclusions(name, detail["excluded_lines"])
        summary = detail["summary"]
        executed_lines, missing_lines = detail["executed_lines"], detail["missing_lines"]
        if any(type(line) is not int or line < 1 for line in executed_lines + missing_lines):
            raise CoverageError("the Python report has an invalid executable line")
        executed_arcs, missing_arcs = detail["executed_branches"], detail["missing_branches"]
        if any(len(arc) != 2 or any(type(line) is not int for line in arc) or arc[0] < 1
               for arc in executed_arcs + missing_arcs):
            raise CoverageError("the Python report has an invalid coverage arc")
        counters = {
            "lines": [summary["covered_lines"], summary["num_statements"]],
            "branches": [summary["covered_branches"], summary["num_branches"]],
        }
        for metric, observed, missing in (
            ("lines", executed_lines, missing_lines),
            ("branches", list(map(tuple, executed_arcs)), list(map(tuple, missing_arcs))),
        ):
            validate_pair(counters[metric])
            total = set(observed) | set(missing)
            if len(total) != len(observed) + len(missing) or counters[metric] != [len(observed), len(total)]:
                raise CoverageError("the Python coverage summary and detail counts disagree")
        reports[name] = counters
    return reports


def workspaces(reports):
    totals = defaultdict(lambda: {name: [0, 0] for name in METRICS})
    for name, counts in reports.items():
        workspace = "/".join(name.split("/")[:2])
        for metric, pair in counts.items():
            for index, value in enumerate(pair):
                totals[workspace][metric][index] += value
    return dict(totals)


def compare(language, measured, baseline):
    missing = baseline.keys() - measured.keys()
    if missing:
        raise CoverageError(f"the {language} report omits baseline workspaces: {', '.join(sorted(missing))}")
    regressed = []
    for name, counts in sorted(measured.items()):
        for metric in METRICS:
            hit, total = counts[metric]
            current = f"{hit}/{total}"
            if name not in baseline:
                print(f"Coverage {language} {name} {metric} {current} (new workspace)")
                continue
            previous = baseline[name][metric]
            validate_pair(previous)
            old_hit, old_total = previous
            print(f"Coverage {language} {name} {metric} {current} (dev13 {old_hit}/{old_total})")
            if old_total and (not total or hit * old_total < old_hit * total):
                regressed.append(f"{language} {name} {metric}")
    return regressed


def check_python_config():
    config = tomllib.loads(Path("packages/python/pyproject.toml").read_text(encoding="utf-8"))
    if {"partial_branches", "partial_always"} & config["tool"]["coverage"].get("report", {}).keys():
        raise CoverageError("the Python coverage configuration adds branch exceptions")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("node_lcov", type=Path)
    parser.add_argument("python_json", type=Path)
    args = parser.parse_args()
    try:
        baseline = read_baseline(BASELINE)
        if baseline["format"] != 1 or baseline["source"] != "ce97f8dc0ef87daec0ddc3955109a14ef6a08190":
            raise CoverageError("the baseline does not identify the verified dev13 source")
        check_python_config()
        regressions = compare("Node", workspaces(node_reports(args.node_lcov)), baseline["node"])
        regressions += compare("Python", workspaces(python_reports(args.python_json)), baseline["python"])
        if regressions:
            print("Coverage below dev13: " + ", ".join(regressions) + ".", file=sys.stderr)
            return 1
    except CoverageError as error:
        print(f"Coverage report rejected: {error}.", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError, SyntaxError, tokenize.TokenError):
        print("Coverage report rejected: missing or malformed coverage data.", file=sys.stderr)
        return 1
    print("All comparable package coverage ratios meet the dev13 baseline.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
