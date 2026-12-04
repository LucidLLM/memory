from pathlib import Path
import runpy

import pytest


CHECK = runpy.run_path(str(Path(__file__).resolve().parents[3] / "scripts/check-test-report.py"))["check_guarded_delete"]
PATCH_FIRST = "# Guarded delete verified: PATCH-first overlap committed the guarded edit before a content-free deletion with original replay."
DELETE_FIRST = "# Guarded delete verified: DELETE-first overlap rejected the waiting guarded edit and kept the content-free tombstone and receipt."


@pytest.mark.parametrize(
    "lines",
    [
        [PATCH_FIRST],
        [DELETE_FIRST],
        [PATCH_FIRST, PATCH_FIRST],
        [PATCH_FIRST, DELETE_FIRST, DELETE_FIRST],
        [PATCH_FIRST, "# note: " + DELETE_FIRST],
        [PATCH_FIRST, DELETE_FIRST + " Simulated."],
    ],
    ids=["missing-delete", "missing-patch", "replacement", "duplicate", "embedded", "lookalike"],
)
def test_guarded_delete_report_rejects_missing_or_ambiguous_proof(lines):
    with pytest.raises(SystemExit, match="Guarded delete requires every named live acceptance group"):
        CHECK("\n".join(lines))


def test_guarded_delete_report_requires_the_two_exact_outcomes(capsys):
    CHECK("\n".join([PATCH_FIRST, DELETE_FIRST]))
    assert capsys.readouterr().out == "Verified all 2 Guarded delete live acceptance groups.\n"
