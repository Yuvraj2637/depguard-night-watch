import { spawn } from "node:child_process";

/**
 * Run a command with a timeout and capture its output. Never throws on a
 * non-zero exit: the caller decides what an exit code means. A timeout or a
 * missing binary comes back as `{ ok: false, reason }` instead of an exception,
 * which is what a crash-safe stage needs.
 *
 * Commands are passed as an argv array (never a shell string) except where a
 * shell is explicitly requested, so package names cannot inject commands.
 */
export async function runCommand(command, args = [], options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    timeoutMs = 120_000,
    input,
    shell = false,
    maxOutputBytes = 4_000_000,
    signal,
    onSpawn = null
  } = options;

  const startedAt = Date.now();
  return await new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        ...(signal ? { signal } : {})
      });
    } catch (error) {
      resolvePromise({ ok: false, reason: "spawn_error", error: error.message, command, args, cwd, exitCode: null, stdout: "", stderr: "", durationMs: 0 });
      return;
    }

    if (typeof onSpawn === "function" && child.pid) {
      try {
        onSpawn(child);
      } catch {
        // Tracking callback must never break command execution.
      }
    }

    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          if (process.platform !== "win32" && child.pid) {
            try {
              process.kill(-child.pid, "SIGKILL");
              return;
            } catch {
              // Fall back to direct child kill below.
            }
          }
          child.kill("SIGKILL");
        }, timeoutMs)
      : undefined;

    child.stdout.on("data", (chunk) => {
      if (stdoutBytes < maxOutputBytes) {
        stdout.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr.on("data", (chunk) => {
      if (stderrBytes < maxOutputBytes) {
        stderr.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise({
        ok: false,
        reason: error.code === "ENOENT" ? "not_found" : "spawn_error",
        error: error.message,
        command,
        args,
        cwd,
        exitCode: null,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        durationMs: Date.now() - startedAt
      });
    });

    child.on("close", (code, signalName) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const out = Buffer.concat(stdout).toString("utf8");
      const err = Buffer.concat(stderr).toString("utf8");
      resolvePromise({
        ok: !timedOut && code === 0,
        reason: timedOut ? "timeout" : code === 0 ? "ok" : "exit",
        command,
        args,
        cwd,
        exitCode: code,
        signal: signalName ?? null,
        stdout: out,
        stderr: err,
        durationMs: Date.now() - startedAt
      });
    });

    if (input !== undefined && input !== null) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

/** Run a command and return only its trimmed stdout, or `undefined` on failure. */
export async function runQuiet(command, args, options) {
  const result = await runCommand(command, args, options);
  return result.ok ? result.stdout.trim() : undefined;
}
