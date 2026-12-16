import { readFile } from "node:fs/promises";
import ms from "ms";
import pc from "picocolors";

/** Format a duration given in milliseconds for operator-facing log lines. */
export function formatDuration(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) {
    throw new RangeError(`duration must be a non-negative number, got ${milliseconds}`);
  }
  return ms(milliseconds);
}

/** Parse a short duration token such as "250ms", "2s" or "1m" into milliseconds. */
export function parseDuration(text) {
  if (typeof text !== "string" || text.trim() === "") {
    throw new TypeError("duration text must be a non-empty string");
  }
  const value = ms(text.trim());
  if (value === undefined) throw new RangeError(`unrecognized duration: "${text}"`);
  return value;
}

/** One highlighted status line for the night-watch console. */
export function formatStatus(job) {
  const label = job.ok ? pc.green("PASS") : pc.red("FAIL");
  const name = pc.bold(job.name);
  const duration = job.durationMs === undefined ? "" : pc.dim(` (${formatDuration(job.durationMs)})`);
  return `${label} ${name}${duration}`;
}

/** Summarize a batch of job results into pass/fail counts. */
export function summarizeJobs(jobs) {
  const summary = { total: jobs.length, passed: 0, failed: 0, lines: [] };
  for (const job of jobs) {
    if (job.ok) summary.passed += 1;
    else summary.failed += 1;
    summary.lines.push(formatStatus(job));
  }
  return summary;
}

/** Read and parse a JSON file from disk. */
export async function readJsonFile(path) {
  const raw = await readFile(path, "utf8");
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`invalid JSON in ${path}: ${error.message}`);
  }
}
