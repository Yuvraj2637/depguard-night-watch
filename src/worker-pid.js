import { existsSync, rmSync } from "node:fs";
import { readJson, writeJsonAtomic } from "./util/json.js";

/**
 * Record the spawned coding-agent worker PID so a subsequent resume after a
 * hard kill (`SIGKILL`) can terminate any orphaned process before another
 * worker touches the same workspace repository.
 */
export function recordActiveWorker(file, { pid, command, branch, packageName, startedAt = new Date().toISOString() }) {
  if (!file || !Number.isInteger(pid) || pid <= 0) return;
  writeJsonAtomic(file, { pid, command, branch, packageName, startedAt });
}

/** Remove the active-worker record once the worker exits normally. */
export function clearActiveWorker(file) {
  if (!file || !existsSync(file)) return;
  rmSync(file, { force: true });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * If an active-worker PID file exists from an interrupted run and that process
 * is still running, send SIGTERM, wait briefly, then SIGKILL if still alive.
 * Always removes the PID file afterward.
 */
export async function terminateStaleWorker(file, log = null, { waitMs = 500 } = {}) {
  if (!file) return { cleaned: false };
  const record = readJson(file, null);
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) {
    clearActiveWorker(file);
    return { cleaned: false };
  }

  const { pid, command, branch, packageName } = record;
  if (pid === process.pid || !isPidAlive(pid)) {
    clearActiveWorker(file);
    return { cleaned: false, stalePid: pid };
  }

  log?.warn?.("runner", `terminating orphaned worker process ${pid} before resuming`, {
    pid, command, branch, packageName
  });

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already exited between check and signal.
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await sleep(50);
  }

  let forced = false;
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
      forced = true;
    } catch {
      // Already exited.
    }
  }

  clearActiveWorker(file);
  return { cleaned: true, killedPid: pid, forced };
}
