from pathlib import Path
import runpy

import pytest


REPORT = runpy.run_path(str(Path(__file__).resolve().parents[3] / "scripts/check-test-report.py"))
HISTORICAL = (
    "E01 verified: isolated Compose restore preserved the live reference and scrubbed tombstone with original replay.",
    "E02 verified: Compose restore retained the edit token and scrubbed tombstone and rejected stale tokens.",
    "E03 verified: Compose restore preserved a live predecessor and an empty history for the deleted record.",
    "E04 verified: Compose restore returned only live lexical matches for the exact source.",
    "E06 verified: Compose restore preserved lexical explanation semantics for live and deleted records.",
    "E09 verified: Compose restore preserved the inclusive persisted creation boundary and excluded deleted rows.",
    "E11 verified: Compose restore preserved exact metadata string equality and excluded typed alternatives and deleted rows.",
)
FAULT = "Restore fault reached a Memory index after the archive rows and receipts loaded."
ROLLBACK = "E12 verified: failed transactional restore left no partial schema and the original archive restored on retry."
DIAGNOSTICS = "PostgreSQL diagnostics verified: rejected row details stayed private and the accepted retry replayed after database recreation on the retained volume."


@pytest.mark.parametrize(
    "phase,extra,accepted",
    [
        ("E11", [], True),
        ("E12", [FAULT], False),
        ("E12", [ROLLBACK], False),
        ("E12", [FAULT, ROLLBACK], True),
        ("E12", [FAULT, ROLLBACK, ROLLBACK], False),
        ("E12", [FAULT, FAULT, ROLLBACK], False),
        ("E12", [ROLLBACK, FAULT], False),
        ("E12", [FAULT, "Restore attempted. " + ROLLBACK], False),
    ],
    ids=[
        "historical", "missing-result", "missing-fault", "exact-once", "duplicate-result", "duplicate-fault",
        "reversed", "not-a-result-line",
    ],
)
def test_e12_requires_exactly_one_terminal_rollback_result(tmp_path, capsys, phase, extra, accepted):
    fixture = tmp_path / "compose.log"
    fixture.write_text("\n".join([*HISTORICAL, *([DIAGNOSTICS] if phase == "E12" else []), *extra]) + "\n", encoding="utf-8")
    if not accepted:
        with pytest.raises(SystemExit, match="one subsequent transactional rollback and retry result"):
            REPORT["check_compose"](fixture, phase)
        return
    REPORT["check_compose"](fixture, phase)
    observed = capsys.readouterr().out
    assert "Verified E11 metadata filtering after Compose restore." in observed
    assert ("Verified E12 transactional restore rollback and retry." in observed) is (phase == "E12")
    assert ("Verified E12 PostgreSQL diagnostic redaction and retry on the retained volume." in observed) is (phase == "E12")


@pytest.mark.parametrize("diagnostics", [[], [DIAGNOSTICS, DIAGNOSTICS], [DIAGNOSTICS + " Unexpected."],
                                         [DIAGNOSTICS, DIAGNOSTICS + " Unexpected."]])
def test_e12_rejects_missing_duplicate_or_lookalike_diagnostics(tmp_path, diagnostics):
    fixture = tmp_path / "compose.log"
    fixture.write_text("\n".join([*HISTORICAL, *diagnostics, FAULT, ROLLBACK]) + "\n", encoding="utf-8")
    with pytest.raises(SystemExit, match="exactly one PostgreSQL diagnostic redaction result"):
        REPORT["check_compose"](fixture, "E12")
