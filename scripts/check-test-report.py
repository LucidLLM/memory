"""Reject successful runner exits that omit required test or coverage evidence."""

import hashlib
import json
import math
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


def check_changed_node(tap_path, results_path, manifest_path, syntax_path):
    def require(condition, message):
        if not condition:
            raise SystemExit(message)

    def unique_fields(pairs):
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise ValueError("Repeated changed-source evidence field.")
        return fields

    def load(path):
        return json.loads(path.read_bytes(), object_pairs_hook=unique_fields)

    try:
        tap = tap_path.read_text(encoding="utf-8")
        report = load(results_path)
        manifest_bytes = manifest_path.read_bytes()
        manifest = json.loads(manifest_bytes, object_pairs_hook=unique_fields)
        require(isinstance(report, dict) and report.keys() == {"version", "manifest_sha256", "summary", "results"},
                "Malformed changed-source Node identity report.")
        require(type(report["version"]) is int and report["version"] == 1 and
                report["manifest_sha256"] == hashlib.sha256(manifest_bytes).hexdigest(),
                "The Node test identities must match the changed-source manifest.")
        summary = report["summary"]
        results = report["results"]
        labels = ("tests", "pass", "fail", "cancelled", "skipped", "todo")
        require(isinstance(summary, dict) and summary.keys() == {"success", *labels} and
                summary["success"] is True and isinstance(results, list),
                "The changed-source Node identity report requires a complete successful run.")
        for label in labels:
            matches = re.findall(rf"^# {label} ([0-9]+)$", tap, re.MULTILINE)
            require(type(summary[label]) is int and matches == [str(summary[label])],
                    "The Node test identity totals must match exactly one native TAP summary.")
        require(summary["tests"] > 0 and summary["tests"] == summary["pass"] and
                all(summary[label] == 0 for label in labels[2:]),
                "The changed-source Node suite must execute and pass every test.")
        require(len(results) == summary["tests"], "The changed-source Node identity report is incomplete.")
        for test in results:
            require(isinstance(test, dict) and test.keys() == {"file", "name", "nesting", "passed", "directed"} and
                    re.fullmatch(r"tests/(?:[^/]+/)*[^/]+\.test\.mjs", test["file"]) and
                    all(part not in {".", ".."} for part in test["file"].split("/")) and
                    (test["name"] is None or isinstance(test["name"], str) and bool(test["name"].strip())) and
                    type(test["nesting"]) is int and test["nesting"] >= 0 and
                    test["passed"] is True and type(test["directed"]) is bool,
                    "Malformed or unsuccessful result in the changed-source Node identity report.")

        app = Path("demo/frontend/src/app.tsx")
        scope = manifest["typescript"]
        source = scope.get(app.as_posix())
        if app.as_posix() in scope:
            require(isinstance(source, dict) and type(source.get("added")) is bool,
                    "The changed dashboard requires its exact Git addition flag.")
        if source and source["added"]:
            requirement = load(Path("tests/fixtures/changed-dashboard-context.json"))
            owners = load(syntax_path)[app.as_posix()]["owners"]
            require(isinstance(requirement, dict) and requirement.keys() == {"sha256", "owner", "test_file", "test_name"} and
                    requirement["sha256"] == source["sha256"] == hashlib.sha256(app.read_bytes()).hexdigest() and
                    type(requirement["owner"]) is int and requirement["owner"] in owners,
                    "The dashboard context requirement must identify a selected owner in the measured source.")
            require(isinstance(requirement["test_name"], str) and bool(requirement["test_name"].strip()),
                    "The dashboard context requirement must name an executable test.")
            named = [test for test in results if test["file"] == requirement["test_file"] and
                     test["name"] == requirement["test_name"] and test["nesting"] == 0]
            require(len(named) == 1 and not named[0]["directed"],
                    "The added dashboard must have exactly one ordinary passing context cancellation test.")
            print(f"Verified dashboard context cancellation {requirement['test_file']} — {requirement['test_name']}.")
        print(f"Verified {summary['pass']} changed-source Node test results against TAP.")
    except (KeyError, OSError, TypeError, ValueError):
        raise SystemExit("Malformed or unavailable changed-source Node identity evidence.") from None


def check_python(junit_path, coverage_path):
    report = ElementTree.parse(junit_path)
    suites = list(report.iter("testsuite"))
    count = sum(int(suite.get("tests", 0)) for suite in suites)
    withheld = sum(int(suite.get(label, 0)) for suite in suites for label in ("skipped", "failures", "errors"))
    if count < 40 or withheld:
        raise SystemExit("The Python runner must pass all tests and execute at least the 40 workspace and SDK cases.")
    coverage = json.loads(coverage_path.read_text(encoding="utf-8"))["files"]
    summaries = [data["summary"] for path, data in coverage.items() if "/lucidllm_memory/" in f"/{path}"]
    metrics = ("covered_lines", "num_statements", "covered_branches", "num_branches")
    sdk = {metric: sum(summary[metric] for summary in summaries) for metric in metrics}
    example = coverage.get("examples/python/memory_example.py", {}).get("summary", {})
    if sdk["num_statements"] == 0 or not example.get("covered_lines") or not example.get("covered_branches"):
        raise SystemExit("The Python coverage inventory requires executable SDK and standalone example checks.")
    print(f"Verified {count} executed Python tests.")
    print("Python line coverage: {covered_lines}/{num_statements}. "
          "Branch coverage: {covered_branches}/{num_branches}.".format(**sdk))
    print("Python example line coverage: {covered_lines}/{num_statements}. "
          "Branch coverage: {covered_branches}/{num_branches}.".format(**example))


def require_milestone(report, phase, expected):
    observed = re.findall(rf"^# {phase} verified: (.+)$", report, re.MULTILINE)
    if len(observed) != len(expected) or set(observed) != expected:
        raise SystemExit(f"{phase} requires every named live acceptance group.")
    print(f"Verified all {len(expected)} {phase} live acceptance groups.")


def check_guarded_delete(report):
    require_milestone(report, "Guarded delete", {
        "PATCH-first overlap committed the guarded edit before a content-free deletion with original replay.",
        "DELETE-first overlap rejected the waiting guarded edit and kept the content-free tombstone and receipt.",
    })


def check_lexical_evaluation(report):
    observed = re.findall(r"^# E08 evaluation: (.+)$", report, re.MULTILINE)
    if len(observed) != 1:
        raise SystemExit("E08 requires exactly one lexical evaluation report.")
    def unique_fields(pairs):
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise ValueError("Repeated evaluation field")
        return fields

    try:
        result = json.loads(observed[0], object_pairs_hook=unique_fields)
    except ValueError:
        raise SystemExit("E08 lexical evaluation report is not valid JSON.") from None

    def require(condition):
        if not condition:
            raise SystemExit("E08 evaluation metrics do not match the fixture or declared workload.")

    dataset_path = Path(__file__).resolve().parents[1] / "tests/fixtures/retrieval/lexical-v1.json"
    raw = dataset_path.read_bytes()
    fixture = json.loads(raw)
    cases = fixture["cases"]
    rows = fixture["records"]
    require(isinstance(result, dict) and set(result) == {
        "format", "version", "fixture_sha256", "backend", "k", "seeded_rows", "owner_live_rows", "cases",
        "database", "lexical", "empty", "semantic_only", "latency", "environment",
    })
    require(result["format"] == fixture["format"] and result["backend"] == "postgresql-simple")
    require(result["fixture_sha256"] == hashlib.sha256(raw).hexdigest())
    expected_counts = {
        "version": fixture["version"], "k": fixture["k"], "seeded_rows": len(rows),
        "owner_live_rows": sum(row["scope"] == "owner" and "delete_query" not in row for row in rows),
        "cases": len(cases),
    }
    require(all(type(result[key]) is int and result[key] == expected for key, expected in expected_counts.items()))

    database = result["database"]
    require(isinstance(database, dict) and set(database) == {"rows", "live_rows"})
    require(all(type(database[key]) is int for key in database))
    require(expected_counts["owner_live_rows"] <= database["live_rows"] <= database["rows"])
    require(database["rows"] >= expected_counts["seeded_rows"])

    lexical = [case for case in cases if case["cohort"] == "lexical"]
    empty = [case for case in cases if case["cohort"] == "empty"]
    diagnostic = [case for case in cases if case["cohort"] == "semantic_only"]
    require(lexical and empty and diagnostic)
    recalls = [len(set(case["gold"]) & set(case["expected_order"])) / len(case["gold"]) for case in lexical]
    ranks = [next((1 / rank for rank, row in enumerate(case["expected_order"], 1) if row in case["gold"]), 0)
             for case in lexical]

    def report_metrics(report_key, counts):
        metrics = result[report_key]
        require(isinstance(metrics, dict) and set(metrics) == set(counts))
        for key, expected in counts.items():
            observed = metrics[key]
            if type(expected) is int:
                require(type(observed) is int and observed == expected)
            else:
                require(type(observed) in (int, float) and math.isclose(observed, expected, abs_tol=0.000001))

    report_metrics("lexical", {"cases": len(lexical), "recall_at_3": sum(recalls) / len(lexical),
                                "mrr_at_3": sum(ranks) / len(lexical)})
    report_metrics("empty", {"cases": len(empty), "matched_expectation": len(empty)})
    report_metrics("semantic_only", {"cases": len(diagnostic), "hits": sum(
        bool(set(case["gold"]) & set(case["expected_order"])) for case in diagnostic)})

    latency = result["latency"]
    require(isinstance(latency, dict) and set(latency) == {
        "method", "warmup_rounds", "measured_rounds", "samples", "p50_ms", "p95_ms",
    })
    require(latency["method"] == "warm-sequential-loopback-http")
    require(all(type(latency[key]) is int and latency[key] == value for key, value in {
        "warmup_rounds": 1, "measured_rounds": 5, "samples": len(cases) * 5,
    }.items()))
    p50, p95 = latency["p50_ms"], latency["p95_ms"]
    require(all(type(value) in (float, int) and math.isfinite(value) for value in (p50, p95)))
    require(0 <= p50 <= p95)

    environment = result["environment"]
    require(isinstance(environment, dict) and set(environment) == {
        "postgres", "node", "platform", "arch", "available_cpus", "cpu_model", "memory_mib",
    })
    for field, pattern in {
        "postgres": r"16\.\d+", "node": r"24\.\d+\.\d+", "platform": r"linux",
        "arch": r"[a-z0-9]{2,12}", "cpu_model": r"[ -~]{1,100}",
    }.items():
        require(isinstance(environment[field], str) and re.fullmatch(pattern, environment[field]))
    require(all(type(environment[key]) is int and environment[key] > 0 for key in ("available_cpus", "memory_mib")))
    print("Verified E08 fixture fingerprint, quality measures and observational latency inventory.")


def check_live(tap_path, phase):
    report = tap_path.read_text(encoding="utf-8")
    summary = re.findall(r"^# (tests|pass|fail|cancelled|skipped|todo) ([0-9]+)$", report, re.MULTILINE)
    fields = dict(summary)
    if (len(summary) != 6 or len(fields) != 6 or fields["tests"] == "0" or fields["pass"] != fields["tests"]
            or any(fields[label] != "0" for label in ("fail", "cancelled", "skipped", "todo"))):
        raise SystemExit("The live PostgreSQL suite must run every selected test successfully.")
    if len(re.findall(r"^# Phase 1A verified:", report, re.MULTILINE)) != 10:
        raise SystemExit("The live PostgreSQL suite must execute every Phase 1A acceptance group.")
    print("Verified all 10 live PostgreSQL and HTTP acceptance groups.")
    for case in (
        "compiled service and migration commands use a real isolated PostgreSQL 16 database",
        "audit conformance joins reviewed withdrawal, durable recall and independently verified export",
        "audit conformance verifies lexical recall through interrupted commit, outage and response loss",
        "opt-in lexical recall receipts record exactly the scoped response before success",
        "operator history retention captures unflagged edits and hides expired predecessors in PostgreSQL",
    ):
        if len(re.findall(rf"^ok [1-9][0-9]* - {re.escape(case)}$", report, re.MULTILINE)) != 1:
            raise SystemExit(f"The live PostgreSQL suite must pass the required audit case: {case}.")
    require_milestone(report, "Lexical recall", {
        "insert-only access committed ordered receipts before and after grant recovery.",
    })
    print("Verified audit conformance, receipt persistence and history expiry.")
    if phase in ("1B", "1C", "1D", "E01", "E02", "E03", "E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        if len(re.findall(r"^# Phase 1B verified:", report, re.MULTILINE)) != 2:
            raise SystemExit("The live SDK suite must prove both installed-consumer acceptance groups.")
        print("Verified both live installed SDK acceptance groups.")
    if phase in ("1C", "1D", "E01", "E02", "E03", "E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        if len(re.findall(r"^# Phase 1C verified:", report, re.MULTILINE)) != 6:
            raise SystemExit("The browser and standalone examples must execute all six Phase 1C acceptance groups.")
        print("Verified all six browser and standalone example acceptance groups.")
    if phase in ("E01", "E02", "E03", "E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        require_milestone(report, "E01", {
            "real revision-1 upgrade preserved live and deleted receipts and refused a gapped ledger.",
            "scoped immutable source reference, unchanged receipts and scrubbed tombstone.",
            "source references crossed installed TypeScript, Python wheel and Python source distribution.",
            "Chromium created and displayed the scoped source reference through the real BFF.",
        })
    if phase in ("E02", "E03", "E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        require_milestone(report, "E02", {
            "revision-2 upgrade preserved preexisting records and receipts without a rewrite.",
            "one concurrent conditional edit won and scoped conflicts preserved state.",
            "service restart kept the edit token and deletion scrubbed it.",
            "installed TypeScript and Python performed guarded edits and reported stale attempts.",
            "two Chromium editors preserved the stale draft until explicit review and resubmission.",
        })



    if phase in ("E03", "E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        require_milestone(report, "E03", {
            "revision-3 upgrade preserved edit tokens and receipts without inventing history.",
            "opted-in edits kept one scoped predecessor and stale and failed writes left it unchanged.",
            "service restart preserved the predecessor and deletion and replay kept history scrubbed.",
            "installed TypeScript and Python retained and read the same scoped predecessor.",
            "Chromium retained and disclosed previous content through explicit scoped actions.",
        })
    if phase in ("E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        require_milestone(report, "E04", {
            "source filtering applied exact scope and live text before ranking and limiting.",
            "installed TypeScript and both Python distributions filtered lexical results by exact source.",
            "Chromium changed and cleared the source filter through the BFF and kept session scope.",
        })
    if phase in ("E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        require_milestone(report, "E05", {
            "Chromium assembled the bounded selection in approval order through scoped live reads.",
            "changed approvals, deletion, outage and a late prior-session read cleared the entire preview.",
        })
    if phase in ("E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        require_milestone(report, "E06", {
            "lexical explanation preserved scoped outcomes and disclosed only the executed match criteria.",
            "installed TypeScript and both Python distributions decoded scoped lexical explanations.",
            "Chromium showed only opt-in explanations from the current scoped search.",
        })
    if phase in ("E07", "E08", "E09", "E10", "E11", "E12"):
        require_milestone(report, "E07", {
            "installed Python left no file when the live service database was unavailable.",
            "installed Python exported ordered live data from one authorized scope and refused overflow.",
            "installed Python published private whole files, preserved destinations and left no temp files.",
        })
    if phase in ("E08", "E09", "E10", "E11", "E12"):
        require_milestone(report, "E08", {
            "versioned lexical fixture matched ordered labels, scope controls and committed freshness.",
        })
        check_lexical_evaluation(report)
    if phase in ("E09", "E10", "E11", "E12"):
        require_milestone(report, "E09", {
            "PostgreSQL applied inclusive creation time with scope, live text and source before ranking and limiting.",
            "installed TypeScript and both Python distributions exercised the exact creation boundary.",
            "Chromium submitted, superseded and cleared a UTC creation date through the scoped BFF.",
        })

    if phase in ("E10", "E11", "E12"):
        require_milestone(report, "E10", {
            "offline command accepted live E07 exports with zero, two and one hundred records without modifying them.",
            "offline command refused a scope mismatch, malformed JSON, a symlink and an oversized input.",
        })

    if phase in ("E11", "E12"):
        require_milestone(report, "E11", {
            "PostgreSQL applied exact scoped metadata strings to live lexical matches before rank and limit.",
            "installed TypeScript and both Python distributions applied exact metadata string equality.",
            "Chromium submitted, superseded and cleared exact metadata through the scoped BFF.",
        })

    if phase == "E12":
        require_milestone(report, "E12", {
            "Chromium seeded a reviewed previous text draft without writing, then saved only text with a current revision.",
            "Chromium refused changed or missing history and suppressed a late predecessor read after an identity switch.",
        })
        require_milestone(report, "Readiness", {
            "read-only PostgreSQL stayed unavailable with write grants and recovered one linked receipt after reconnection.",
        })
        require_milestone(report, "Create replay", {
            "a terminated PostgreSQL backend rolled back a staged create and the same service recovered one receipt.",
            "a blocked HTTP create finished during graceful shutdown and kept its exact record and receipt after restart.",
            "concurrent different-payload creates left one linked row and receipt through restart.",
            "Chromium retried a committed create after response loss and kept one linked row and receipt.",
        })
        check_guarded_delete(report)
        require_milestone(report, "Unicode persistence", {
            "exact owner scope, text, metadata keys and original receipts survived restart.",
        })
        require_milestone(report, "Pagination", {
            "HTTP traversed fixed timestamp ties and a deleted cursor anchor across restart.",
            "installed TypeScript, Python wheel and Python source distribution exchanged opaque cursors and agreed on the ordered terminal page.",
        })


def check_compose(tap_path, phase="E01"):
    report = tap_path.read_text(encoding="utf-8")
    expected = "E01 verified: isolated Compose restore preserved the live reference and scrubbed tombstone with original replay."
    if report.splitlines().count(expected) != 1:
        raise SystemExit("E01 requires isolated restore evidence for the source reference and tombstone.")
    print("Verified E01 source reference and scrubbed tombstone through Compose restore.")
    if phase in ("E02", "E03", "E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        expected = "E02 verified: Compose restore retained the edit token and scrubbed tombstone and rejected stale tokens."
        if report.splitlines().count(expected) != 1:
            raise SystemExit("E02 requires isolated restore evidence for edit tokens and rejected stale edits.")
        print("Verified E02 retained tokens, scrubbed tombstones and stale-edit rejection through Compose restore.")
    if phase in ("E03", "E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        expected = "E03 verified: Compose restore preserved a live predecessor and an empty history for the deleted record."
        if report.splitlines().count(expected) != 1:
            raise SystemExit("E03 requires isolated restore evidence for retained and deleted history.")
        print("Verified E03 previous-version restore and tombstone scrubbing.")
    if phase in ("E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        expected = "E04 verified: Compose restore returned only live lexical matches for the exact source."
        if report.splitlines().count(expected) != 1:
            raise SystemExit("E04 requires exact filtered retrieval after isolated restore.")
        print("Verified E04 source filtering after Compose restore.")
    if phase in ("E06", "E07", "E08", "E09", "E10", "E11", "E12"):
        expected = "E06 verified: Compose restore preserved lexical explanation semantics for live and deleted records."
        if report.splitlines().count(expected) != 1:
            raise SystemExit("E06 requires live and deleted lexical explanation evidence after isolated restore.")
        print("Verified E06 lexical explanations after Compose restore.")
    if phase in ("E09", "E10", "E11", "E12"):
        expected = "E09 verified: Compose restore preserved the inclusive persisted creation boundary and excluded deleted rows."
        if report.splitlines().count(expected) != 1:
            raise SystemExit("E09 requires creation boundary evidence after isolated restore.")
        print("Verified E09 creation-time filtering after Compose restore.")
    if phase in ("E11", "E12"):
        expected = "E11 verified: Compose restore preserved exact metadata string equality and excluded typed alternatives and deleted rows."
        if report.splitlines().count(expected) != 1:
            raise SystemExit("E11 requires exact metadata string equality after isolated restore.")
        print("Verified E11 metadata filtering after Compose restore.")
    if phase == "E12":
        expected = [
            "Restore fault reached a Memory index after the archive rows and receipts loaded.",
            "E12 verified: failed transactional restore left no partial schema and the original archive restored on retry.",
        ]
        if [line for line in report.splitlines() if line in expected] != expected:
            raise SystemExit("E12 requires exactly one restore fault and one subsequent transactional rollback and retry result.")
        print("Verified E12 transactional restore rollback and retry.")
        diagnostics = [line for line in report.splitlines() if line.startswith("PostgreSQL diagnostics verified:")]
        if diagnostics != ["PostgreSQL diagnostics verified: rejected row details stayed private and the accepted retry replayed after database recreation on the retained volume."]:
            raise SystemExit("E12 requires exactly one PostgreSQL diagnostic redaction result.")
        print("Verified E12 PostgreSQL diagnostic redaction and retry on the retained volume.")


if __name__ == "__main__":
    language, *reports = sys.argv[1:]
    if language == "node":
        check_node(*map(Path, reports))
    elif language == "changed-node":
        check_changed_node(*map(Path, reports))
    elif language == "live":
        check_live(Path(reports[0]), reports[1])
    elif language == "compose":
        check_compose(Path(reports[0]), *reports[1:])
    elif language == "python":
        check_python(*map(Path, reports))
    else:
        raise SystemExit("Supply a Node, changed-source Node, Python or live PostgreSQL test report.")
