import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { loadConfiguration, runCucumber } from "@cucumber/cucumber/api";

const service = {
  feature: "tests/acceptance/service.feature",
  steps: "tests/acceptance/service-steps.mjs",
  scenarios: 5,
  stepCount: 25,
};
const browser = {
  feature: "tests/acceptance/browser.feature",
  steps: "tests/acceptance/browser-steps.mjs",
  scenarios: 1,
  stepCount: 5,
};
const control = {
  feature: "tests/acceptance/controls/strict.feature",
  steps: "tests/acceptance/controls/strict-steps.mjs",
  scenarios: 1,
  stepCount: 1,
};
const controls = new Map([
  ["undefined", "Gherkin step status UNDEFINED: 1."],
  ["pending", "Gherkin step status PENDING: 1."],
  ["ambiguous", "Gherkin step status AMBIGUOUS: 1."],
  ["empty", "Gherkin scenarios expected 1, started 0, finished 0."],
  ["step-free", "Gherkin selected 0 steps."],
  ["skipped-hook", "A Gherkin fixture hook failed."],
]);
const scopeControls = ["user", "workspace"];

async function run({ feature, steps, scenarios, stepCount }, tag, worldParameters = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("CUCUMBER_PUBLISH_")));
  // Cucumber's ordinary formatters can include assertion data and response details.
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const environment = { env, stdout: output, stderr: output };
  const { runConfiguration } = await loadConfiguration({
    file: false,
    provided: {
      paths: [feature], import: [steps], strict: true, dryRun: false, parallel: 0, retry: 0,
      order: "defined", publish: false, tags: tag ? "@" + tag : "", worldParameters,
    },
  }, environment);
  const cases = new Map();
  const pickleSteps = new Map();
  const statuses = new Map();
  let starts = 0;
  let finishes = 0;
  let hooksPassed = true;
  const result = await runCucumber(runConfiguration, environment, (message) => {
    if (message.testCase) {
      const steps = message.testCase.testSteps.filter((step) => step.pickleStepId);
      cases.set(message.testCase.id, steps.length);
      for (const [index, step] of steps.entries()) {
        pickleSteps.set(step.id, { scenario: cases.size, step: index + 1 });
      }
    }
    if (message.testCaseStarted) starts += 1;
    if (message.testCaseFinished) finishes += 1;
    const finished = message.testStepFinished;
    if (finished) {
      const status = finished.testStepResult.status;
      const position = pickleSteps.get(finished.testStepId);
      if (position) {
        statuses.set(status, (statuses.get(status) ?? 0) + 1);
        if (status !== "PASSED") console.error(`Gherkin scenario ${position.scenario}, step ${position.step}: ${status}.`);
      } else if (status !== "PASSED") {
        hooksPassed = false;
      }
    }
    if (message.testRunHookFinished &&
        message.testRunHookFinished.result.status !== "PASSED") hooksPassed = false;
  });
  const total = [...cases.values()].reduce((sum, count) => sum + count, 0);
  const stepsPassed = statuses.get("PASSED") ?? 0;
  const complete = scenarios === starts && starts === finishes && finishes === cases.size &&
    [...cases.values()].every((count) => count > 0) && total === stepCount && total === stepsPassed;
  console.log(`Gherkin scenarios expected ${scenarios}, started ${starts}, finished ${finishes}.`);
  console.log(`Gherkin steps expected ${stepCount}, passed ${stepsPassed}.`);
  if (total !== stepCount) console.error(`Gherkin selected ${total} steps.`);
  for (const [status, count] of statuses) console.log(`Gherkin step status ${status}: ${count}.`);
  if (!hooksPassed) console.error("A Gherkin fixture hook failed.");
  return result.success && complete && hooksPassed ? 0 : 1;
}

function verifyStrict() {
  for (const [kind, evidence] of controls) {
    const result = spawnSync(process.execPath, [import.meta.filename, "control", kind], {
      encoding: "utf8", timeout: 20_000,
    });
    if (result.error) {
      console.error(`The isolated Gherkin control could not run (${result.error.code ?? "process error"}).`);
      return 2;
    }
    if (result.status !== 1 || !(result.stdout?.includes(evidence) || result.stderr?.includes(evidence))) {
      console.error(`The Gherkin runner did not reject the ${kind} control as expected.`);
      return 1;
    }
    console.log(`Gherkin strict control rejected ${kind}: exit 1.`);
  }
  return 0;
}

async function verifyScope() {
  const { sandboxDocker } = await import("../integration/service-fixture.mjs");
  for (const dimension of scopeControls) {
    const owner = randomUUID().replaceAll("-", "");
    const name = `lucid_phase1a_${owner}`;
    const label = `label=com.lucidnodes.memory.phase1a=${name}`;
    const result = await runScopeChild(dimension, owner);
    const containers = sandboxDocker("ps", "-aq", "--no-trunc", "--filter", label);
    const named = sandboxDocker("ps", "-aq", "--no-trunc", "--filter", `name=^/${name}$`);
    if (containers || named) {
      if (/^[0-9a-f]{64}$/.test(containers) && containers === named &&
          sandboxDocker("inspect", "--format", '{{.Name}} {{index .Config.Labels "com.lucidnodes.memory.phase1a"}}', containers) === `/${name} ${name}`) {
        sandboxDocker("rm", "--force", "--volumes", containers);
      }
      console.error(`The ${dimension} scope control did not complete its disposable database cleanup.`);
      return 2;
    }
    const lines = `${result.stdout}\n${result.stderr}`.split(/\r?\n/);
    const expected = [
      `Scope observation control applied: ${dimension}.`,
      "Gherkin scenarios expected 5, started 5, finished 5.",
      "Gherkin steps expected 25, passed 23.",
      "Gherkin step status FAILED: 1.",
      "Gherkin step status SKIPPED: 1.",
      "Gherkin scenario 1, step 4: FAILED.",
      "Gherkin scenario 1, step 5: SKIPPED.",
    ];
    if (result.error || result.status !== 1 || lines.includes("A Gherkin fixture hook failed.") ||
        lines.some((line) => line.startsWith("Gherkin selected ")) ||
        expected.some((line) => lines.filter((observed) => observed === line).length !== 1) ||
        lines.filter((line) => /^Gherkin scenario \d+, step /.test(line)).length !== 2) {
      console.error(`The ${dimension} scope control did not fail only the expected ownership step.`);
      return 1;
    }
    console.log(`Gherkin detected the ${dimension} scope fault at scenario 1, step 4. Exit 1, 23 passed, 1 failed, 1 skipped, fixture removed.`);
  }
  return 0;
}

async function runScopeChild(dimension, owner) {
  const child = spawn(process.execPath, [import.meta.filename, "scope-control", dimension], {
    detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LUCID_MUTATION_DATABASE_OWNER: owner },
  });
  const result = { stdout: "", stderr: "", error: false, status: null };
  for (const name of ["stdout", "stderr"]) {
    child[name].setEncoding("utf8").on("data", (chunk) => { result[name] += chunk; });
  }
  const killGroup = () => {
    if (!child.pid) return false;
    try {
      return process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code === "ESRCH") return false;
      child.kill("SIGKILL");
      return true;
    }
  };
  const stop = () => {
    result.error = true;
    killGroup();
  };
  const timeout = setTimeout(stop, 310_000);
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    result.status = await new Promise((resolve) => {
      child.once("error", () => { result.error = true; });
      child.once("close", resolve);
    });
    // A stopped worker may leave the service behind in its dedicated group.
    if (killGroup()) result.error = true;
    return result;
  } finally {
    clearTimeout(timeout);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

const [mode, tag] = process.argv.slice(2);
try {
  if (mode === "strict") process.exitCode = verifyStrict();
  else if (mode === "scope") process.exitCode = await verifyScope();
  else if (mode === "scope-control" && scopeControls.includes(tag)) process.exitCode = await run(service, undefined, { scopeFault: tag });
  else if (mode === "service") process.exitCode = await run(service);
  else if (mode === "browser") process.exitCode = await run(browser);
  else if (mode === "control" && controls.has(tag)) process.exitCode = await run(control, tag);
  else {
    console.error("Choose the service, browser, strict or scope Gherkin check.");
    process.exitCode = 2;
  }
} catch {
  console.error("The Gherkin runner could not load configuration or complete the run.");
  process.exitCode = 2;
}
