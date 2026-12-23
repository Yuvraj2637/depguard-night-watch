import { join } from "node:path";
import { writeFileSync, existsSync, readFileSync } from "node:fs";
import { StepJournal } from "../journal.js";
import { branchFragment } from "./scout.js";
import { clearActiveWorker, recordActiveWorker, terminateStaleWorker } from "../worker-pid.js";
import { rangeForUpgrade, setDeclaredDependency } from "../workspace.js";

/**
 * The Upgrader Worker stage. It does its work in independently journaled
 * sub-steps so a crash at any point resumes without repeating finished work:
 *
 *   1. `agent`    - run the coding agent headless (`tirion --prompt ...`) on the branch
 *   2. `install`  - refresh dependencies (`npm install --no-audit --no-fund`)
 *   3. `test`     - run the project's test command
 *
 * The coding agent is asked to update the package, adapt code and run tests
 * itself, but the orchestrator never trusts its report alone: steps 2 and 3
 * verify on disk.
 */
export function createUpgrader({ config, exec, log, journal, clock = () => new Date() }) {
  const j = journal ?? new StepJournal({ clock, file: config.paths.journalFile });

  /** Compose the argv for a headless Tirion run. The prompt is passed as one argv entry. */
  function tirionArgs(prompt) {
    return [
      "--prompt", prompt,
      "--format", "jsonl",
      "--access", config.upgraderAccess,
      "--prompt-permission-mode", config.upgraderPermissionMode
    ];
  }

  function agentArgv(prompt) {
    const parts = config.upgraderCommand.split(/\s+/).filter(Boolean);
    const [command, ...baseArgs] = parts;
    if (command === "tirion") return { command, args: [...tirionArgs(prompt), ...baseArgs] };
    // Non-Tirion commands (test doubles, custom workers) read prompt from the
    // final argv entry and any fixed args from NIGHTSHIFT_UPGRADER_ARGS.
    return { command, args: [...baseArgs, prompt] };
  }

  async function runAgent(prompt, { branch, item }) {
    if (config.dryRun) {
      log.info("upgrader", `[dry-run] would run ${config.upgraderCommand} --prompt for ${item.name} on ${branch}`);
      return { ok: true, dryRun: true, summary: `dry-run: skipped coding agent for ${item.name}`, outputTail: "" };
    }
    const pidFile = join(config.paths.stateDir, "active-worker.json");
    await terminateStaleWorker(pidFile, log);
    const { command, args } = agentArgv(prompt);
    log.info("upgrader", `launching coding agent for ${item.name}`, { command, branch });
    let run;
    try {
      run = await exec(command, args, {
        cwd: config.targetRepo,
        timeoutMs: config.upgraderTimeoutMs,
        env: { ...process.env, TIRION_NIGHTSHIFT_BRANCH: branch, NIGHTSHIFT_PACKAGE: item.name },
        onSpawn: (child) => {
          recordActiveWorker(pidFile, {
            pid: child.pid,
            command,
            branch,
            packageName: item.name
          });
        }
      });
    } finally {
      clearActiveWorker(pidFile);
    }
    const outputTail = `${run.stdout}\n${run.stderr}`.trim().slice(-4000);
    const missingTool = run.reason === "not_found";
    const summary = run.ok
      ? `coding agent completed for ${item.name}`
      : missingTool
        ? `coding agent "${command}" was not found on PATH`
        : run.reason === "timeout"
          ? `coding agent timed out after ${config.upgraderTimeoutMs}ms`
          : `coding agent failed (exit ${run.exitCode})`;
    log[run.ok ? "info" : "warn"]("upgrader", "coding agent run finished", {
      ok: run.ok, reason: run.reason, exitCode: run.exitCode, durationMs: run.durationMs, package: item.name
    });
    return { ok: run.ok, missingTool, exitCode: run.exitCode, reason: run.reason, summary, outputTail, durationMs: run.durationMs };
  }

  async function runInstall({ item, targetSpec = null }) {
    const args = targetSpec
      ? ["install", "--no-audit", "--no-fund", targetSpec]
      : ["install", "--no-audit", "--no-fund"];
    log.info("upgrader", `installing dependencies for ${item.name}`, { repo: config.targetRepo, targetSpec });
    const run = await exec("npm", args, { cwd: config.targetRepo, timeoutMs: config.installTimeoutMs });
    log[run.ok ? "info" : "warn"]("upgrader", "npm install finished", {
      ok: run.ok, exitCode: run.exitCode, reason: run.reason, durationMs: run.durationMs, package: item.name
    });
    return {
      ok: run.ok,
      exitCode: run.exitCode,
      reason: run.reason,
      summary: run.ok ? "dependencies installed" : `npm install failed (${run.reason === "timeout" ? "timeout" : `exit ${run.exitCode}`})`,
      outputTail: `${run.stderr || run.stdout}`.trim().slice(-2000)
    };
  }

  async function runTests({ item, branch }) {
    const [cmd, ...rest] = config.testCommand.split(/\s+/).filter(Boolean);
    log.info("upgrader", `running tests for ${item.name}`, { command: config.testCommand });
    const run = await exec(cmd, rest, { cwd: config.targetRepo, timeoutMs: config.testTimeoutMs });
    const output = `${run.stdout}\n${run.stderr}`.trim();
    const logFile = join(config.paths.stateDir, `tests-${branchFragment(branch)}.log`);
    try {
      writeFileSync(logFile, `${output}\n`, "utf8");
    } catch {
      // Evidence only; never mask the test result with a log-write failure.
    }
    log[run.ok ? "info" : "error"]("upgrader", "tests finished", {
      ok: run.ok, exitCode: run.exitCode, reason: run.reason, durationMs: run.durationMs, package: item.name, logFile
    });
    return {
      ok: run.ok,
      exitCode: run.exitCode,
      reason: run.reason,
      summary: run.ok ? "tests passed" : `tests failed (${run.reason === "timeout" ? "timeout" : `exit ${run.exitCode}`})`,
      outputTail: output.slice(-3000),
      logFile
    };
  }

  /**
   * Run the Upgrader stage for one package. Each sub-step is journaled under
   * `(runId, package, branch, step)`, so a resumed process skips any sub-step
   * that already finished. Returns a structured result for the Gatekeeper.
   */
  async function run({ item, branch, plan, runId }) {
    const keyFor = (step) => StepJournal.key(runId, item.name, branch, step);
    const steps = {};

    // Fast path (default): bump & install directly, run tests, and only invoke
    // Tirion when tests fail — passing the failing test output straight into
    // the repair prompt. Avoids burning 15 minutes of LLM time on clean bumps.
    if (config.fastPathUpgrade && !config.dryRun) {
      const bumpOutcome = await j.runOnce(keyFor("fast-bump"), async () => {
        const nextRange = rangeForUpgrade({ previousRange: item.declaredRange, targetVersion: item.latest }) ?? item.latest;
        const updated = setDeclaredDependency(config.targetRepo, item.name, nextRange);
        log.info("upgrader", `fast-path bumped ${item.name} in package.json`, {
          from: item.current,
          to: item.latest,
          range: nextRange,
          updated: Boolean(updated)
        });
        return { ok: true, range: nextRange, updated: Boolean(updated) };
      }, { meta: { name: item.name, step: "fast-bump", branch } });
      steps.bump = bumpOutcome.value;

      const targetSpec = `${item.name}@${item.latest}`;
      const fastInstallOutcome = await j.runOnce(keyFor("fast-install"), () => runInstall({ item, targetSpec }), {
        meta: { name: item.name, step: "fast-install", branch }
      });
      steps.install = fastInstallOutcome.value;
      if (!steps.install.ok) {
        return { ok: false, failedStep: "install", steps, summary: steps.install.summary };
      }

      const fastTestOutcome = await j.runOnce(keyFor("fast-test"), () => runTests({ item, branch }), {
        meta: { name: item.name, step: "fast-test", branch }
      });
      steps.test = fastTestOutcome.value;
      if (steps.test.ok) {
        log.info("upgrader", `fast-path upgrade for ${item.name} passed tests; skipped coding agent`);
        return { ok: true, fastPath: true, steps, summary: `fast-path upgrade verified for ${item.name} (tests passed without coding agent)` };
      }

      // Tests broke after bumping — hand the exact failure output to Tirion.
      const repairPrompt = [
        plan?.prompt ?? defaultPrompt(item, branch),
        "",
        `The package \`${item.name}\` has already been updated to ${item.latest} and installed, but \`${config.testCommand}\` failed.`,
        "Fix the code or tests so they pass with the new version. Here is the test failure output:",
        "```",
        (steps.test.outputTail ?? "").slice(-2000),
        "```"
      ].join("\n");

      log.warn("upgrader", `fast-path tests failed for ${item.name}; invoking coding agent to repair`);
      const agentOutcome = await j.runOnce(keyFor("agent"), () => runAgent(repairPrompt, { branch, item }), {
        meta: { name: item.name, step: "agent", branch }
      });
      steps.agent = agentOutcome.value;
      if (agentOutcome.cached) log.info("upgrader", `resuming: coding agent step for ${item.name} already completed (journal)`);
      if (!steps.agent.ok) return { ok: false, failedStep: "agent", steps, summary: steps.agent.summary };

      const retestOutcome = await j.runOnce(keyFor("test"), () => runTests({ item, branch }), {
        meta: { name: item.name, step: "test", branch }
      });
      steps.retest = retestOutcome.value;
      if (!steps.retest.ok) return { ok: false, failedStep: "test", steps, summary: steps.retest.summary };
      return { ok: true, fastPath: false, repairedByAgent: true, steps, summary: `upgrade repaired by coding agent and verified for ${item.name}` };
    }

    const agentOutcome = await j.runOnce(keyFor("agent"), () => runAgent(plan?.prompt ?? defaultPrompt(item, branch), { branch, item }), {
      meta: { name: item.name, step: "agent", branch }
    });
    steps.agent = agentOutcome.value;
    if (agentOutcome.cached) log.info("upgrader", `resuming: coding agent step for ${item.name} already completed (journal)`);
    if (steps.agent.dryRun) {
      // A dry run skips the coding agent (the only step that edits code), but
      // still refreshes the install and runs tests so the gate is real.
      const installOutcome = await j.runOnce(keyFor("install"), () => runInstall({ item }), {
        meta: { name: item.name, step: "install", branch }
      });
      const testOutcome = await j.runOnce(keyFor("test"), () => runTests({ item, branch }), {
        meta: { name: item.name, step: "test", branch }
      });
      steps.install = installOutcome.value;
      steps.test = testOutcome.value;
      const ok = steps.install.ok && steps.test.ok;
      return { ok, dryRun: true, steps, failedStep: ok ? undefined : !steps.install.ok ? "install" : "test", summary: ok ? `dry-run worker skipped agent; ${steps.test.summary}` : steps.install.ok ? steps.test.summary : steps.install.summary };
    }
    if (!steps.agent.ok) return { ok: false, failedStep: "agent", steps, summary: steps.agent.summary };

    const installOutcome = await j.runOnce(keyFor("install"), () => runInstall({ item }), {
      meta: { name: item.name, step: "install", branch }
    });
    steps.install = installOutcome.value;
    if (installOutcome.cached) log.info("upgrader", `resuming: npm install for ${item.name} already completed (journal)`);
    if (!steps.install.ok) return { ok: false, failedStep: "install", steps, summary: steps.install.summary };

    const testOutcome = await j.runOnce(keyFor("test"), () => runTests({ item, branch }), {
      meta: { name: item.name, step: "test", branch }
    });
    steps.test = testOutcome.value;
    if (testOutcome.cached) log.info("upgrader", `resuming: tests for ${item.name} already completed (journal)`);
    if (!steps.test.ok) return { ok: false, failedStep: "test", steps, summary: steps.test.summary };

    return { ok: true, steps, summary: `upgrade verified for ${item.name}` };
  }

  return { run, journal: j };
}

function defaultPrompt(item, branch) {
  return `Upgrade ${item.name} from ${item.current} to ${item.latest} on branch ${branch}, run the tests, and fix any breakage.`;
}

/** Read any existing test evidence for a package without re-running anything. */
export function readTestTail(logFile, maxChars = 2000) {
  if (!logFile || !existsSync(logFile)) return "";
  return readFileSync(logFile, "utf8").slice(-maxChars);
}
