import { copyFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { NightLog } from "./log.js";
import { checkSonarGate } from "./stages/sonar.js";
import { readJson, writeJsonAtomic, writeTextAtomic } from "./util/json.js";
import { runNightShift } from "./workflow.js";

const DEFAULT_DURATION_HOURS = 6.5;
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    }
  });
}

function loadOrInitOvernightState({ file, durationMs, fresh, nowMs }) {
  const existing = fresh ? null : readJson(file, null);
  if (existing && typeof existing.deadlineMs === "number" && existing.status === "running") {
    if (!Array.isArray(existing.cycles)) existing.cycles = [];
    return { state: existing, resumed: true };
  }
  const state = {
    startedAt: new Date(nowMs).toISOString(),
    deadlineMs: nowMs + durationMs,
    deadlineAt: new Date(nowMs + durationMs).toISOString(),
    cycle: 0,
    cycles: [],
    status: "running"
  };
  writeJsonAtomic(file, state);
  return { state, resumed: false };
}

/**
 * Archive a completed cycle's reports, PR drafts, results and workspace
 * (including `.git`) into `runs/cycles/cycle-<n>/` using a temp dir + rename.
 * Never overwrites an existing archive directory, so a retry after a crash
 * cannot replace a complete archive with a partly cleared run.
 */
export function archiveCycle(config, cycleNumber, log = null) {
  const cyclesRoot = join(config.paths.runsDir, "cycles");
  const targetDir = join(cyclesRoot, `cycle-${cycleNumber}`);
  if (existsSync(targetDir)) {
    return { archived: false, alreadyExists: true, dir: targetDir };
  }

  const workspaceDir = join(config.paths.runsDir, "workspace");
  const hasArtifacts =
    existsSync(config.paths.reportMd) ||
    existsSync(config.paths.reportHtml) ||
    existsSync(config.paths.prDir) ||
    existsSync(workspaceDir);
  if (!hasArtifacts) {
    return { archived: false, empty: true, dir: targetDir };
  }

  const tmpDir = join(cyclesRoot, `cycle-${cycleNumber}.tmp`);
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });

  if (existsSync(config.paths.reportMd)) {
    copyFileSync(config.paths.reportMd, join(tmpDir, "morning-report.md"));
  }
  if (existsSync(config.paths.reportHtml)) {
    copyFileSync(config.paths.reportHtml, join(tmpDir, "morning-report.html"));
  }
  if (existsSync(config.paths.prDir)) {
    cpSync(config.paths.prDir, join(tmpDir, "pr-summaries"), { recursive: true });
  }
  if (existsSync(workspaceDir)) {
    cpSync(workspaceDir, join(tmpDir, "workspace"), { recursive: true });
  }
  const resultsFile = join(config.paths.stateDir, "results.json");
  if (existsSync(resultsFile)) {
    copyFileSync(resultsFile, join(tmpDir, "results.json"));
  }

  renameSync(tmpDir, targetDir);
  log?.info?.("overnight", `archived cycle ${cycleNumber} artifacts`, { dir: targetDir });
  return { archived: true, dir: targetDir };
}

function collectCyclePackages(config, archiveDir) {
  const results =
    readJson(join(archiveDir, "results.json"), null)?.results ??
    readJson(join(config.paths.stateDir, "results.json"), null)?.results ??
    {};
  const queue = readJson(config.paths.queueFile, null)?.items ?? [];
  const names = new Set([...Object.keys(results), ...queue.map((item) => item.name)]);
  const packages = [];
  for (const name of names) {
    const res = results[name] ?? {};
    const q = queue.find((item) => item.name === name) ?? {};
    const status = res.status ?? q.status ?? "unknown";
    const commit = res.commit ?? q.commit ?? null;
    const rawPr = res.prFile ?? q.prFile ?? null;
    const archivedPr = rawPr ? join(archiveDir, "pr-summaries", basename(rawPr)) : null;
    const prPath = archivedPr && existsSync(archivedPr) ? archivedPr : rawPr;
    const workspaceCommitPath = commit ? join(archiveDir, "workspace", "repo") : null;
    packages.push({
      name,
      status,
      commit,
      prPath,
      workspaceCommitPath,
      failureReason: res.failureReason ?? q.failureReason ?? null
    });
  }
  return packages;
}

export function writeNightSummary(config, state) {
  const summaryFile = join(config.paths.runsDir, "night-summary.md");
  const lines = [];
  lines.push("# DepGuard Night Watch — Overnight Summary");
  lines.push("");
  lines.push(`- Started: **${state.startedAt}**`);
  lines.push(`- Deadline: **${state.deadlineAt}**`);
  lines.push(`- Status: **${state.status}**`);
  lines.push(`- Cycles recorded: **${state.cycles.length}**`);
  lines.push("");

  if (state.cycles.length === 0) {
    lines.push("No cycles completed yet.");
  } else {
    for (const cycle of state.cycles) {
      lines.push(`## Cycle ${cycle.cycle}`);
      lines.push("");
      lines.push(`- Completed: ${cycle.completedAt}`);
      lines.push(`- Shift status: **${cycle.shiftStatus}**`);
      lines.push(`- SonarQube Cloud: **${cycle.sonarState}**${cycle.sonarStatus ? ` (${cycle.sonarStatus})` : ""}`);
      lines.push(`- Archive: \`${cycle.archiveDir}\``);
      lines.push("");
      if (!cycle.packages || cycle.packages.length === 0) {
        lines.push("- No package results recorded for this cycle.");
      } else {
        for (const pkg of cycle.packages) {
          const icon = pkg.status === "passed" ? "✅" : pkg.status === "failed" ? "❌" : "⏸";
          const details = [];
          if (pkg.commit) details.push(`commit \`${pkg.commit}\``);
          if (pkg.workspaceCommitPath) details.push(`workspace \`${pkg.workspaceCommitPath}\``);
          if (pkg.prPath) details.push(`PR draft \`${pkg.prPath}\``);
          if (pkg.failureReason) details.push(pkg.failureReason);
          lines.push(`- ${icon} **${pkg.name}** — ${pkg.status}${details.length ? ` (${details.join(", ")})` : ""}`);
        }
      }
      lines.push("");
    }
  }

  writeTextAtomic(summaryFile, `${lines.join("\n")}\n`);
  return summaryFile;
}

/**
 * Run DepGuard Night Watch in a crash-safe overnight loop for at least `durationHours`
 * (default 6.5h). Persists its deadline and per-cycle summaries in
 * `runs/state/overnight.json`, archives every cycle into `runs/cycles/cycle-<n>/`
 * before the next cycle clears `runs/`, and writes `runs/night-summary.md`.
 */
export async function runOvernight({
  config,
  fresh = false,
  durationHours = DEFAULT_DURATION_HOURS,
  intervalMs = DEFAULT_INTERVAL_MS,
  sleepFn = sleep,
  runShiftFn = runNightShift,
  checkSonarFn = checkSonarGate,
  clock = () => Date.now(),
  signal
} = {}) {
  const durationMs = Math.max(0, durationHours * 60 * 60 * 1000);
  const stateFile = join(config.paths.stateDir, "overnight.json");
  const log = new NightLog({ file: config.paths.logFile, clock: () => new Date(clock()), alsoConsole: true });
  const { state, resumed } = loadOrInitOvernightState({
    file: stateFile,
    durationMs,
    fresh,
    nowMs: clock()
  });

  log.info("overnight", resumed ? "resuming overnight watch" : "starting overnight watch", {
    startedAt: state.startedAt,
    deadlineAt: state.deadlineAt,
    intervalMs,
    completedCycles: state.cycle
  });

  let lastResult = null;
  while (!signal?.aborted) {
    const unfinishedCycle =
      state.cycle > 0 && !state.cycles.some((entry) => entry.cycle === state.cycle);

    if (!unfinishedCycle) {
      // Safety net: if a previous cycle finished before a crash and was not yet
      // archived before the next fresh reset, archive it now without overwriting.
      if (state.cycle > 0) {
        archiveCycle(config, state.cycle, log);
      }
      state.cycle += 1;
      writeJsonAtomic(stateFile, state);
    }

    const cycleFresh = !unfinishedCycle && state.cycle > 1;
    log.info("overnight", unfinishedCycle ? `resuming unfinished watch cycle ${state.cycle}` : `starting watch cycle ${state.cycle}`, {
      resumeExistingRun: unfinishedCycle || (!cycleFresh && resumed)
    });

    lastResult = await runShiftFn({
      config,
      fresh: unfinishedCycle ? false : cycleFresh ? true : fresh,
      preserveLog: unfinishedCycle || cycleFresh
    });
    const sonar = await checkSonarFn({ sonar: config.sonar });
    const archive = archiveCycle(config, state.cycle, log);
    const packages = collectCyclePackages(config, archive.dir);

    state.cycles.push({
      cycle: state.cycle,
      completedAt: new Date(clock()).toISOString(),
      shiftStatus: lastResult?.status ?? "unknown",
      sonarState: sonar?.state ?? "unknown",
      sonarStatus: sonar?.status ?? null,
      archiveDir: archive.dir,
      packages
    });
    writeJsonAtomic(stateFile, state);
    writeNightSummary(config, state);

    log.info("overnight", `cycle ${state.cycle} complete`, {
      shiftStatus: lastResult?.status ?? "unknown",
      sonarState: sonar?.state ?? "unknown",
      sonarStatus: sonar?.status ?? null,
      archiveDir: archive.dir
    });

    const remainingMs = state.deadlineMs - clock();
    if (remainingMs <= 0) break;

    const waitMs = Math.min(intervalMs, remainingMs);
    log.info("overnight", "sleeping until next watch cycle", {
      waitMs,
      remainingMs,
      nextCycleAt: new Date(clock() + waitMs).toISOString()
    });
    await sleepFn(waitMs, signal);
  }

  state.status = signal?.aborted ? "aborted" : "finished";
  state.finishedAt = new Date(clock()).toISOString();
  writeJsonAtomic(stateFile, state);
  writeNightSummary(config, state);
  log.info("overnight", `overnight watch ${state.status}`, {
    cycles: state.cycle,
    finishedAt: state.finishedAt
  });

  return { ok: !signal?.aborted, state, lastResult };
}
