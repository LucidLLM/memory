import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
from types import SimpleNamespace
from xml.etree import ElementTree

import pytest


RUNNER = runpy.run_path(str(Path(__file__).resolve().parents[3] / "scripts/check-mutations.py"))
GLOBALS = RUNNER["execute"].__globals__
Attempt = RUNNER["Attempt"]
Error = RUNNER["MutationError"]
TS = RUNNER["TS_MUTANTS"][0]
PY = RUNNER["PY_MUTANTS"][0]


def tap(*, passed=False, message="Mutation proof 55P03 guarded write", actual=500, expected=503, skipped=0):
    counts = f"# tests 1\n# pass {int(passed)}\n# fail {int(not passed)}\n# cancelled 0\n# skipped {skipped}\n# todo 0\n"
    if passed:
        return counts + "\n".join(RUNNER["CHECKPOINTS"])
    return (
        f"not ok 1 - service fixture\n    {message}\n  code: 'ERR_ASSERTION'\n"
        f"  actual: {actual}\n  expected: {expected}\n{counts}"
    )


@pytest.mark.parametrize(
    "code,output,verdict",
    [
        (0, tap(passed=True), "survived"),
        (0, tap(passed=True).replace("# Mutation checkpoint 55P03", "# Missing checkpoint"), "error"),
        (1, tap(), "killed"),
        (1, tap(message="Unexpected earlier HTTP failure"), "error"),
        (1, tap(actual=429), "error"),
        (1, tap(skipped=1), "error"),
        (1, tap() + "not ok 2 - unrelated failure\n", "error"),
        (1, tap().replace("ERR_ASSERTION", "ERR_TEST_FAILURE"), "error"),
        (2, tap(), "error"),
        (1, "  failureType: 'testTimeoutFailure'\n", "timeout"),
    ],
)
def test_native_service_report_requires_the_exact_assertion(code, output, verdict):
    assert RUNNER["node_outcome"](Attempt(code, 10, output), TS) == verdict


def readiness_tap(*, passed=False):
    output = tap(passed=passed, message="read-only PostgreSQL sessions must report unavailable", actual=200)
    output += "\n" + RUNNER["READ_ONLY_OBSERVATION"] + "\n"
    return output + (RUNNER["READINESS_CHECKPOINT"] + "\n" if passed else "")


@pytest.mark.parametrize(
    "code,output,verdict",
    [
        (0, readiness_tap(passed=True), "survived"),
        (0, readiness_tap(passed=True).replace(RUNNER["READINESS_CHECKPOINT"], ""), "error"),
        (1, readiness_tap(), "killed"),
        (1, readiness_tap().replace(RUNNER["READ_ONLY_OBSERVATION"], ""), "error"),
        (1, readiness_tap() + RUNNER["READ_ONLY_OBSERVATION"] + "\n", "error"),
        (1, readiness_tap() + RUNNER["READINESS_CHECKPOINT"] + "\n", "error"),
        (1, readiness_tap().replace("actual: 200", "actual: 500"), "error"),
        (1, "  failureType: 'testTimeoutFailure'\n", "timeout"),
    ],
)
def test_readiness_mutation_requires_the_exact_live_observation(code, output, verdict):
    mutant = RUNNER["READINESS_MUTANTS"][0]
    assert RUNNER["readiness_outcome"](Attempt(code, 10, output), mutant) == verdict


def junit(path, *, failures=(), issue=None, marker=True):
    suite = ElementTree.Element("testsuite")
    for name in sorted(RUNNER["PY_CASES"]):
        case = ElementTree.SubElement(suite, "testcase", name=f"{RUNNER['CASE']}[{name}]")
        if name in failures:
            ElementTree.SubElement(case, "failure", message=f"AssertionError: Wire response [{name}]" if marker else "Unexpected error")
        if issue and name == "get-503-unavailable":
            ElementTree.SubElement(case, issue)
    ElementTree.ElementTree(suite).write(path)


@pytest.mark.parametrize(
    "exit_code,failures,issue,marker,verdict",
    [
        (0, (), None, True, "survived"),
        (1, PY.failures, None, True, "killed"),
        (1, ("invalid-success-id",), None, True, "error"),
        (1, PY.failures, None, False, "error"),
        (1, PY.failures, "error", True, "error"),
        (0, (), "skipped", True, "error"),
        (1, (), None, True, "error"),
    ],
)
def test_junit_requires_every_case_and_only_the_designated_failures(tmp_path, exit_code, failures, issue, marker, verdict):
    report = tmp_path / "fixture.xml"
    junit(report, failures=failures, issue=issue, marker=marker)
    assert RUNNER["python_outcome"](Attempt(exit_code, 1, ""), PY, report) == verdict


def test_junit_rejects_malformed_and_incomplete_reports(tmp_path):
    report = tmp_path / "fixture.xml"
    assert RUNNER["python_outcome"](Attempt(0, 1, ""), PY, report) == "error"
    report.write_text("<testsuite/>")
    assert RUNNER["python_outcome"](Attempt(0, 1, ""), PY, report) == "error"


@pytest.mark.parametrize(
    "flags,observed,hits,cleaned,verdict",
    [
        ({}, "survived", 1, True, "survived"),
        ({}, "survived", 0, True, "uncovered"),
        ({}, "killed", 1, True, "killed"),
        ({}, "killed", 0, True, "error"),
        ({}, "survived", None, True, "error"),
        ({"timed_out": True}, "error", 1, True, "timeout"),
        ({}, "timeout", 1, True, "timeout"),
        ({"orphaned": True}, "killed", 1, True, "error"),
        ({"timed_out": True}, "timeout", 1, False, "error"),
    ],
)
def test_classify_distinguishes_exposure_and_cleanup(flags, observed, hits, cleaned, verdict):
    assert RUNNER["classify"](Attempt(0, 1, "", **flags), observed, hits, cleaned=cleaned) == verdict


def test_exact_scope_threshold_and_unresolved_outcomes():
    rows = [{"outcome": "killed"}] * 9 + [{"outcome": "uncovered"}]
    counts, rate, passed = RUNNER["summarize"](rows)
    assert set(counts) == set(RUNNER["OUTCOMES"])
    assert rate == {"killed": 9, "eligible": 10} and passed
    for extra in ("survived", "uncovered", "timeout", "error"):
        assert not RUNNER["summarize"](rows + [{"outcome": extra}])[2]
    assert not RUNNER["summarize"]([])[2]


def test_command_timeout_is_distinct_from_ordinary_exit():
    fast = RUNNER["execute"]([sys.executable, "-c", "print('fixed result')"], 5)
    assert fast.exit_code == 0 and fast.output.strip() == "fixed result"
    timed = RUNNER["execute"]([sys.executable, "-c", "import time; time.sleep(60)"], 0.1)
    assert timed.timed_out and timed.output == ""


def test_mutant_source_is_restored_and_stale_anchor_is_reported(tmp_path, capsys):
    source = tmp_path / "source.py"
    source.write_text("selected = 1\n")
    good = RUNNER["Variant"]("one", "selected = 1", "selected = 2", ("fixed proof",))
    missing = RUNNER["Variant"]("two", "wrong code", "other code", ("fixed proof",))

    def run(variant):
        assert variant == good and source.read_text() == "selected = 2\n"
        return Attempt(1, 10, ""), "killed"

    assert not RUNNER["measure_targets"](source, [good, missing], {1: 1}, run, {}, "fixture")
    assert source.read_text() == "selected = 1\n"
    report = json.loads(capsys.readouterr().out.removeprefix("Mutation result "))
    assert [row["outcome"] for row in report["mutants"]] == ["killed", "error"]
    assert report["verified_kill_rate"] == {"killed": 1, "eligible": 1}


def test_cleanup_checks_owned_id_and_never_removes_another_fixture(monkeypatch):
    socket = "/var/run/docker.sock"
    name = "lucid_phase1a_" + ("2" * 32)
    good = "4" * 64
    calls = []

    def mock_docker(_socket, *arguments):
        calls.append(arguments)
        return good if arguments[0] == "ps" else f"/{name} {name}"

    monkeypatch.setitem(GLOBALS, "docker_command", mock_docker)
    assert RUNNER["owned_container"](socket, name) == good
    assert calls[0][-1] == f"label={RUNNER['LABEL']}={name}"
    monkeypatch.setitem(GLOBALS, "docker_command", lambda *_: "different object")
    with pytest.raises(Error, match="ownership is ambiguous"):
        RUNNER["owned_container"](socket, name)


def test_watchdog_timeout_cleans_the_identified_fixture(monkeypatch):
    owner = "a" * 32
    states = iter([None, "1" * 64, None])
    calls = []
    monkeypatch.setattr(RUNNER["secrets"], "token_hex", lambda _: owner)
    monkeypatch.setitem(GLOBALS, "owned_container", lambda _sock, name: next(states) if name.endswith(owner) else pytest.fail())
    monkeypatch.setitem(GLOBALS, "docker_command", lambda _sock, *args: calls.append(args))

    def timed(command, timeout, *, extra):
        assert timeout == 300
        assert command == [
            "node", "--test",
            "--test-name-pattern=^compiled service and migration commands use a real isolated PostgreSQL 16 database$",
            "tests/integration/service.test.mjs",
        ]
        assert extra["LUCID_MUTATION_DATABASE_OWNER"] == owner
        return Attempt(-9, 100, "", timed_out=True)

    monkeypatch.setitem(GLOBALS, "execute", timed)
    result = RUNNER["run_service"]("/var/run/docker.sock", ["--test"])
    assert result.timed_out and calls == [("rm", "--force", "--volumes", "1" * 64)]


@pytest.mark.parametrize("second_deadline,lingering", [(False, False), (True, False), (False, True)])
def test_group_escalates_and_confirms_termination(monkeypatch, second_deadline, lingering):
    signals = []
    timeouts = []

    class Process:
        def communicate(self, *, timeout):
            timeouts.append(timeout)
            if len(timeouts) == 1 or second_deadline:
                raise subprocess.TimeoutExpired("test process", timeout)
            return "", None

    def wake(_process, number):
        signals.append(number)
        return lingering if number == 0 else True

    monkeypatch.setitem(GLOBALS, "group_signal", wake)
    clock = iter([0, 1.1])
    monkeypatch.setitem(GLOBALS, "time", SimpleNamespace(monotonic=lambda: next(clock), sleep=lambda _: None))
    if second_deadline or lingering:
        with pytest.raises(Error, match="process group"):
            RUNNER["terminate_group"](Process())
    else:
        RUNNER["terminate_group"](Process())
    assert timeouts == [3, 5]
    assert signals[:2] == [RUNNER["signal"].SIGTERM, RUNNER["signal"].SIGKILL]


@pytest.mark.parametrize("interrupt", [True, False])
def test_subprocess_interrupt_or_orphan_invokes_cleanup(monkeypatch, interrupt):
    closed = []

    class Process:
        pid = 1
        returncode = 0
        stdout = None

        def communicate(self, *, timeout):
            if interrupt:
                raise KeyboardInterrupt
            return "fixed output", None

    monkeypatch.setattr(subprocess, "Popen", lambda *args, **kwargs: Process())
    monkeypatch.setitem(GLOBALS, "group_signal", lambda *_: True)
    monkeypatch.setitem(GLOBALS, "terminate_group", lambda process: closed.append(process.pid))
    if interrupt:
        with pytest.raises(KeyboardInterrupt):
            RUNNER["execute"](["synthetic"], 4)
    else:
        assert RUNNER["execute"](["synthetic"], 4).orphaned
    assert closed == [1]


def test_compiler_deadline_does_not_become_an_unrelated_test_error(tmp_path, monkeypatch, capsys):
    source = tmp_path / "compiled.ts"
    source.write_text("alpha\n")
    variant = RUNNER["Variant"]("id", "alpha", "omega", ("assertion",))

    def run(_variant):
        RUNNER["checked"](["compiler"], 20, "Compiler")

    monkeypatch.setitem(GLOBALS, "execute", lambda *_: Attempt(-9, 20, "", timed_out=True))
    assert not RUNNER["measure_targets"](source, [variant], {1: 1}, run, {}, "fixture")
    report = json.loads(capsys.readouterr().out.removeprefix("Mutation result "))
    assert report["counts"]["timeout"] == 1 and report["counts"]["error"] == 0

    monkeypatch.setitem(GLOBALS, "execute", lambda *_: Attempt(1, 1, "npm error code EAI_AGAIN\n"))
    with pytest.raises(Error, match=r"Compiler failed before tests with exit 1 \(EAI_AGAIN\)"):
        RUNNER["checked"](["compiler"], 20, "Compiler")


@pytest.mark.parametrize("stage", ["occupied", "lingering", "emergency", "native-timeout"])
def test_fixture_rejects_wrong_lifecycle_and_retains_native_timeout(monkeypatch, stage):
    owner = "a" * 32
    owned = "2" * 64
    state_sequences = {
        "occupied": [owned],
        "lingering": [None, owned, owned],
        "emergency": [None, owned, None],
        "native-timeout": [None, owned, None],
    }
    states = iter(state_sequences[stage])
    monkeypatch.setattr(RUNNER["secrets"], "token_hex", lambda _: owner)
    monkeypatch.setitem(GLOBALS, "owned_container", lambda *_: next(states))
    monkeypatch.setitem(GLOBALS, "docker_command", lambda *_: "")
    raw = "  failureType: 'testTimeoutFailure'\n" if stage == "native-timeout" else tap()
    monkeypatch.setitem(GLOBALS, "execute", lambda *args, **kwargs: Attempt(1, 2, raw))
    if stage == "native-timeout":
        result = RUNNER["run_service"]("/var/run/docker.sock", ["--test"])
        assert RUNNER["node_outcome"](result, TS) == "timeout"
    else:
        with pytest.raises(Error, match="already in use|cleanup could not be verified|emergency cleanup"):
            RUNNER["run_service"]("/var/run/docker.sock", ["--test"])
    with pytest.raises(Error, match="local Docker Unix socket"):
        RUNNER["run_service"]("/tmp/forwarded-docker.sock", ["--test"])


def test_owned_fixture_requires_exact_name_and_label(monkeypatch):
    monkeypatch.setitem(GLOBALS, "docker_command", lambda *_: "")
    assert RUNNER["owned_container"]("/var/run/docker.sock", "synthetic") is None

    def bad_label(_socket, command, *_rest):
        return "4" * 64 if command == "ps" else "/unexpected unexpected"

    monkeypatch.setitem(GLOBALS, "docker_command", bad_label)
    with pytest.raises(Error, match="name and label disagree"):
        RUNNER["owned_container"]("/var/run/docker.sock", "synthetic")


@pytest.mark.parametrize("defect", ["none", "overlap", "duplicate", "line", "mode"])
def test_pristine_python_coverage_requires_exact_counters(tmp_path, defect):
    report = tmp_path / "coverage.json"
    native = {"meta": {"branch_coverage": defect != "mode"}, "files": {
        RUNNER["PYTHON"].as_posix(): {
            "executed_lines": [1, 1] if defect == "duplicate" else [1],
            "missing_lines": [1] if defect == "overlap" else [0] if defect == "line" else [2],
            "summary": {"covered_lines": 1, "num_statements": 2},
        },
    }}
    report.write_text(json.dumps(native))
    if defect == "none":
        assert RUNNER["python_line_hits"](report) == {1: 1, 2: 0}
    else:
        with pytest.raises(Error, match="coverage counters"):
            RUNNER["python_line_hits"](report)


def test_pristine_must_execute_all_checks_and_report_deadline():
    with pytest.raises(RUNNER["MutationTimeout"], match="pristine"):
        RUNNER["require_pristine"](Attempt(1, 10, "", timed_out=True), "error")
    with pytest.raises(Error, match="did not execute"):
        RUNNER["require_pristine"](Attempt(1, 10, ""), "error")
    assert RUNNER["node_outcome"](Attempt(1, 10, ""), TS) == "error"


@pytest.mark.parametrize("failure", ["checkout", "tool", "interrupt"])
def test_cli_failure_does_not_hide_other_scope_or_mutate_a_checkout(tmp_path, monkeypatch, capsys, failure):
    monkeypatch.chdir(tmp_path)
    args = ["mutation.py", "all", str(tmp_path), "/var/run/docker.sock"]
    monkeypatch.setattr("sys.argv", args)
    if failure == "checkout":
        (tmp_path / ".git").mkdir()
        assert RUNNER["main"]() == 2
        assert "isolated source copy" in capsys.readouterr().err
        return

    (tmp_path / "changed-source.json").write_text(json.dumps({"candidate": "a" * 40, "tree": "b" * 40}))
    monkeypatch.setattr(RUNNER["signal"], "signal", lambda *_: None)
    calls = []

    def typescript(*_args):
        calls.append("typescript")
        if failure == "interrupt":
            RUNNER["interrupted"](None, None)
        raise Error("Fixed compilation diagnostic.")

    monkeypatch.setitem(GLOBALS, "measure_typescript", typescript)
    monkeypatch.setitem(GLOBALS, "measure_python", lambda *_: calls.append("python") or True)
    assert RUNNER["main"]() == (130 if failure == "interrupt" else 1)
    assert calls == (["typescript"] if failure == "interrupt" else ["typescript", "python"])
    captured = capsys.readouterr()
    assert "Mutation candidate " in captured.out
    assert ("interrupted" if failure == "interrupt" else "Fixed compilation diagnostic") in captured.err


def test_unverified_cleanup_records_error_and_stops_additional_mutations(tmp_path, capsys):
    source = tmp_path / "fixture.ts"
    source.write_text("alpha\n")
    first = RUNNER["Variant"]("first", "alpha", "beta", ("fixed",))
    second = RUNNER["Variant"]("second", "alpha", "gamma", ("fixed",))
    attempted = []

    def run(variant):
        attempted.append(variant.name)
        raise RUNNER["FixtureCleanupError"]("No verified fixture cleanup")

    with pytest.raises(RUNNER["FixtureCleanupError"]):
        RUNNER["measure_targets"](source, [first, second], {1: 1}, run, {}, "fixture")
    assert attempted == ["first"]
    report = json.loads(capsys.readouterr().out.removeprefix("Mutation result "))
    assert report["counts"]["error"] == 1 and report["not_run"] == ["second"]
    assert source.read_text() == "alpha\n"


def focused_tap(names, failures, *, skipped=0):
    lines = []
    for index, name in enumerate(names, 1):
        outcome = "not ok" if name in failures else "ok"
        lines.append(f"{outcome} {index} - {name}")
        if name in failures:
            lines.extend(["  ---", "  code: 'ERR_ASSERTION'", *failures[name], "  ..."])
    lines += [f"# tests {len(names)}", f"# pass {len(names) - len(failures)}", f"# fail {len(failures)}",
              "# cancelled 0", f"# skipped {skipped}", "# todo 0"]
    return "\n".join([*lines, ""])


def tap_items(*values):
    return ["  actual:", *(f"    {index}: '{value}'" for index, value in enumerate(values))]


@pytest.mark.parametrize("problem", [
    "none", "partial-response", "partial-request", "foreign-id", "extra-detail", "wrong-index", "skip", "missing", "compiler",
])
def test_typescript_cursor_requires_both_exact_native_witnesses(problem):
    names = RUNNER["NODE_UNICODE_CASES"]
    request, response, _ = names
    mutant = RUNNER["TS_CURSOR_MUTANTS"][1]
    failures = {
        request: tap_items("cursor-nul: runtime contract result", "cursor-nul: unexpected dispatch or value"),
        response: tap_items("cursor-nul"),
    }
    if problem == "partial-response":
        del failures[response]
    if problem == "partial-request":
        failures[request].pop()
    if problem == "foreign-id":
        failures[response] = tap_items("cursor-nul", "cursor-surrogate")
    if problem == "extra-detail":
        failures[response].append('    1: "unknown failure"')
    if problem == "wrong-index":
        failures[response][1] = "    2: 'cursor-nul'"
    if problem == "missing":
        names = names[:-1]
    output = focused_tap(names, failures, skipped=int(problem == "skip"))
    exit_code = 2 if problem == "compiler" else 1
    assert RUNNER["typescript_cursor_outcome"](Attempt(exit_code, 1, output), mutant) == ("killed" if problem == "none" else "error")


@pytest.mark.parametrize("variant_index", [0, 3, 5])
def test_focus_requires_the_expected_native_assertion(variant_index):
    names = RUNNER["NODE_FOCUS_CASES"]
    mutant = RUNNER["FOCUS_MUTANTS"][variant_index]
    expected, = mutant.failures
    detail = ["  error: |-", f"    {expected}"] if variant_index == 3 else [f"  error: '{expected}'"]
    assert RUNNER["focus_outcome"](Attempt(0, 1, focused_tap(names, {})), mutant) == "survived"
    output = focused_tap(names, {names[0]: detail})
    assert RUNNER["focus_outcome"](Attempt(1, 1, output), mutant) == "killed"
    unrelated = output.replace(expected, "Unknown focus operation")
    assert RUNNER["focus_outcome"](Attempt(1, 1, unrelated), mutant) == "error"
    lookalike = focused_tap(names, {names[0]: ["  error: 'Unrelated error'", "  stack: |-", f"    {expected}"]})
    assert RUNNER["focus_outcome"](Attempt(1, 1, lookalike), mutant) == "error"
    assert RUNNER["focus_outcome"](Attempt(1, 1, "  failureType: 'testTimeoutFailure'\n"), mutant) == "timeout"


@pytest.mark.parametrize("variant", RUNNER["TRANSACTION_MUTANTS"], ids=lambda variant: variant.name)
def test_transaction_requires_the_exact_case_and_assertion(variant):
    names = RUNNER["NODE_TRANSACTION_CASES"]
    failures = {case: ["  error: |-", f"    {message}"] for case, message in variant.failures}
    selected, message = variant.failures[0]
    outcome = RUNNER["transaction_outcome"]
    assert outcome(Attempt(0, 1, focused_tap(names, {})), variant) == "survived"
    assert outcome(Attempt(1, 1, focused_tap(names, failures)), variant) == "killed"
    extra_failure = {**failures, names[-1]: failures[selected]}
    assert outcome(Attempt(1, 1, focused_tap(names, extra_failure)), variant) == "error"
    wrong_message = {**failures, selected: ["  error: |-", f"    {message} elsewhere"]}
    assert outcome(Attempt(1, 1, focused_tap(names, wrong_message)), variant) == "error"
    del failures[selected]
    assert outcome(Attempt(1, 1, focused_tap(names, failures)), variant) == "error"


@pytest.mark.parametrize("problem", ["none", "skip", "wrong-case", "wrong-message", "missing"])
def test_python_cursor_requires_exact_case_and_outcome(tmp_path, problem):
    mutant = RUNNER["PY_CURSOR_MUTANTS"][2]
    response_case, = mutant.failures
    suite = ElementTree.Element("testsuite")
    for name in RUNNER["PY_CURSOR_CASES"]:
        if problem == "missing" and name.endswith("[cursor-opaque-punctuation]"):
            continue
        case = ElementTree.SubElement(suite, "testcase", name=name)
        if name == response_case:
            message = "Failed: cursor-surrogate (sync): unexpected cursor response outcome"
            if problem == "wrong-message":
                message = "unexpected network error"
            ElementTree.SubElement(case, "failure", message=message)
        if name.endswith("[cursor-nul]") and problem == "skip":
            ElementTree.SubElement(case, "skipped")
        if name.endswith("[cursor-nul]") and problem == "wrong-case":
            ElementTree.SubElement(case, "failure", message="unexpected network error")
    report = tmp_path / "cursor.xml"
    ElementTree.ElementTree(suite).write(report)
    assert RUNNER["python_cursor_outcome"](Attempt(1, 1, ""), mutant, report) == ("killed" if problem == "none" else "error")


def test_pristine_emitted_files_are_restored_after_interruption(tmp_path):
    emitted = tmp_path / "fixture.js"
    outputs = [emitted, emitted.with_suffix(".js.map"), emitted.with_suffix(".d.ts")]
    for target in outputs:
        target.write_text(target.name)
    with pytest.raises(KeyboardInterrupt), RUNNER["preserve_emitted"](emitted):
        for target in outputs:
            target.write_text("mutated")
        raise KeyboardInterrupt
    assert [target.read_text() for target in outputs] == [target.name for target in outputs]


def test_lock_timeout_fallback_restores_source_and_emitted_files(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    source, emitted = RUNNER["TS_APP"], RUNNER["TS_APP_EMITTED"]
    source.parent.mkdir(parents=True)
    emitted.parent.mkdir(parents=True)
    original = 'error.code === "55P03" || checkCode();\n'
    source.write_text(original)
    outputs = (emitted, emitted.with_suffix(".js.map"), emitted.with_suffix(".d.ts"))
    for output in outputs:
        output.write_text(output.name)

    with pytest.raises(KeyboardInterrupt), RUNNER["mutate_lock_timeout_fallback"](TS) as companion:
        assert companion[0] == emitted
        assert source.read_text() == "checkCode();\n"
        for output in outputs:
            output.write_text("mutated")
        raise KeyboardInterrupt
    assert source.read_text() == original
    assert [output.read_text() for output in outputs] == [output.name for output in outputs]

    with RUNNER["mutate_lock_timeout_fallback"](RUNNER["TS_MUTANTS"][1]) as companion:
        assert companion is None
        assert source.read_text() == original


def test_failed_source_restoration_stops_the_next_scope(tmp_path, monkeypatch):
    source = tmp_path / "fixture.py"
    source.write_text("alpha\n")
    variant = RUNNER["Variant"]("id", "alpha", "beta", ("fixed",))
    original_write = Path.write_bytes

    def refuse(path, data):
        if path == source:
            raise OSError("Cannot restore the fixture")
        return original_write(path, data)

    monkeypatch.setattr(Path, "write_bytes", refuse)
    scopes = {
        "current": lambda: RUNNER["measure_targets"](
            source, [variant], {1: 1}, lambda _: (Attempt(1, 1, ""), "killed"), {}, "current"),
        "next": lambda: pytest.fail("A contaminated source must not run in another scope"),
    }
    with pytest.raises(RUNNER["FixtureCleanupError"], match="source could not be restored"):
        RUNNER["run_scopes"](scopes)


def test_focused_tap_rejects_diagnostic_and_count_mismatches():
    names = RUNNER["NODE_FOCUS_CASES"]
    mutant = RUNNER["FOCUS_MUTANTS"][0]
    output = focused_tap(names, {names[0]: [f"  error: '{mutant.failures[0]}'"]})
    for altered in (output.replace("ERR_ASSERTION", "ERR_TEST_FAILURE"), output.replace("# fail 1", "# fail 0")):
        assert RUNNER["focus_outcome"](Attempt(1, 1, altered), mutant) == "error"
    assert RUNNER["tap_actual_items"]("  expected: []\n") == []
    timeout = Attempt(1, 1, "  failureType: 'testTimeoutFailure'\n")
    assert RUNNER["typescript_cursor_outcome"](timeout, RUNNER["TS_CURSOR_MUTANTS"][0]) == "timeout"


def test_failed_emitted_restoration_stops_the_scope(tmp_path, monkeypatch):
    emitted = tmp_path / "fixture.js"
    for target in (emitted, emitted.with_suffix(".js.map"), emitted.with_suffix(".d.ts")):
        target.write_text(target.name)
    original_write = Path.write_bytes

    def refuse(path, data):
        if path == emitted:
            raise OSError("Cannot restore the compiled target")
        return original_write(path, data)

    monkeypatch.setattr(Path, "write_bytes", refuse)
    with pytest.raises(RUNNER["FixtureCleanupError"], match="output could not be restored"):
        with RUNNER["preserve_emitted"](emitted):
            emitted.write_text("mutated")


@pytest.mark.parametrize("scope", ["guarded", "focused"])
def test_identical_emitted_target_is_a_tool_error(tmp_path, monkeypatch, capsys, scope):
    module = "readiness" if scope == "guarded" else "fixture"
    source = tmp_path / "src" / f"{module}.ts"
    emitted = tmp_path / "dist" / f"{module}.js"
    for directory in (source.parent, emitted.parent):
        directory.mkdir()
    source.write_text(TS.original + "  }\n" if scope == "guarded" else "alpha\n")
    for output in (emitted, emitted.with_suffix(".js.map"), emitted.with_suffix(".d.ts")):
        output.write_text(output.name)
    monkeypatch.setitem(GLOBALS, "compile_typescript", lambda _: None)
    monkeypatch.setattr(RUNNER["runpy"], "run_path", lambda _: {
        "read_node_lcov": lambda *_args, **_kwargs: {
            source.as_posix(): ({}, {1: 1}, {(1, 4, 0): 1, (2, 5, 0): 1, (2, 8, 0): 0}),
        },
    })
    if scope == "guarded":
        fallback_source = source.with_name("app.ts")
        fallback_source.write_text('error.code === "55P03" || checkCode();\n')
        fallback_emitted = emitted.with_name("app.js")
        for output in (fallback_emitted, fallback_emitted.with_suffix(".js.map"), fallback_emitted.with_suffix(".d.ts")):
            output.write_text(output.name)
        monkeypatch.setitem(GLOBALS, "TS_AVAILABILITY", source)
        monkeypatch.setitem(GLOBALS, "TS_AVAILABILITY_EMITTED", emitted)
        monkeypatch.setitem(GLOBALS, "TS_APP", fallback_source)
        monkeypatch.setitem(GLOBALS, "TS_APP_EMITTED", fallback_emitted)
        monkeypatch.setitem(GLOBALS, "run_service", lambda *_: Attempt(0, 1, tap(passed=True)))
        assert not RUNNER["measure_guarded_write"](tmp_path, "/fixture.sock")
        selects = len(RUNNER["TS_MUTANTS"])
    else:
        names = RUNNER["NODE_FOCUS_CASES"]

        def run(command, _timeout):
            prefix = "--test-name-pattern="
            pattern = next(argument.removeprefix(prefix) for argument in command if argument.startswith(prefix))
            assert re.match(pattern, names[0])
            assert not re.match(pattern, names[0] + " with an extra suffix")
            return Attempt(0, 1, focused_tap(names, {}))

        monkeypatch.setitem(GLOBALS, "execute", run)
        variant = RUNNER["Variant"]("id", "alpha", "beta", ("fixed",))
        assert not RUNNER["measure_focused_typescript"](
            tmp_path, "focused", source, "fixture.test.mjs", [variant], names, RUNNER["focus_outcome"])
        selects = 1
    result = json.loads(capsys.readouterr().out.removeprefix("Mutation result "))
    assert result["counts"]["error"] == selects and result["counts"]["killed"] == 0
    assert all("did not change the compiled" in row["reason"] for row in result["mutants"])


def test_cli_stops_all_scopes_after_unverified_cleanup(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("sys.argv", ["mutation.py", "all", str(tmp_path), "/fixture.sock"])
    (tmp_path / "changed-source.json").write_text(json.dumps({"candidate": "a" * 40, "tree": "b" * 40}))
    monkeypatch.setattr(RUNNER["signal"], "signal", lambda *_: None)

    def fail(*_args):
        raise RUNNER["FixtureCleanupError"]("Fixed cleanup diagnostic.")

    monkeypatch.setitem(GLOBALS, "measure_typescript", fail)
    monkeypatch.setitem(GLOBALS, "measure_python", lambda *_: pytest.fail("An unsafe cleanup must stop other scopes"))
    assert RUNNER["main"]() == 1
    assert capsys.readouterr().err == "Mutation fixture cleanup: Fixed cleanup diagnostic.\n"
