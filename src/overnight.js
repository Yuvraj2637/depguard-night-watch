import { join } from "node:path";
import { NightLog } from "./log.js";
import { checkSonarGate } from "./stages/sonar.js";
import { readJson, writeJsonAtomic } from "./util/json.js";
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
    return { state: existing, resumed: true };
  }
  const state = {
    startedAt: new Date(nowMs).toISOString(),
    deadlineMs: nowMs + durationMs,
    deadlineAt: new Date(nowMs + durationMs).toISOString(),
    cycle: 0,
    status: "running"
  };
  writeJsonAtomic(file, state);
  return { state, resumed: false };
}

/**
 * Run DepGuard Night Watch in a crash-safe overnight loop for at least `durationHours`
 * (default 6.5h). Persists its deadline in `runs/state/overnight.json` so a restarted
 * process resumes toward the original morning deadline instead of resetting the clock.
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
    state.cycle += 1;
    writeJsonAtomic(stateFile, state);

    const cycleFresh = state.cycle > 1;
    log.info("overnight", `starting watch cycle ${state.cycle}`, {
      resumeExistingRun: !cycleFresh && resumed
    });

    lastResult = await runShiftFn({
      config,
      fresh: cycleFresh ? true : fresh,
      preserveLog: cycleFresh
    });
    const sonar = await checkSonarFn({ sonar: config.sonar });
    log.info("overnight", `cycle ${state.cycle} complete`, {
      shiftStatus: lastResult?.status ?? "unknown",
      sonarState: sonar?.state ?? "unknown",
      sonarStatus: sonar?.status ?? null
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
  log.info("overnight", `overnight watch ${state.status}`, {
    cycles: state.cycle,
    finishedAt: state.finishedAt
  });

  return { ok: !signal?.aborted, state, lastResult };
}
