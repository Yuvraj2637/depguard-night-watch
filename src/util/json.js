import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Create a directory (and its parents) if it does not exist. */
export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Read and parse a JSON file, returning `fallback` when it is missing or unreadable. */
export function readJson(file, fallback = undefined) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return fallback;
    throw error;
  }
}

/**
 * Write JSON so that a crash never leaves a half-written file: write a sibling
 * temp file, flush it, then rename it over the target. `rename` is atomic on a
 * POSIX filesystem, so readers see either the old file or the new one.
 */
export function writeJsonAtomic(file, value, { space = 2 } = {}) {
  ensureDir(dirname(file));
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, space)}\n`, "utf8");
  renameSync(temp, file);
  return file;
}

/** Write a text file atomically, with the same temp-then-rename guarantee. */
export function writeTextAtomic(file, text) {
  ensureDir(dirname(file));
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, file);
  return file;
}

/** Parse JSON text, returning `undefined` instead of throwing. */
export function tryParseJson(text) {
  if (typeof text !== "string" || text.trim() === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Remove a file if it exists; returns whether it was removed. */
export function removeFile(file) {
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

/** A stable ISO timestamp for logs and reports. */
export function nowIso(clock = () => new Date()) {
  return clock().toISOString();
}
