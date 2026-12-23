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

function isTargetAlive(target) {
  try {
    process.kill(target, 0);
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
 * (or its process group) is still running, send SIGTERM, wait briefly, then
 * SIGKILL if still alive. Always removes the PID file afterward.
 */
export async function terminateStaleWorker(file, log = null, { waitMs = 500 } = {}) {
  if (!file) return { cleaned: false };
  const record = readJson(file, null);
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) {
    clearActiveWorker(file);
    return { cleaned: false };
  }

  const { pid, command, branch, packageName } = record;
  const groupTarget = process.platform !== "win32" ? -pid : pid;
  const target = process.platform !== "win32" && isTargetAlive(groupTarget) ? groupTarget : pid;
  if (pid === process.pid || !isTargetAlive(target)) {
    clearActiveWorker(file);
    return { cleaned: false, stalePid: pid };
  }

  log?.warn?.("runner", `terminating orphaned worker process ${pid} (target ${target}) before resuming`, {
    pid, target, command, branch, packageName
  });

  try {
    process.kill(target, "SIGTERM");
  } catch {
    // Already exited between check and signal.
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isTargetAlive(target)) {
    await sleep(50);
  }

  let forced = false;
  if (isTargetAlive(target)) {
    try {
      process.kill(target, "SIGKILL");
      forced = true;
    } catch {
      // Already exited.
    }
  }

  clearActiveWorker(file);
  return { cleaned: true, killedPid: pid, target, forced };
}
