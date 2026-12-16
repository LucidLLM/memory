from pathlib import Path
import runpy

import pytest


CHECK = runpy.run_path(str(Path(__file__).resolve().parents[3] / "scripts/check-test-report.py"))["check_live"]
RECOVERY = "# Lexical recall verified: insert-only access committed ordered receipts before and after grant recovery."
SERVICE = "compiled service and migration commands use a real isolated PostgreSQL 16 database"


def live_report(tmp_path, markers, service=SERVICE):
    cases = [
        "audit conformance joins reviewed withdrawal, durable recall and independently verified export",
        "audit conformance verifies lexical recall through interrupted commit, outage and response loss",
        "opt-in lexical recall receipts record exactly the scoped response before success",
        "operator history retention captures unflagged edits and hides expired predecessors in PostgreSQL",
        service,
    ]
    lines = [
        "TAP version 13",
        *(f"# Phase 1A verified: group {i}" for i in range(10)),
        *markers,
        *(f"ok {i} - {case}" for i, case in enumerate(cases, 1)),
        "1..5", "# tests 5", "# pass 5", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0",
    ]
    path = tmp_path / "live.tap"
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def test_live_report_accepts_receipt_grant_recovery(tmp_path):
    CHECK(live_report(tmp_path, [RECOVERY]), "1A")


@pytest.mark.parametrize(
    "markers",
    [[], [RECOVERY, RECOVERY], [RECOVERY + " Simulated."], ["# note: " + RECOVERY]],
    ids=["missing", "duplicate", "lookalike", "embedded"],
)
def test_live_report_requires_one_exact_receipt_grant_result(tmp_path, markers):
    with pytest.raises(SystemExit, match="Lexical recall requires every named live acceptance group"):
        CHECK(live_report(tmp_path, markers), "1A")


def test_live_report_requires_passing_compiled_service_case(tmp_path):
    with pytest.raises(SystemExit, match="required audit case: compiled service"):
        CHECK(live_report(tmp_path, [RECOVERY], service="unrelated test"), "1A")
