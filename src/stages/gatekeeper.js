import { join } from "node:path";
import { writeJsonAtomic, writeTextAtomic, readJson } from "../util/json.js";
import { StepJournal } from "../journal.js";
import { checkSonarGate, sonarDashboardUrl } from "./sonar.js";
import { branchFragment } from "./scout.js";
import { installedVersion, isVersionIncreased } from "../workspace.js";
import { compareSemver } from "../semver.js";

/**
 * Turn the local test result, version verification and the Sonar verdict into
 * a gate decision.
 *
 * Rules:
 * - Local tests are always mandatory.
 * - On live runs, the target dependency version must actually increase.
 * - A Sonar gate result of ERROR/FAIL always blocks.
 * - `strict` mode: the Sonar gate must explicitly report OK. A missing token,
 *   an unreachable API or a never-analyzed project blocks.
 * - `lenient` mode: only an explicit Sonar failure blocks. `skipped`,
 *   `unavailable`, `unauthorized` and `not_analyzed` are recorded as
 *   caveats, so the PR summary never claims an unverified gate passed.
 */
export function gateDecision({ tests, sonar, versionCheck = null, mode = "strict" }) {
  const reasons = [];
  if (!tests?.ok) reasons.push({ code: "tests_failed", message: tests?.summary ?? "project tests failed" });
  if (versionCheck && !versionCheck.ok) {
    reasons.push({ code: "version_not_upgraded", message: versionCheck.message });
  }
  if (sonar.state === "failed") {
    reasons.push({ code: "sonar_gate_failed", message: sonar.message });
  } else if (sonar.state !== "passed" && mode === "strict") {
    reasons.push({ code: `sonar_${sonar.state}`, message: sonar.message });
  }
  const caveats = [];
  if (sonar.state !== "passed" && !reasons.some((r) => r.code.startsWith("sonar_"))) {
    caveats.push(`Sonar gate ${sonar.state}: ${sonar.message}`);
  }
  return { passed: reasons.length === 0, reasons, caveats };
}

/**
 * The Gatekeeper & Reporter stage.
 *
 * For the package the Planner put in progress it:
 *   1. re-runs the project's tests itself (never trusts the worker alone);
 *   2. queries the SonarQube Cloud quality gate for
 *      `Yuvraj2637_depguard-night-watch` in org `yuvraj2637`;
 *   3. on pass: commits the upgrade on `nightshift/dep-<pkg>`, writes a PR
 *      summary, and returns to the base branch;
 *   4. on failure: discards working-tree changes, returns to the base branch,
 *      records an honest failure reason, and lets the workflow move on.
 *
 * Every externally visible step is journaled, so a process killed mid-gate
 * resumes without repeating tests, the Sonar query or the commit.
 */
export function createGatekeeper({ config, exec, git, log, journal, fetchImpl = globalThis.fetch, clock = () => new Date(), reporter = null, queue = null, runState = null }) {
  const j = journal ?? new StepJournal({ clock, file: config.paths.journalFile });

  async function runTests({ item }) {
    const [cmd, ...args] = config.testCommand.split(/\s+/).filter(Boolean);
    log.info("gatekeeper", `verifying tests for ${item.name}`, { command: config.testCommand });
    const run = await exec(cmd, args, { cwd: config.targetRepo, timeoutMs: config.testTimeoutMs });
    const output = `${run.stdout}\n${run.stderr}`.trim();
    const logFile = join(config.paths.stateDir, `gate-tests-${branchFragment(item.name)}.log`);
    try {
      writeTextAtomic(logFile, `${output}\n`);
    } catch {
      // Evidence only; a log-write failure must not mask the test result.
    }
    log[run.ok ? "info" : "warn"]("gatekeeper", "gate tests finished", {
      ok: run.ok, exitCode: run.exitCode, reason: run.reason, package: item.name, durationMs: run.durationMs
    });
    return {
      ok: run.ok,
      exitCode: run.exitCode,
      reason: run.reason,
      durationMs: run.durationMs,
      summary: run.ok ? "tests passed" : `tests failed (${run.reason === "timeout" ? "timeout" : `exit ${run.exitCode}`})`,
      outputTail: output.slice(-3000),
      logFile
    };
  }

  /**
   * Run (or resume) the gate for `current` = { item, branch, plan, planFile }.
   * Returns the outcome that the workflow uses for routing (`done`).
   */
  async function runGate({ runId, current, baseBranch }) {
    const { item, branch, plan } = current;
    const key = (step) => StepJournal.key(runId, item.name, branch, step);

    const testsOutcome = await j.runOnce(key("gate-tests"), () => runTests({ item }), {
      meta: { name: item.name, step: "gate-tests", branch }
    });
    const tests = testsOutcome.value;
    if (testsOutcome.cached) log.info("gatekeeper", `resuming: gate tests for ${item.name} already completed (journal)`);

    const sonarOutcome = await j.runOnce(key("sonar-gate"), async () => {
      // Query the configured analyzed branch (default: project's main branch).
      // Local `nightshift/dep-*` branches are never pushed automatically, so
      // querying them against SonarQube Cloud always returns 404.
      const sonar = await checkSonarGate({ sonar: config.sonar, fetchImpl, log, branch: config.sonar.branch });
      log[sonar.passed ? "info" : "warn"]("sonar", sonar.message, {
        state: sonar.state, projectKey: sonar.projectKey, organization: sonar.organization, status: sonar.status ?? null
      });
      return sonar;
    }, { meta: { name: item.name, step: "sonar-gate", branch } });
    const sonar = sonarOutcome.value;
    if (sonarOutcome.cached) log.info("sonar", `resuming: Sonar gate for ${item.name} already queried (journal)`);

    const versionOutcome = await j.runOnce(key("verify-version"), async () => {
      if (config.dryRun) {
        return {
          ok: true,
          skipped: true,
          before: item.current,
          after: item.current,
          source: "dry-run",
          message: `dry-run: version upgrade check skipped for ${item.name}`
        };
      }
      const detected = installedVersion(config.targetRepo, item.name);
      const after = detected?.version ?? null;
      const increased = isVersionIncreased(item.current, after);
      const matchesTarget = Boolean(after) && compareSemver(after, item.latest) === 0;
      const ok = increased && matchesTarget;
      const message = ok
        ? `verified ${item.name} upgraded from ${item.current} to exact target ${after} (${detected.source})`
        : increased
          ? `${item.name} upgraded to ${after}, but expected exact target ${item.latest}`
          : `${item.name} was not upgraded (still ${after ?? "missing"}, expected ${item.latest})`;
      return {
        ok,
        skipped: false,
        before: item.current,
        after,
        target: item.latest,
        source: detected?.source ?? null,
        message
      };
    }, { meta: { name: item.name, step: "verify-version", branch } });
    const versionCheck = versionOutcome.value;
    if (versionOutcome.cached) log.info("gatekeeper", `resuming: version check for ${item.name} already recorded (journal)`);
    if (!versionCheck.ok) {
      log.warn("gatekeeper", versionCheck.message, { package: item.name, before: versionCheck.before, after: versionCheck.after });
    }

    const decision = gateDecision({ tests, sonar, versionCheck, mode: config.sonar.mode });
    let outcome;

    if (decision.passed) {
      let commit = { committed: false, commit: null };
      if (!config.dryRun) {
        const commitOutcome = await j.runOnce(key("commit"), async () => {
          return await git.commitAll(`chore(deps): upgrade ${item.name} ${item.current} -> ${item.latest}`);
        }, { meta: { name: item.name, step: "commit", branch } });
        commit = commitOutcome.value;
        if (commitOutcome.cached) log.info("gatekeeper", `resuming: commit for ${item.name} already recorded (journal)`, { commit: commit.commit });

        const backOutcome = await j.runOnce(key("checkout-base"), async () => {
          const result = await git.run(["checkout", baseBranch]);
          if (!result.ok) throw new Error(`could not return to ${baseBranch}: ${result.stderr.trim() || result.reason}`);
          return { branch: baseBranch };
        }, { meta: { name: item.name, step: "checkout-base", branch } });
        if (backOutcome.cached) log.info("gatekeeper", `resuming: already returned to ${baseBranch}`);
      }

      const changedFiles = commit.committed ? await git.changedFiles(baseBranch, branch) : [];
      outcome = {
        status: "passed",
        dryRun: Boolean(config.dryRun),
        commit: commit.commit ?? null,
        committed: Boolean(commit.committed),
        changedFiles,
        message: commit.committed
          ? `Gate passed for ${item.name}; committed ${commit.commit} on ${branch}.`
          : config.dryRun
            ? `Dry-run gate passed for ${item.name}; no commit was created.`
            : `Gate passed for ${item.name}; the upgrade produced no file changes.`,
        pr: {
          title: `chore(deps): upgrade ${item.name} ${item.current} -> ${item.latest}`,
          branch,
          base: baseBranch,
          body: buildPrBody({ plan, item, tests, sonar, decision, commit, changedFiles })
        }
      };
      log.info("gatekeeper", outcome.message, { package: item.name, branch, commit: outcome.commit });
    } else {
      // Honest failure path: do not leave a half-upgraded or dirty tree behind.
      const discardOutcome = await j.runOnce(key("discard-and-checkout-base"), async () => {
        await git.run(["reset", "--hard", "HEAD"]);
        await git.run(["clean", "-fd", "-e", "node_modules"]);
        const currentBranch = await git.currentBranch();
        if (currentBranch !== baseBranch) {
          const result = await git.run(["checkout", baseBranch]);
          if (!result.ok) throw new Error(`could not return to ${baseBranch}: ${result.stderr.trim() || result.reason}`);
        }
        return { discarded: true, branch: baseBranch };
      }, { meta: { name: item.name, step: "discard", branch } });
      if (discardOutcome.cached) log.info("gatekeeper", `resuming: changes for ${item.name} already discarded`);

      const primary = decision.reasons[0];
      outcome = {
        status: "failed",
        failureCode: primary?.code ?? "unknown",
        reasons: decision.reasons,
        caveats: decision.caveats,
        commit: null,
        committed: false,
        changedFiles: [],
        pr: null,
        message: `Gate failed for ${item.name}: ${decision.reasons.map((r) => r.message).join("; ")}`
      };
      log.warn("gatekeeper", outcome.message, { package: item.name, codes: decision.reasons.map((r) => r.code) });
    }

    const evidence = {
      package: item.name,
      branch,
      from: item.current,
      to: item.latest,
      checkedAt: clock().toISOString(),
      tests: {
        ok: tests.ok, summary: tests.summary, exitCode: tests.exitCode ?? null,
        reason: tests.reason ?? null, logFile: tests.logFile ?? null, durationMs: tests.durationMs ?? null
      },
      versionCheck,
      sonar: {
        state: sonar.state, passed: sonar.passed, status: sonar.status ?? null, message: sonar.message,
        projectKey: sonar.projectKey, organization: sonar.organization, branch: sonar.branch ?? null,
        dashboard: sonar.dashboard ?? sonarDashboardUrl({ host: config.sonar.host, projectKey: config.sonar.projectKey }),
        reason: sonar.reason ?? null, failing: sonar.failing ?? [], conditions: sonar.conditions ?? []
      },
      decision,
      outcome: { status: outcome.status, commit: outcome.commit, failureCode: outcome.failureCode ?? null, message: outcome.message }
    };
    const evidenceFile = join(config.paths.stateDir, `gate-${branchFragment(item.name)}.json`);
    writeJsonAtomic(evidenceFile, evidence);

    if (outcome.pr) {
      outcome.prFile = join(config.paths.prDir, `pr-${branchFragment(item.name)}.md`);
      writeTextAtomic(outcome.prFile, `# ${outcome.pr.title}\n\n${outcome.pr.body}\n`);
    }

    // Applying the outcome to the queue and run state is itself a journaled
    // step. It is idempotent if the process died after writing and before the
    // journal entry was saved.
    const applyOutcome = await j.runOnce(key("apply-outcome"), async () => {
      if (outcome.status === "passed") {
        await queue.markPassed(item.name, {
          branch,
          commit: outcome.commit,
          prFile: outcome.prFile ?? null,
          failureCode: null,
          failureReason: null
        });
      } else {
        await queue.markFailed(item.name, {
          branch,
          failureCode: outcome.failureCode,
          failureReason: outcome.reasons.map((r) => r.message).join("; ")
        });
      }
      if (!runState.state.processed.includes(item.name)) runState.state.processed.push(item.name);
      await runState.save();

      // Persist the result summary the Reporter reads.
      const resultsFile = join(config.paths.stateDir, "results.json");
      const results = readJson(resultsFile, { results: {} });
      results.results = results.results ?? {};
      results.results[item.name] = {
        status: outcome.status,
        commit: outcome.commit,
        failureCode: outcome.failureCode ?? null,
        failureReason: outcome.reasons?.map((r) => r.message).join("; ") ?? null,
        message: outcome.message,
        reasons: outcome.reasons ?? [],
        caveats: decision.caveats,
        prFile: outcome.prFile ?? null,
        tests: {
          ok: tests.ok, summary: tests.summary, exitCode: tests.exitCode ?? null,
          reason: tests.reason ?? null, logFile: tests.logFile ?? null
        },
        sonar: {
          state: sonar.state, passed: sonar.passed, status: sonar.status ?? null, message: sonar.message,
          projectKey: sonar.projectKey, organization: sonar.organization, branch: sonar.branch ?? null,
          dashboard: sonar.dashboard ?? null, failing: sonar.failing ?? []
        }
      };
      results.updatedAt = clock().toISOString();
      writeJsonAtomic(resultsFile, results);

      const next = queue.nextPending();
      const maxReached = runState.state.processed.length >= config.maxPackages;
      const done = maxReached || !next;
      const stopReason = maxReached ? "max_packages_reached" : !next ? "queue_empty" : null;
      return { done, stopReason, processed: [...runState.state.processed], nextPackage: next?.name ?? null };
    }, { meta: { name: item.name, step: "apply-outcome", branch } });
    if (applyOutcome.cached) log.info("gatekeeper", `resuming: outcome for ${item.name} was already applied to the queue`);

    if (reporter) reporter.writeMorningReport({ config, runState });

    return {
      status: outcome.status,
      package: item.name,
      branch,
      commit: outcome.commit,
      failureCode: outcome.failureCode ?? null,
      reasons: outcome.reasons ?? [],
      caveats: decision.caveats,
      tests: { ok: tests.ok, summary: tests.summary },
      sonar: { state: sonar.state, status: sonar.status ?? null, message: sonar.message, projectKey: sonar.projectKey },
      prFile: outcome.prFile ?? null,
      evidenceFile,
      done: applyOutcome.value.done,
      hasMore: !applyOutcome.value.done,
      stopReason: applyOutcome.value.stopReason,
      processed: applyOutcome.value.processed,
      nextPackage: applyOutcome.value.nextPackage,
      message: outcome.message
    };
  }

  return { runGate };
}

function buildPrBody({ plan, item, tests, sonar, decision, commit, changedFiles }) {
  const lines = [];
  lines.push(`## ${item.name} ${item.current} -> ${item.latest}`);
  lines.push("");
  const safePlan = plan ?? { updateType: item.updateType ?? "unknown", kind: item.kind ?? "prod", branch: item.branch ?? "", prompt: "" };
  lines.push(`- Update type: **${safePlan.updateType}** (${safePlan.kind})`);
  if (item.severity) lines.push(`- Security: resolves a **${item.severity}** advisory from npm audit`);
  lines.push(`- Branch: \`${safePlan.branch ?? plan.branch}\``);
  lines.push(`- Commit: \`${commit?.commit ?? "(working tree unchanged)"}\``);
  lines.push("");
  lines.push("### Verification");
  lines.push(`- Project tests: ${tests.ok ? "passed" : "failed"} — ${tests.summary ?? ""}`);
  lines.push(`- SonarQube Cloud \`${sonar.projectKey}\` (org \`${sonar.organization}\`, analyzed branch \`${sonar.branch ?? "main"}\`): ${sonar.state}${sonar.status ? ` (status ${sonar.status})` : ""}`);
  lines.push(`- Quality gate note: reflects the analyzed branch above (local \`${safePlan.branch ?? plan.branch}\` is not pushed automatically).`);
  lines.push(`- Quality gate dashboard: ${sonar.dashboard}`);
  if (decision.caveats.length) lines.push(`- Caveats: ${decision.caveats.join("; ")}`);
  lines.push("");
  lines.push("### Files changed");
  if (changedFiles?.length) {
    for (const f of changedFiles) lines.push(`- \`${f}\``);
  } else {
    lines.push("- (none)");
  }
  lines.push("");
  lines.push("### Upgrade plan");
  for (const step of plan.steps ?? []) lines.push(`- ${step}`);
  lines.push("");
  lines.push("_Generated by DepGuard Night Watch. Open a pull request from the branch above after review._");
  return lines.join("\n");
}
