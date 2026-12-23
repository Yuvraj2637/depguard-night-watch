import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  agentStep,
  toolStep,
  outputStep,
  workflowEdge,
  workflowLoopEdge,
  tool
} from "@future-agi/omega-core";
import { NightLog } from "./log.js";
import { runCommand } from "./util/command.js";
import { readJson, writeJsonAtomic } from "./util/json.js";
import { createGit } from "./git.js";
import { prepareWorkspace, readPackageJson, installedVersion } from "./workspace.js";
import { terminateStaleWorker } from "./worker-pid.js";
import { StepJournal } from "./journal.js";
import { DependencyQueue } from "./queue.js";
import { RunStateStore } from "./runstate.js";
import { CheckpointStore } from "./checkpoint.js";
import { buildModelProvider } from "./model.js";
import { scanTarget, prioritize } from "./stages/scout.js";
import { planNext } from "./stages/planner.js";
import { createUpgrader } from "./stages/upgrader.js";
import { createGatekeeper } from "./stages/gatekeeper.js";
import { writeMorningReport } from "./reporter.js";
import { compareSemver } from "./semver.js";

const EMPTY_INPUT_SCHEMA = { type: "object", properties: {}, additionalProperties: true };

/** Files removed by `--fresh` before a clean run starts. */
function clearRunArtifacts(paths, { preserveLog = false } = {}) {
  const files = [
    paths.checkpointFile,
    paths.journalFile,
    paths.runStateFile,
    paths.queueFile,
    paths.memoryFile,
    ...(preserveLog ? [] : [paths.logFile]),
    paths.reportMd,
    paths.reportHtml,
    join(paths.stateDir, "scan.json"),
    join(paths.stateDir, "results.json")
  ];
  for (const file of files) {
    rmSync(file, { force: true });
  }
  rmSync(paths.prDir, { recursive: true, force: true });
}

/** Detect whether a resumable checkpoint exists. */
export function detectResume(paths) {
  const savedCheckpoint = readJson(paths.checkpointFile, null);
  const savedState = readJson(paths.runStateFile, null);
  if (!savedCheckpoint?.checkpoint || !savedState?.state) return { resumable: false, checkpoint: null, runState: null };
  if (savedCheckpoint.checkpoint.phase === "finished") {
    return { resumable: false, checkpoint: savedCheckpoint.checkpoint, runState: savedState.state, alreadyFinished: true };
  }
  return { resumable: true, checkpoint: savedCheckpoint.checkpoint, runState: savedState.state };
}

/**
 * Build the Omega workflow graph and its four agent specs. Kept pure so tests
 * can inspect the graph without running it.
 */
export function buildFourStageWorkflow({ config, modelId }) {
  const toolNames = {
    scout: "scan_dependencies",
    planner: "pick_next_package",
    upgrader: "run_upgrader_worker",
    gatekeeper: "verify_and_report",
    report: "write_morning_report"
  };

  const agentSpecs = [
    {
      id: "scout",
      name: "Scout Agent",
      description: "Scans the target repository with npm audit and npm outdated and prioritizes the upgrade queue.",
      instructions:
        "You are the Scout Agent. Call `scan_dependencies` with {}. It runs `npm audit --json` and `npm outdated --json` " +
        "on the target repository, prioritizes updates, and saves the queue. Then summarize the queue in one short sentence.",
      model: modelId,
      tools: [toolNames.scout]
    },
    {
      id: "planner",
      name: "Planner Agent",
      description: "Picks the next pending dependency and prepares an isolated branch and upgrade plan.",
      instructions:
        "You are the Planner Agent. Call `pick_next_package` with {}. It picks the next pending package from the queue, " +
        "creates or checks out the isolated branch `nightshift/dep-<pkg>` from the base branch, and writes the upgrade plan. " +
        "Then summarize whether work was planned in one short sentence.",
      model: modelId,
      tools: [toolNames.planner]
    },
    {
      id: "upgrader",
      name: "Upgrader Worker",
      description: "Runs the coding agent headless on the dependency branch, then installs and tests.",
      instructions:
        "You are the Upgrader Worker. Call `run_upgrader_worker` with {}. It invokes the coding agent headless " +
        "(`tirion --prompt ...`) on the dependency branch, refreshes dependencies, and runs the test command. " +
        "Then summarize the result in one short sentence.",
      model: modelId,
      tools: [toolNames.upgrader]
    },
    {
      id: "gatekeeper",
      name: "Gatekeeper & Reporter",
      description: "Verifies tests and the SonarQube Cloud quality gate, commits on pass, and reports honestly.",
      instructions:
        "You are the Gatekeeper & Reporter. Call `verify_and_report` with {}. It runs tests itself, checks the SonarQube Cloud " +
        "quality gate for project `Yuvraj2637_depguard-night-watch` (org `yuvraj2637`), commits or discards the upgrade, " +
        "updates the queue and run state, and rewrites the morning report. Then summarize the decision in one short sentence.",
      model: modelId,
      tools: [toolNames.gatekeeper]
    }
  ];

  const hasWork = (node) => ({ path: `output.toolResults.0.content.hasWork`, equals: true });
  const noWork = (node) => ({ path: `output.toolResults.0.content.hasWork`, equals: false });
  const done = { path: "output.toolResults.0.content.done", equals: true };

  const workflow = defineWorkflow({
    id: "depguard-night-watch",
    name: "DepGuard Night Watch",
    description: "Four-stage crash-safe dependency upgrade workflow.",
    steps: [
      inputStep("input"),
      agentStep("scout", agentSpecs[0], { input: "Scan the target repository and prioritize dependency updates." }),
      agentStep("plan", agentSpecs[1], { input: "Pick the next pending package and prepare its branch and upgrade plan." }),
      agentStep("upgrade", agentSpecs[2], { input: "Run the coding-agent worker on the planned branch." }),
      agentStep("gate", agentSpecs[3], { input: "Verify tests and the SonarQube Cloud gate, commit or discard, and report." }),
      toolStep("finish", toolNames.report, { arguments: {} }),
      outputStep("output", { inputFrom: "nodes.finish.content" })
    ],
    edges: [
      workflowEdge("input", "scout"),
      workflowEdge("scout", "plan", { kind: "branch", condition: hasWork("scout") }),
      workflowEdge("scout", "finish", { kind: "branch", condition: noWork("scout") }),
      workflowEdge("plan", "upgrade", { kind: "branch", condition: hasWork("plan") }),
      workflowEdge("plan", "finish", { kind: "branch", condition: noWork("plan") }),
      workflowEdge("upgrade", "gate"),
      workflowEdge("gate", "finish", { kind: "branch", condition: done }),
      workflowLoopEdge("gate", "plan", {
        until: done,
        maxPasses: Math.max(2, config.maxPackages + 1)
      })
    ]
  }).workflow;

  return { workflow, agentSpecs, toolNames };
}

/**
 * Execute (or resume) one DepGuard Night Watch run. Returns a structured
 * result; never swallows unexpected errors silently.
 */
export async function runNightShift({
  config,
  exec = runCommand,
  fetchImpl = globalThis.fetch,
  modelProvider = undefined,
  clock = () => new Date(),
  fresh = false,
  preserveLog = false,
  logSink = null,
  beforeNode = null
}) {
  mkdirSync(config.paths.runsDir, { recursive: true });
  mkdirSync(config.paths.stateDir, { recursive: true });
  mkdirSync(config.paths.prDir, { recursive: true });
  if (fresh) clearRunArtifacts(config.paths, { preserveLog });

  const log = new NightLog({ file: config.paths.logFile, clock, sink: logSink });
  await terminateStaleWorker(join(config.paths.stateDir, "active-worker.json"), log);
  const detected = detectResume(config.paths);

  if (detected.alreadyFinished && !fresh) {
    log.info("runner", "last run already finished; nothing to resume. Pass --fresh to start a new run.");
    return {
      ok: true,
      status: "already_finished",
      resumed: false,
      runId: detected.runState?.runId ?? null,
      report: { markdown: config.paths.reportMd, html: config.paths.reportHtml }
    };
  }

  const resuming = detected.resumable && !fresh;
  const workspace = prepareWorkspace({
    targetRepo: config.targetRepo,
    runsDir: config.paths.runsDir,
    reset: fresh || !resuming,
    log
  });

  // All stages operate on the isolated working copy, never the source tree.
  const runConfig = { ...config, targetRepo: workspace.repo };
  const git = createGit({ exec, repo: workspace.repo, log });
  const repoInfo = await git.ensureRepo({ baseBranch: config.baseBranch });
  const baseBranch = repoInfo.baseBranch;

  const queue = new DependencyQueue({ memoryFile: config.paths.memoryFile, mirrorFile: config.paths.queueFile });
  await queue.load();

  const journal = new StepJournal({ clock, file: config.paths.journalFile });
  const runState = new RunStateStore({ file: config.paths.runStateFile, clock });
  if (resuming && detected.runState) {
    runState.state = { ...runState.load(), ...detected.runState, status: "running" };
    runState.save();
  }
  if (!resuming) {
    runState.startFresh({
      runId: `night_${randomUUID()}`,
      sourceRepo: config.targetRepo,
      workspaceRepo: workspace.repo,
      baseBranch
    });
  }
  const runId = runState.state.runId;

  if (resuming) {
    log.info("runner", "resuming from saved checkpoint", {
      runId,
      phase: detected.checkpoint.phase,
      superstep: detected.checkpoint.superstep,
      next: detected.checkpoint.nextNodeIds,
      processed: runState.state.processed
    });
  } else {
    log.info("runner", "starting new DepGuard Night Watch run", {
      runId,
      sourceRepo: config.targetRepo,
      workspaceRepo: workspace.repo,
      baseBranch,
      maxPackages: config.maxPackages
    });
  }

  const upgrader = createUpgrader({ config: runConfig, exec, log, journal, clock });
  const gatekeeper = createGatekeeper({
    config: runConfig,
    exec,
    git,
    log,
    journal,
    fetchImpl,
    clock,
    reporter: { writeMorningReport: ({ config: c, runState: rs }) => writeMorningReport({ config: c, runState: rs, generatedAt: clock().toISOString() }) },
    queue,
    runState
  });

  // ---- Stage tool implementations -------------------------------------------------

  const scanDependencies = tool({
    name: "scan_dependencies",
    description: "Run npm audit --json and npm outdated --json on the target repo, prioritize updates, and save the dependency queue.",
    inputSchema: EMPTY_INPUT_SCHEMA,
    execute: async () => {
      const key = StepJournal.key(runId, "scout", "scan");
      const outcome = await journal.runOnce(key, async () => {
        log.info("scout", "scanning target repository", { repo: runConfig.targetRepo });
        const scan = await scanTarget({ exec, repo: runConfig.targetRepo, log, timeoutMs: runConfig.auditTimeoutMs });
        const pkgJson = readPackageJson(runConfig.targetRepo)?.json ?? {};
        const items = prioritize({ audit: scan.audit, outdated: scan.outdated, pkgJson });
        await queue.seed(items);
        writeJsonAtomic(join(config.paths.stateDir, "scan.json"), { scan, items });
        return { scan, items };
      }, { meta: { name: "scout", step: "scan" } });
      if (outcome.cached) log.info("scout", "resuming: reusing completed scan from journal");
      const { scan, items } = outcome.value;
      const top = items.slice(0, 5).map((i) => ({ name: i.name, from: i.current, to: i.latest, priority: i.priorityScore, reasons: i.reasons }));
      log.info("scout", `scan complete: ${items.length} update(s) queued`, { top, notes: scan.notes });
      for (const note of scan.notes) log.warn("scout", note);
      return {
        hasWork: items.length > 0,
        queued: items.length,
        top,
        notes: scan.notes,
        message:
          items.length > 0
            ? `Scanned target repo: ${items.length} dependency update(s) queued (top: ${top.map((t) => t.name).join(", ")}).`
            : "Scanned target repo: no dependency updates found."
      };
    }
  });

  const pickNextPackage = tool({
    name: "pick_next_package",
    description: "Pick the next pending package, create the isolated branch nightshift/dep-<pkg>, and prepare the upgrade plan.",
    inputSchema: EMPTY_INPUT_SCHEMA,
    execute: async () => {
      const result = await planNext({
        queue,
        config: runConfig,
        git,
        log,
        baseBranch,
        state: runState.state
      });
      if (result.hasWork) {
        const planned = runState.state.current;
        await runState.update({ current: { item: planned.item, branch: result.branch, plan: planned.plan, planFile: result.planFile } });
      } else {
        await runState.update({ current: null, stopReason: result.reason ?? null });
      }
      return result;
    }
  });

  const runUpgraderWorker = tool({
    name: "run_upgrader_worker",
    description: "Invoke the coding agent headless on the dependency branch, install dependencies, and run tests.",
    inputSchema: EMPTY_INPUT_SCHEMA,
    execute: async () => {
      const current = runState.state.current;
      if (!current?.item) throw new Error("no planned package to upgrade");
      log.info("upgrader", `starting upgrade stage for ${current.item.name} on ${current.branch}`);
      const result = await upgrader.run({
        item: current.item,
        branch: current.branch,
        plan: readJson(current.planFile, null) ?? undefined,
        runId
      });
      runState.state.current = { ...current, upgradeResult: { ok: result.ok, failedStep: result.failedStep ?? null, summary: result.summary } };
      await runState.update({ current: runState.state.current });
      log[result.ok ? "info" : "warn"]("upgrader", `upgrade stage ${result.ok ? "succeeded" : "failed"} for ${current.item.name}: ${result.summary}`);
      return {
        ok: result.ok,
        package: current.item.name,
        failedStep: result.failedStep ?? null,
        summary: result.summary,
        message: `Upgrader worker: ${result.summary}`
      };
    }
  });

  const verifyAndReport = tool({
    name: "verify_and_report",
    description: "Run gate tests, check the SonarQube Cloud quality gate, commit or discard the upgrade, update queue/state, and write the morning report.",
    inputSchema: EMPTY_INPUT_SCHEMA,
    execute: async () => {
      const current = runState.state.current;
      if (!current?.item) throw new Error("no planned package to gate");
      const upgradeResult = current.upgradeResult ?? { ok: false, summary: "upgrader result missing" };

      // If the worker stage failed (e.g. tirion missing or tests red), record the
      // failure honestly without running gate tests against unchanged code.
      if (!upgradeResult.ok) {
        const marked = await markForcedFailure({
          config: runConfig,
          git,
          log,
          journal,
          queue,
          runState,
          reporter: { writeMorningReport: ({ config: c, runState: rs }) => writeMorningReport({ config: c, runState: rs, generatedAt: clock().toISOString() }) },
          current,
          code: upgradeResult.failedStep === "agent" && /not found/i.test(upgradeResult.summary ?? "") ? "upgrader_not_found" : "upgrader_failed",
          message: `Upgrader worker failed for ${current.item.name}: ${upgradeResult.summary}`,
          runId
        });
        return marked;
      }

      const outcome = await gatekeeper.runGate({ runId, current, baseBranch });
      await runState.update({ current: null });
      const next = runState.state.processed.length > 0 ? `${runState.state.processed.length} package(s) processed` : "no packages processed";
      log.info("gatekeeper", `gate stage finished for ${current.item.name}: ${outcome.status} (${next})`, {
        package: current.item.name,
        status: outcome.status,
        failureCode: outcome.failureCode ?? null,
        sonar: outcome.sonar?.state ?? null,
        done: outcome.done
      });
      return {
        status: outcome.status,
        package: current.item.name,
        done: outcome.done,
        hasMore: outcome.hasMore,
        stopReason: outcome.stopReason,
        message: `${outcome.message} ${outcome.done ? `Stopping: ${outcome.stopReason}.` : "Continuing to the next package."}`
      };
    }
  });

  const writeReport = tool({
    name: "write_morning_report",
    description: "Finalize run state and write the morning report files.",
    inputSchema: EMPTY_INPUT_SCHEMA,
    execute: async () => {
      const queueSummary = queue.summary();
      const finalState = {
        ...runState.state,
        status: "succeeded",
        finishedAt: clock().toISOString(),
        stopReason: queue.nextPending() ? (runState.state.processed.length >= config.maxPackages ? "max_packages_reached" : null) : "queue_empty"
      };
      runState.state = finalState;
      await runState.save();
      const report = writeMorningReport({ config: runConfig, runState: runState.state, generatedAt: clock().toISOString() });
      log.info("reporter", "morning report written", {
        markdown: report.markdown,
        html: report.html,
        counts: queueSummary,
        processed: runState.state.processed
      });
      return {
        ok: true,
        reportMarkdown: report.markdown,
        reportHtml: report.html,
        queue: queueSummary,
        processed: runState.state.processed,
        message: `Night watch complete: ${queueSummary.passed} passed, ${queueSummary.failed} failed, ${queueSummary.pending} pending.`
      };
    }
  });

  const tools = new ToolRegistry();
  for (const t of [scanDependencies, pickNextPackage, runUpgraderWorker, verifyAndReport, writeReport]) tools.register(t);

  const provider = modelProvider ?? buildModelProvider({ config: runConfig, fetchImpl });
  const providers = new ProviderRegistry().register(provider);
  const runtime = new OmegaRuntime({ tools, providers });
  const { workflow, agentSpecs } = buildFourStageWorkflow({ config: runConfig, modelId: provider.id });

  // Test seam: allow tests to hook node starts to simulate a hard kill.
  const onEvent = (event) => {
    if (beforeNode && event.kind === "workflow.step.started") {
      beforeNode(event, { runState, journal, config: runConfig });
    }
  };

  const checkpointStore = new CheckpointStore({ file: config.paths.checkpointFile, clock, logger: null });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: agentSpecs,
    journal: false,
    maxSupersteps: Math.max(30, config.maxPackages * 12 + 10),
    onCheckpoint: (checkpoint, context) => {
      checkpointStore.save(checkpoint, { workflowRunId: context?.workflowRunId, workflowId: context?.workflowId });
      log.debug("checkpoint", `checkpoint saved at superstep ${checkpoint.superstep} (${checkpoint.phase})`, {
        next: checkpoint.nextNodeIds,
        completed: checkpoint.completedNodeIds
      });
    },
    onEvent
  });

  let output;
  try {
    if (resuming) {
      output = await runner.resume(workflow, { input: detected.checkpoint.state.input }, { checkpoint: detected.checkpoint });
    } else {
      output = await runner.run(workflow, {
        input: {
          runId,
          sourceRepo: config.targetRepo,
          workspaceRepo: workspace.repo,
          startedAt: runState.state.startedAt
        }
      });
    }
  } catch (error) {
    log.error("runner", `workflow execution threw: ${error.message}`, { stack: error.stack?.split("\n").slice(0, 6) });
    runState.state = { ...runState.state, status: "failed", error: error.message, finishedAt: clock().toISOString() };
    await runState.save();
    try {
      writeMorningReport({ config: runConfig, runState: runState.state, generatedAt: clock().toISOString() });
    } catch {
      // Best-effort report.
    }
    return { ok: false, status: "failed", error: error.message, runId, resumed: resuming, report: { markdown: config.paths.reportMd, html: config.paths.reportHtml } };
  }

  if (output.status !== "succeeded") {
    const error = output.error ?? `workflow ended with status ${output.status}`;
    log.error("runner", `workflow did not succeed: ${error}`);
    runState.state = { ...runState.state, status: "failed", error, finishedAt: clock().toISOString() };
    await runState.save();
    writeMorningReport({ config: runConfig, runState: runState.state, generatedAt: clock().toISOString() });
    return { ok: false, status: output.status, error, runId, resumed: resuming, steps: output.steps?.map((s) => ({ nodeId: s.nodeId, status: s.status })) };
  }

  if (!existsSync(config.paths.reportMd)) {
    const error = `workflow ended without writing morning report at ${config.paths.reportMd}`;
    log.error("runner", error);
    runState.state = { ...runState.state, status: "failed", error, finishedAt: clock().toISOString() };
    await runState.save();
    return { ok: false, status: "failed", error, runId, resumed: resuming, log: config.paths.logFile };
  }

  log.info("runner", "workflow finished successfully", {
    runId,
    resumed: resuming,
    supersteps: output.supersteps,
    steps: output.steps.map((s) => `${s.nodeId}@${s.superstep}`)
  });

  return {
    ok: true,
    status: "succeeded",
    resumed: resuming,
    runId,
    result: output.output,
    report: { markdown: config.paths.reportMd, html: config.paths.reportHtml },
    log: config.paths.logFile,
    steps: output.steps.map((s) => ({ nodeId: s.nodeId, superstep: s.superstep, status: s.status }))
  };
}

/**
 * Record a gate failure without running tests/Sonar (worker stage failed).
 * Uses the same journaled, idempotent applyOutcome path as the Gatekeeper.
 */
async function markForcedFailure({ config, git, log, journal, queue, runState, reporter, current, code, message, runId }) {
  const { item, branch } = current;
  const key = (step) => StepJournal.key(runId, item.name, branch, step);

  // Clean up the working tree/branch so the next package starts from base.
  await journal.runOnce(key("discard-and-checkout-base"), async () => {
    await git.run(["reset", "--hard", "HEAD"]);
    await git.run(["clean", "-fd", "-e", "node_modules"]);
    const currentBranch = await git.currentBranch();
    if (currentBranch !== config.baseBranch) {
      const result = await git.run(["checkout", config.baseBranch]);
      if (!result.ok) throw new Error(`could not return to ${config.baseBranch}: ${result.stderr.trim() || result.reason}`);
    }
    return { discarded: true };
  }, { meta: { name: item.name, step: "discard", branch } });

  const reason = { code, message };
  const apply = await journal.runOnce(key("apply-outcome"), async () => {
    await queue.markFailed(item.name, { branch, failureCode: code, failureReason: message });
    if (!runState.state.processed.includes(item.name)) runState.state.processed.push(item.name);
    await runState.save();
    writeResultSummary(config, item, { status: "failed", failureCode: code, failureReason: message, message, reasons: [reason], caveats: [message], tests: { ok: false, summary: "upgrader stage failed" }, sonar: { state: "not_run", passed: false, message: "gate not reached because the worker stage failed" } });
    const next = queue.nextPending();
    const maxReached = runState.state.processed.length >= config.maxPackages;
    return { done: maxReached || !next, stopReason: maxReached ? "max_packages_reached" : !next ? "queue_empty" : null, processed: [...runState.state.processed], nextPackage: next?.name ?? null };
  }, { meta: { name: item.name, step: "apply-outcome", branch } });
  if (apply.cached) log.info("gatekeeper", `resuming: outcome for ${item.name} was already applied`);

  log.warn("gatekeeper", message, { package: item.name, code });
  reporter.writeMorningReport({ config, runState });
  return {
    status: "failed",
    package: item.name,
    done: apply.value.done,
    hasMore: !apply.value.done,
    stopReason: apply.value.stopReason,
    failureCode: code,
    message
  };
}

export function writeResultSummary(config, item, summary) {
  const resultsFile = join(config.paths.stateDir, "results.json");
  const results = readJson(resultsFile, { results: {} });
  results.results = results.results ?? {};
  results.results[item.name] = summary;
  results.updatedAt = new Date().toISOString();
  writeJsonAtomic(resultsFile, results);
}

export { compareSemver, installedVersion };
