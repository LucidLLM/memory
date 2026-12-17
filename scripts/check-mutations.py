"""Run bounded guarded-write, wire and focus mutations in an isolated source copy."""

import argparse
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import signal
import subprocess
import sys
import time
from xml.etree import ElementTree


TS_AVAILABILITY = Path("packages/server/src/readiness.ts")
TS_AVAILABILITY_EMITTED = Path("packages/server/dist/readiness.js")
TS_APP = Path("packages/server/src/app.ts")
TS_APP_EMITTED = Path("packages/server/dist/app.js")
PYTHON = Path("packages/python/src/lucidllm_memory/wire.py")
TS_CURSOR = Path("packages/contracts/src/schema.ts")
FOCUS = Path("demo/frontend/src/focus.ts")
TRANSACTION = Path("packages/server/src/database.ts")
PYTHON_EXECUTABLE = Path("packages/python/.venv/bin/python").absolute()
CASE = "test_response_correlation_and_read_retryability"
PY_CASES = {
    "get-503-unavailable", "search-503-unavailable", "evidence-503-unavailable", "preview-withdrawal-503",
    "apply-withdrawal-503", "apply-withdrawal-stale",
    "filtered-coverage-503-unavailable", "add-503-unavailable", "update-503-unavailable",
    "read-500-unavailable", "read-503-other-code", "mismatched-error-id", "invalid-error-id", "invalid-success-id",
}
OUTCOMES = ("killed", "survived", "uncovered", "equivalent", "timeout", "error")
CHECKPOINTS = {f"# Mutation checkpoint {code} guarded write" for code in ("55P02", "55P03")}
READ_ONLY_OBSERVATION = "# Read-only fixture observed: PostgreSQL read-only transactions with all required runtime grants."
READINESS_CHECKPOINT = "# Readiness verified: read-only PostgreSQL stayed unavailable with write grants and recovered one linked receipt after reconnection."
LABEL = "com.lucidllm.memory.phase1a"
NODE_UNICODE_CASES = (
    "Unicode request cases agree with the runtime contract and preserve transport values",
    "Unicode cursor responses validate and preserve exact opaque values",
    "Unicode error responses enforce code and message boundaries without echoing messages",
)
NODE_FOCUS_CASES = ("dashboard focus transfers only within the requested scope",)
NODE_COMMIT_CASES = (
    "transaction returns the acknowledged COMMIT outcome and discards a connection that emits an error",
    "transaction preserves a rejected COMMIT error and discards a connection that emits an error",
)
NODE_REPEATED_CONNECTION_ERRORS = "transaction handles repeated connection errors while checked out"
NODE_RESTORE_LISTENERS = "Checkout restores the original listeners"
NODE_TRANSACTION_CASES = (
    "transaction commits and detaches only its listener",
    *NODE_COMMIT_CASES,
    NODE_REPEATED_CONNECTION_ERRORS,
    "transaction reuses a client after rolling back an ordinary failure",
    "transaction discards a client when rollback fails",
)
PY_CURSOR_FILE = "packages/python/tests/test_unicode.py"
PY_REQUEST = "test_unicode_request_matrix"
PY_RESPONSE = "test_unicode_cursor_response_matrix"
CURSOR_NUL = "cursor-nul"
CURSOR_SURROGATE = "cursor-surrogate"
CURSOR_VALID = "cursor-opaque-punctuation"
PY_CURSOR_CASES = {
    f"{PY_REQUEST}[{CURSOR_NUL}]": r"Failed: cursor-nul \(sync\): expected validation or exact wire value, saw 1 dispatches$",
    f"{PY_REQUEST}[{CURSOR_SURROGATE}]": None,
    f"{PY_REQUEST}[{CURSOR_VALID}]": None,
    f"{PY_RESPONSE}[{CURSOR_NUL}]": r"Failed: cursor-nul \(sync\): unexpected cursor response outcome$",
    f"{PY_RESPONSE}[{CURSOR_SURROGATE}]": r"Failed: cursor-surrogate \(sync\): unexpected cursor response outcome$",
    f"{PY_RESPONSE}[{CURSOR_VALID}]": None,
}


@dataclass(frozen=True)
class Variant:
    name: str
    original: str
    replacement: str
    failures: tuple
    status_pair: tuple = ()


TS_REVERT_LOCK_TIMEOUT = Variant(
    "revert-lock-timeout", '    if (error.code === "55P03") return "unavailable";\n', "", ("55P03",), (500, 503),
)
TS_MUTANTS = (
    TS_REVERT_LOCK_TIMEOUT,
    Variant("broaden-lock-class", 'error.code === "55P03"', 'error.code.startsWith("55P")', ("55P02",), (503, 500)),
)
READINESS_MUTANTS = (
    Variant("ignore-read-only-postgres", "current_setting('transaction_read_only') = 'off' AND ", "",
            ("read-only PostgreSQL sessions must report unavailable",), (200, 503)),
)
COMMIT_DISCARD_FAILURES = tuple((case, "A connection error at COMMIT discards the checkout") for case in NODE_COMMIT_CASES)
REPEATED_CONNECTION_FAILURE = (NODE_REPEATED_CONNECTION_ERRORS, "Active checkout handles repeated connection errors")
TRANSACTION_MUTANTS = (
    Variant("omit-checkout-error-handler", '  client.on("error", markConnectionLost);', "",
            (*COMMIT_DISCARD_FAILURES, REPEATED_CONNECTION_FAILURE)),
    Variant("handle-only-first-checkout-error", '  client.on("error", markConnectionLost);',
            '  client.once("error", markConnectionLost);',
            (REPEATED_CONNECTION_FAILURE,)),
    Variant("retain-checkout-error-handler", '    client.off("error", markConnectionLost);', "",
            tuple((case, NODE_RESTORE_LISTENERS) for case in NODE_TRANSACTION_CASES[:3])),
    Variant("detach-checkout-error-handler-before-commit", '    await client.query("COMMIT");',
            '    client.off("error", markConnectionLost);\n    await client.query("COMMIT");',
            COMMIT_DISCARD_FAILURES),
)
PY_READ_PATHS = ('self.path in (\n'
                 '            _ROOT + "/search", _ROOT + "/evidence/lookup", _ROOT + "/semantic-index/coverage",\n'
                 '            _WITHDRAWAL_PATH + "/preview", _ASSISTANT_RESOLVE,\n'
                 '        )')
PY_MUTANTS = (
    Variant("trust-uncorrelated-header", "request_id if _UUID.fullmatch(request_id) else None", "request_id",
            ("invalid-error-id", "invalid-success-id")),
    Variant("ignore-request-id-mismatch", ' and body.get("request_id") == correlation', "", ("mismatched-error-id",)),
    Variant("omit-search-retry", PY_READ_PATHS, PY_READ_PATHS.replace('_ROOT + "/search", ', ""),
            ("search-503-unavailable",)),
    Variant("omit-evidence-lookup-retry", PY_READ_PATHS, PY_READ_PATHS.replace('_ROOT + "/evidence/lookup", ', ""),
            ("evidence-503-unavailable",)),
    Variant("omit-filtered-coverage-retry", PY_READ_PATHS, PY_READ_PATHS.replace('_ROOT + "/semantic-index/coverage",', ""),
            ("filtered-coverage-503-unavailable",)),
    Variant("retry-writes", "retryable=read and status", "retryable=status",
            ("add-503-unavailable", "update-503-unavailable", "apply-withdrawal-503")),
    Variant("ignore-retry-status", 'read and status == 503 and code == "unavailable"',
            'read and code == "unavailable"', ("read-500-unavailable",)),
    Variant("ignore-retry-error-code", 'read and status == 503 and code == "unavailable"',
            "read and status == 503", ("read-503-other-code",)),
)
TS_CURSOR_ANCHOR = "const cursor = z.string().min(1).max(1_024).refine(storageString);"
TS_CURSOR_MUTANTS = (
    Variant("remove-all-cursor-character-checks", TS_CURSOR_ANCHOR, "const cursor = z.string().min(1).max(1_024);",
            (CURSOR_NUL, CURSOR_SURROGATE)),
    Variant("omit-nul-cursor-check", TS_CURSOR_ANCHOR,
            "const cursor = z.string().min(1).max(1_024).refine((value) => value.isWellFormed());", (CURSOR_NUL,)),
    Variant("omit-scalar-cursor-check", TS_CURSOR_ANCHOR,
            'const cursor = z.string().min(1).max(1_024).refine((value) => !value.includes("\\0"));', (CURSOR_SURROGATE,)),
)
PY_CURSOR_TAIL = "    return value\n\n\ndef _page"
PY_CURSOR_ANCHOR = "    _encoded(value)\n" + PY_CURSOR_TAIL
PY_CURSOR_MUTANTS = (
    Variant("remove-all-cursor-character-checks", PY_CURSOR_ANCHOR, PY_CURSOR_TAIL,
            (f"{PY_REQUEST}[{CURSOR_NUL}]", f"{PY_RESPONSE}[{CURSOR_NUL}]", f"{PY_RESPONSE}[{CURSOR_SURROGATE}]")),
    Variant("omit-nul-cursor-check", PY_CURSOR_ANCHOR, '    value.encode("utf-8")\n' + PY_CURSOR_TAIL,
            (f"{PY_REQUEST}[{CURSOR_NUL}]", f"{PY_RESPONSE}[{CURSOR_NUL}]")),
    Variant("omit-scalar-cursor-check", PY_CURSOR_ANCHOR, '    _require("\\0" not in value)\n' + PY_CURSOR_TAIL,
            (f"{PY_RESPONSE}[{CURSOR_SURROGATE}]",)),
)
FOCUS_MUTANTS = (
    Variant("steal-outside-focus", "(within && !within.contains(within.ownerDocument.activeElement))", "false",
            ("An outside owner keeps focus",)),
    Variant("treat-absent-owner-as-unscoped", "within === null || ", "", ("A missing owner keeps focus",)),
    Variant("invert-inside-check", "!within.contains", "within.contains", ("An inside owner transfers focus",)),
    Variant("require-destination", "control?.focus()", "control!.focus()",
            ("Got unwanted exception: A missing destination is a safe no-op",)),
    Variant("omit-direct-focus", "control?.focus()", "if (within !== undefined) control?.focus()",
            ("An unscoped call transfers focus",)),
    Variant("omit-focus-transfer", "control?.focus()", "void control", ("An inside owner transfers focus",)),
)


class MutationError(RuntimeError):
    pass


class MutationTimeout(MutationError):
    pass


class FixtureCleanupError(MutationError):
    pass


@dataclass(frozen=True)
class Attempt:
    exit_code: int
    elapsed_ms: int
    output: str
    timed_out: bool = False
    orphaned: bool = False


def group_signal(process, number):
    try:
        os.killpg(process.pid, number)
        return True
    except ProcessLookupError:
        return False


def terminate_group(process):
    group_signal(process, signal.SIGTERM)
    try:
        process.communicate(timeout=3)
    except subprocess.TimeoutExpired:
        pass
    group_signal(process, signal.SIGKILL)
    try:
        process.communicate(timeout=5)
    except subprocess.TimeoutExpired as error:
        raise FixtureCleanupError("The test process group did not release its output after termination.") from error
    deadline = time.monotonic() + 1
    while group_signal(process, 0):
        if time.monotonic() >= deadline:
            raise FixtureCleanupError("The test process group remained after termination.")
        time.sleep(0.025)


def execute(command, timeout, *, extra=None):
    start = time.monotonic()
    environment = dict(os.environ, **(extra or {}))
    process = subprocess.Popen(
        command, env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, text=True, errors="replace", start_new_session=True,
    )
    try:
        try:
            output, _ = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            terminate_group(process)
            return Attempt(process.returncode, round((time.monotonic() - start) * 1000), "", timed_out=True)
        except BaseException:
            terminate_group(process)
            raise
        orphaned = group_signal(process, 0)
        if orphaned:
            terminate_group(process)
        return Attempt(process.returncode, round((time.monotonic() - start) * 1000), output, orphaned=orphaned)
    finally:
        if process.stdout is not None:
            process.stdout.close()


def checked(command, timeout, stage):
    result = execute(command, timeout)
    if result.timed_out:
        raise MutationTimeout(stage + " timed out before tests.")
    if result.exit_code or result.orphaned:
        code = re.search(r"^npm error code ([A-Z0-9_]+)$", result.output, re.M)
        diagnostic = f" ({code[1]})" if code else ""
        raise MutationError(f"{stage} failed before tests with exit {result.exit_code}{diagnostic}.")
    return result.output.strip()


def node_counters(output, case_count=1):
    expected = ("tests", "pass", "fail", "cancelled", "skipped", "todo")
    values = {}
    for field in expected:
        observations = re.findall(rf"^# {field} (\d+)$", output, re.M)
        if len(observations) != 1:
            return None
        values[field] = int(observations[0])
    if values["tests"] != case_count or any(values[field] for field in ("cancelled", "skipped", "todo")):
        return None
    return values


def native_service_timeout(attempt):
    return bool(re.search(r"^  failureType: 'testTimeoutFailure'$", attempt.output, re.M))


def service_outcome(attempt, label, status_pair, checkpoints):
    if native_service_timeout(attempt):
        return "timeout"
    counts = node_counters(attempt.output)
    if not counts:
        return "error"
    if attempt.exit_code == 0 and counts["pass"] == 1 and counts["fail"] == 0:
        return "survived" if checkpoints <= set(attempt.output.splitlines()) else "error"
    actual, expected = status_pair
    if (attempt.exit_code == 1 and counts["fail"] == 1 and counts["pass"] == 0 and
            len(re.findall(r"^not ok \d+ - ", attempt.output, re.M)) == 1 and
            f"  code: 'ERR_ASSERTION'" in attempt.output and
            re.search(rf"^    {re.escape(label)}$", attempt.output, re.M) and
            re.search(rf"^  actual: {actual}$", attempt.output, re.M) and
            re.search(rf"^  expected: {expected}$", attempt.output, re.M)):
        return "killed"
    return "error"


def node_outcome(attempt, variant):
    return service_outcome(attempt, f"Mutation proof {variant.failures[0]} guarded write",
                           variant.status_pair, CHECKPOINTS)


def readiness_outcome(attempt, variant):
    verdict = service_outcome(attempt, variant.failures[0], variant.status_pair, {READINESS_CHECKPOINT})
    if verdict in {"survived", "killed"}:
        lines = attempt.output.splitlines()
        if lines.count(READ_ONLY_OBSERVATION) != 1 or lines.count(READINESS_CHECKPOINT) != int(verdict == "survived"):
            return "error"
    return verdict


def focused_node_failures(attempt, names):
    counts = node_counters(attempt.output, len(names))
    cases = list(re.finditer(r"^(ok|not ok) (\d+) - (.+)$", attempt.output, re.M))
    expected = [(str(index), name) for index, name in enumerate(names, 1)]
    if not counts or [case.groups()[1:] for case in cases] != expected:
        return None
    failed = {}
    for index, case in enumerate(cases):
        if case[1] == "not ok":
            end = cases[index + 1].start() if index + 1 < len(cases) else len(attempt.output)
            detail = attempt.output[case.end():end]
            if not re.search(r"^  code: 'ERR_ASSERTION'$", detail, re.M):
                return None
            failed[case[3]] = detail
    if counts["fail"] != len(failed) or counts["pass"] != len(names) - len(failed):
        return None
    if attempt.exit_code != int(bool(failed)):
        return None
    return failed


def tap_actual_items(detail):
    actual = re.search(r"^  actual:\n((?:    [^\n]+\n)+)", detail, re.M)
    if not actual:
        return []
    rows = [re.fullmatch(r"    (\d+): '([^']+)'", line) for line in actual[1].splitlines()]
    if any(row is None or row[1] != str(index) for index, row in enumerate(rows)):
        return []
    return [row[2] for row in rows]


def typescript_cursor_outcome(attempt, variant):
    if native_service_timeout(attempt):
        return "timeout"
    failures = focused_node_failures(attempt, NODE_UNICODE_CASES)
    if failures == {}:
        return "survived"
    request, response = NODE_UNICODE_CASES[:2]
    expected = [f"{case}: {message}" for case in variant.failures
                for message in ("runtime contract result", "unexpected dispatch or value")]
    if (failures and failures.keys() == {request, response} and tap_actual_items(failures[request]) == expected and
            tap_actual_items(failures[response]) == list(variant.failures)):
        return "killed"
    return "error"


def named_node_outcome(attempt, names, assertions):
    if native_service_timeout(attempt):
        return "timeout"
    failures = focused_node_failures(attempt, names)
    if failures == {}:
        return "survived"
    if failures and failures.keys() == dict(assertions).keys() and all(
        re.search(rf"^  error: (?:'{re.escape(assertion)}'|\|-\n    {re.escape(assertion)})$", failures[case], re.M)
        for case, assertion in assertions
    ):
        return "killed"
    return "error"


def focus_outcome(attempt, variant):
    return named_node_outcome(attempt, NODE_FOCUS_CASES, ((NODE_FOCUS_CASES[0], variant.failures[0]),))


def transaction_outcome(attempt, variant):
    return named_node_outcome(attempt, NODE_TRANSACTION_CASES, variant.failures)


def junit_outcome(attempt, report, expected, expected_failures):
    try:
        cases = list(ElementTree.parse(report).iter("testcase"))
    except (OSError, ElementTree.ParseError):
        return "error"
    names = [case.get("name") for case in cases]
    if set(names) != expected.keys() or len(names) != len(expected):
        return "error"
    failed = set()
    for case in cases:
        if case.find("error") is not None or case.find("skipped") is not None:
            return "error"
        failures = case.findall("failure")
        if failures:
            name = case.get("name")
            pattern = expected[name]
            if len(failures) != 1 or pattern is None or not re.match(pattern, failures[0].get("message", "")):
                return "error"
            failed.add(name)
    if attempt.exit_code == 0 and not failed:
        return "survived"
    if attempt.exit_code == 1 and failed and failed == expected_failures:
        return "killed"
    return "error"


def python_outcome(attempt, variant, report):
    expected = {f"{CASE}[{case}]": re.escape(f"AssertionError: Wire response [{case}]") for case in PY_CASES}
    return junit_outcome(attempt, report, expected, {f"{CASE}[{case}]" for case in variant.failures})


def python_cursor_outcome(attempt, variant, report):
    return junit_outcome(attempt, report, PY_CURSOR_CASES, set(variant.failures))


def classify(attempt, observed, hits, *, cleaned=True):
    if not cleaned or attempt.orphaned:
        return "error"
    if attempt.timed_out or observed == "timeout":
        return "timeout"
    if hits is None or (hits == 0 and observed == "killed"):
        return "error"
    if hits == 0 and observed == "survived":
        return "uncovered"
    return observed


def summarize(rows):
    counts = dict.fromkeys(OUTCOMES, 0)
    for row in rows:
        counts[row["outcome"]] += 1
    denominator = counts["killed"] + counts["survived"] + counts["uncovered"]
    rate = {"killed": counts["killed"], "eligible": denominator}
    passed = (denominator > 0 and counts["killed"] * 10 >= denominator * 9 and
              not any(counts[name] for name in ("timeout", "error", "survived")))
    return counts, rate, passed


def docker_command(socket, *arguments):
    return checked(["docker", "--host=unix://" + socket, *arguments], 30, "Owned Docker fixture command")


def owned_container(socket, name):
    output = docker_command(socket, "ps", "-aq", "--no-trunc", "--filter", f"label={LABEL}={name}")
    if not output:
        return None
    if not re.fullmatch(r"[0-9a-f]{64}", output):
        raise MutationError("Mutation fixture ownership is ambiguous.")
    shape = '{{.Name}} {{index .Config.Labels "' + LABEL + '"}}'
    if docker_command(socket, "inspect", "--format", shape, output) != f"/{name} {name}":
        raise MutationError("Mutation fixture name and label disagree.")
    return output


def run_service(socket, arguments):
    if socket not in {"/var/run/docker.sock", f"/run/user/{os.getuid()}/docker.sock"}:
        raise MutationError("Use the local Docker Unix socket for the mutation fixture.")
    owner = secrets.token_hex(16)
    name = "lucid_phase1a_" + owner
    if owned_container(socket, name):
        raise MutationError("A mutation fixture name was already in use.")
    removed_after_test = False
    try:
        result = execute(
            ["node", *arguments,
             "--test-name-pattern=^compiled service and migration commands use a real isolated PostgreSQL 16 database$",
             "tests/integration/service.test.mjs"], 300,
            extra={"LUCID_TEST_DOCKER_SOCKET": socket, "LUCID_MUTATION_DATABASE_OWNER": owner},
        )
    finally:
        try:
            owned = owned_container(socket, name)
            if owned:
                docker_command(socket, "rm", "--force", "--volumes", owned)
                if owned_container(socket, name):
                    raise FixtureCleanupError("A mutation PostgreSQL fixture survived cleanup.")
                removed_after_test = True
        except (MutationError, OSError, subprocess.SubprocessError) as failure:
            raise FixtureCleanupError("Mutation PostgreSQL fixture cleanup could not be verified.") from failure
    if removed_after_test and not (result.timed_out or result.orphaned or native_service_timeout(result)):
        raise MutationError("The service suite left a fixture for the emergency cleanup.")
    return result


def run_python(artifacts, name, report, tests, *extra_args):
    prefix = artifacts / ("pycache-" + name)
    return execute([
        str(PYTHON_EXECUTABLE), "-B", "-X", f"pycache_prefix={prefix}",
        "-m", "pytest", "-c", "packages/python/pyproject.toml",
        *tests, f"--junitxml={report}", *extra_args,
    ], 45, extra={"COVERAGE_FILE": str(artifacts / f"coverage-{name}.data")})


def require_pristine(attempt, observed):
    if attempt.timed_out or observed == "timeout":
        raise MutationTimeout("The pristine suite timed out.")
    if attempt.orphaned or observed != "survived":
        raise MutationError("The pristine suite did not execute and pass every selected check.")


def measure_targets(source, variants, hits, run, pristine, scope):
    original_bytes = source.read_bytes()
    original = original_bytes.decode("utf-8")
    rows = []
    cleanup_failure = None
    for variant in variants:
        row = {"id": variant.name, "source": source.as_posix(), "checks": variant.failures}
        attempt = None
        started = time.monotonic()
        try:
            if original.count(variant.original) != 1:
                raise MutationError("The exact mutation anchor is absent or ambiguous.")
            row["line"] = original[:original.index(variant.original)].count("\n") + 1
            row["pristine_hits"] = hits.get(row["line"])
            source.write_text(original.replace(variant.original, variant.replacement), encoding="utf-8")
            attempt, observed = run(variant)
            outcome = classify(attempt, observed, row["pristine_hits"])
        except FixtureCleanupError as failure:
            outcome = "error"
            row["reason"] = str(failure)
            cleanup_failure = failure
        except MutationTimeout as failure:
            outcome = "timeout"
            row["reason"] = str(failure)
        except (OSError, SyntaxError, MutationError, subprocess.SubprocessError) as failure:
            outcome = "error"
            row["reason"] = str(failure) if isinstance(failure, MutationError) else type(failure).__name__
        finally:
            try:
                source.write_bytes(original_bytes)
            except OSError as failure:
                raise FixtureCleanupError("The pristine mutation source could not be restored.") from failure
        row["elapsed_ms"] = round((time.monotonic() - started) * 1000)
        if attempt is not None:
            row.update(exit=attempt.exit_code, test_elapsed_ms=attempt.elapsed_ms)
        row["outcome"] = outcome
        rows.append(row)
        if cleanup_failure:
            break
    counts, rate, passed = summarize(rows)
    print("Mutation result " + json.dumps({
        "format": 1, "scope": scope, "pristine": pristine, "mutants": rows, "counts": counts,
        "verified_kill_rate": rate, "passed": passed,
        "not_run": [variant.name for variant in variants[len(rows):]],
    }, sort_keys=True))
    if cleanup_failure:
        raise cleanup_failure
    return passed


def compile_typescript(project):
    checked(["node", "node_modules/typescript/bin/tsc", "-p", str(project / "tsconfig.json"), "--sourceMap"],
            120, "TypeScript rebuild")


@contextmanager
def preserve_emitted(emitted):
    outputs = {path: path.read_bytes() for path in (emitted, emitted.with_suffix(".js.map"), emitted.with_suffix(".d.ts"))}
    try:
        yield hashlib.sha256(outputs[emitted]).digest()
    finally:
        try:
            for path, data in outputs.items():
                path.write_bytes(data)
        except OSError as failure:
            raise FixtureCleanupError("The pristine TypeScript output could not be restored.") from failure


@contextmanager
def mutate_lock_timeout_fallback(variant):
    if variant != TS_REVERT_LOCK_TIMEOUT:
        yield None
        return
    # A timeout unclassified by the standalone gate reaches the compatibility fallback.
    original_bytes = TS_APP.read_bytes()
    original = original_bytes.decode("utf-8")
    anchor = 'error.code === "55P03" || '
    if original.count(anchor) != 1:
        raise MutationError("The exact fallback mutation anchor is absent or ambiguous.")
    with preserve_emitted(TS_APP_EMITTED) as pristine_bytes:
        try:
            TS_APP.write_text(original.replace(anchor, ""), encoding="utf-8")
            yield TS_APP_EMITTED, pristine_bytes
        finally:
            try:
                TS_APP.write_bytes(original_bytes)
            except OSError as failure:
                raise FixtureCleanupError("The pristine TypeScript fallback source could not be restored.") from failure


def guarded_write_branch_hits(source, branches):
    original = source.read_text(encoding="utf-8")
    anchor = original[:original.index(TS_REVERT_LOCK_TIMEOUT.original)].count("\n") + 1
    matching = [(block, branch, count) for (line, block, branch), count in branches.items() if line == anchor]
    if len(matching) != 1:
        raise MutationError("The pristine service report does not identify the selected lock-timeout branch.")
    block, branch, taken = matching[0]
    # Node maps the untaken branch range to the closing brace on the next source
    # line. Select its adjacent native block, since other ranges can start there.
    fallthrough = branches.get((anchor + 1, block + 1, branch), 0)
    if not taken or not fallthrough:
        raise MutationError("The pristine service report does not exercise both selected branch ranges.")
    return [taken, fallthrough]


def measure_live_typescript(artifacts, socket, scope, source, emitted, variants, witness, *,
                            branch_proof=None, companion_mutation=None):
    project = source.parents[1]
    compile_typescript(project)
    report = artifacts / f"{scope}.lcov"
    baseline = run_service(socket, [
        "--enable-source-maps", "--test", "--experimental-test-coverage",
        f"--test-coverage-include={emitted}", f"--test-coverage-include={source}",
        "--test-reporter=tap", "--test-reporter-destination=stdout",
        "--test-reporter=lcov", f"--test-reporter-destination={report}",
    ])
    require_pristine(baseline, witness(baseline, variants[0]))
    parser = runpy.run_path("scripts/check-package-coverage.py")["read_node_lcov"]
    _, lines, branches = parser(report, source_mapped=True)[source.as_posix()]
    pristine = {"elapsed_ms": baseline.elapsed_ms, "tests": 1}
    if branch_proof is not None:
        pristine["branch_hits"] = branch_proof(source, branches)

    def run(variant):
        companion_context = companion_mutation(variant) if companion_mutation else nullcontext()
        with preserve_emitted(emitted) as pristine_bytes, companion_context as companion:
            compile_typescript(project)
            if hashlib.sha256(emitted.read_bytes()).digest() == pristine_bytes:
                raise MutationError("The mutant did not change the compiled service.")
            if companion:
                companion_emitted, companion_digest = companion
                if hashlib.sha256(companion_emitted.read_bytes()).digest() == companion_digest:
                    raise MutationError("The mutant did not change the compiled service fallback.")
            attempt = run_service(socket, ["--test", "--test-reporter=tap"])
            return attempt, witness(attempt, variant)

    return measure_targets(source, variants, lines, run, pristine, scope)


def measure_guarded_write(artifacts, socket):
    return measure_live_typescript(artifacts, socket, "typescript-guarded-write",
                                   TS_AVAILABILITY, TS_AVAILABILITY_EMITTED, TS_MUTANTS, node_outcome,
                                   branch_proof=guarded_write_branch_hits,
                                   companion_mutation=mutate_lock_timeout_fallback)


def measure_focused_typescript(artifacts, scope, source, test_file, variants, names, witness):
    project = source.parents[1]
    emitted = project / "dist" / source.with_suffix(".js").name
    compile_typescript(project)
    report = artifacts / f"{scope}.lcov"
    case_pattern = "|".join(re.escape(name) for name in names)
    command = ["node", "--test", "--test-isolation=none", f"--test-name-pattern=^(?:{case_pattern})$"]
    baseline = execute([*command, "--enable-source-maps", "--experimental-test-coverage",
                        f"--test-coverage-include={emitted}", f"--test-coverage-include={source}",
                        "--test-reporter=tap", "--test-reporter-destination=stdout",
                        "--test-reporter=lcov", f"--test-reporter-destination={report}", test_file], 45)
    require_pristine(baseline, witness(baseline, variants[0]))
    parser = runpy.run_path("scripts/check-package-coverage.py")["read_node_lcov"]
    _, hits, _ = parser(report, source_mapped=True)[source.as_posix()]

    def run(variant):
        with preserve_emitted(emitted) as pristine_bytes:
            compile_typescript(project)
            if hashlib.sha256(emitted.read_bytes()).digest() == pristine_bytes:
                raise MutationError("The mutant did not change the compiled target.")
            attempt = execute([*command, "--test-reporter=tap", test_file], 45)
            return attempt, witness(attempt, variant)

    return measure_targets(source, variants, hits, run, {
        "elapsed_ms": baseline.elapsed_ms, "tests": len(names),
    }, scope)


def measure_typescript(artifacts, socket):
    checked(["npm", "ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"], 120, "Locked npm install")
    checked(["npm", "run", "build"], 150, "Workspace build")
    return run_scopes({
        "typescript-guarded-write": lambda: measure_guarded_write(artifacts, socket),
        "typescript-postgres-writable-readiness": lambda: measure_live_typescript(
            artifacts, socket, "typescript-postgres-writable-readiness", TRANSACTION,
            TRANSACTION.parents[1] / "dist/database.js", READINESS_MUTANTS, readiness_outcome),
        "typescript-transaction-backend-loss": lambda: measure_focused_typescript(
            artifacts, "typescript-transaction-backend-loss", TRANSACTION, "tests/transaction.test.mjs",
            TRANSACTION_MUTANTS, NODE_TRANSACTION_CASES, transaction_outcome),
        "typescript-cursor-storage-characters": lambda: measure_focused_typescript(
            artifacts, "typescript-cursor-storage-characters", TS_CURSOR, "tests/unicode.test.mjs",
            TS_CURSOR_MUTANTS, NODE_UNICODE_CASES, typescript_cursor_outcome),
        "typescript-dashboard-focus": lambda: measure_focused_typescript(
            artifacts, "typescript-dashboard-focus", FOCUS, "tests/dashboard-focus.test.mjs",
            FOCUS_MUTANTS, NODE_FOCUS_CASES, focus_outcome),
    })


def python_line_hits(report):
    native = json.loads(report.read_text(encoding="utf-8"))
    record = native["files"][PYTHON.as_posix()]
    hit, miss = set(record["executed_lines"]), set(record["missing_lines"])
    if (native["meta"]["branch_coverage"] is not True or hit & miss or
            len(hit) != len(record["executed_lines"]) or len(miss) != len(record["missing_lines"]) or
            len(hit) != record["summary"]["covered_lines"] or
            len(hit | miss) != record["summary"]["num_statements"] or
            any(type(line) is not int or line < 1 for line in hit | miss)):
        raise MutationError("The pristine Python coverage counters are incomplete or invalid.")
    return dict.fromkeys(miss, 0) | dict.fromkeys(hit, 1)


def measure_python_scope(artifacts, scope, variants, tests, case_count, witness):
    baseline_xml = artifacts / f"{scope}.xml"
    baseline_json = artifacts / f"{scope}.json"
    baseline = run_python(artifacts, scope, baseline_xml, tests, "--cov=lucidllm_memory", "--cov-branch",
                          "--cov-config=packages/python/pyproject.toml", f"--cov-report=json:{baseline_json}")
    require_pristine(baseline, witness(baseline, variants[0], baseline_xml))
    hits = python_line_hits(baseline_json)

    def run(variant):
        compile(PYTHON.read_text(encoding="utf-8"), PYTHON.as_posix(), "exec")
        identity = f"{scope}-{variant.name}"
        report = artifacts / f"{identity}.xml"
        attempt = run_python(artifacts, identity, report, tests)
        return attempt, witness(attempt, variant, report)

    return measure_targets(PYTHON, variants, hits, run, {
        "elapsed_ms": baseline.elapsed_ms, "tests": case_count,
    }, scope)


def measure_python(artifacts):
    checked(["uv", "sync", "--project", "packages/python", "--python", "3.12", "--locked"], 120, "Locked uv install")
    checked([str(PYTHON_EXECUTABLE), "-B", "-c",
             "from pathlib import Path; from lucidllm_memory import wire; "
             "assert Path(wire.__file__).resolve() == Path('packages/python/src/lucidllm_memory/wire.py').resolve()"],
            20, "Editable Python source check")
    return run_scopes({
        "python-wire-correlation": lambda: measure_python_scope(
            artifacts, "python-wire-correlation", PY_MUTANTS, [f"packages/python/tests/test_sdk.py::{CASE}"],
            len(PY_CASES), python_outcome),
        "python-cursor-storage-characters": lambda: measure_python_scope(
            artifacts, "python-cursor-storage-characters", PY_CURSOR_MUTANTS,
            [f"{PY_CURSOR_FILE}::{name}" for name in PY_CURSOR_CASES], len(PY_CURSOR_CASES), python_cursor_outcome),
    })


def run_scopes(selected):
    success = True
    for name, run in selected.items():
        try:
            passed = run()
        except FixtureCleanupError:
            raise
        except (MutationError, OSError, ValueError, KeyError, subprocess.SubprocessError) as failure:
            reason = str(failure) if isinstance(failure, MutationError) else type(failure).__name__
            print(f"Mutation baseline {name}: {reason}", file=sys.stderr)
            passed = False
        success = passed and success
    return success


def interrupted(_signal, _frame):
    raise KeyboardInterrupt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scope", choices=("all", "typescript", "python"))
    parser.add_argument("artifacts", type=Path)
    parser.add_argument("socket")
    args = parser.parse_args()
    if Path(".git").exists():
        print("Use the mutation verifier to create an isolated source copy.", file=sys.stderr)
        return 2
    signal.signal(signal.SIGTERM, interrupted)
    manifest = json.loads((args.artifacts / "changed-source.json").read_text(encoding="utf-8"))
    print(f"Mutation candidate {manifest['candidate']} tree {manifest['tree']}.")
    scopes = {"typescript": lambda: measure_typescript(args.artifacts, args.socket),
              "python": lambda: measure_python(args.artifacts)}
    selected = scopes if args.scope == "all" else {args.scope: scopes[args.scope]}
    try:
        return 0 if run_scopes(selected) else 1
    except FixtureCleanupError as failure:
        print(f"Mutation fixture cleanup: {failure}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Mutation run interrupted after fixture cleanup.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
