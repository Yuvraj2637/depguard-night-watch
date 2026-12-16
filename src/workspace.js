import { mkdirSync, writeFileSync, copyFileSync, existsSync, rmSync, readdirSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { compareSemver } from "./semver.js";

/**
 * Parse a simple shell-like command string ("npm test", `node --test "a b"`).
 * Used for configured test/install commands, not untrusted input.
 */
export function splitCommand(command) {
  const parts = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(command)) !== null) parts.push(match[1] ?? match[2] ?? match[3]);
  if (parts.length === 0) throw new Error("empty command");
  return parts;
}

/**
 * Prepare a writable working copy of the target repository for a run. The
 * project never edits the checked-in sample app; overnight upgrades happen in
 * an isolated workspace (default `<runs>/workspace/repo`) so a half-finished
 * upgrade cannot dirty the user's tree.
 */
export function prepareWorkspace({ targetRepo, runsDir, reset = false, log = null }) {
  const workspaceRoot = join(runsDir, "workspace");
  const repo = join(workspaceRoot, "repo");
  if (reset && existsSync(workspaceRoot)) rmSync(workspaceRoot, { recursive: true, force: true });
  mkdirSync(workspaceRoot, { recursive: true });

  if (!existsSync(join(repo, "package.json"))) {
    copyTree(targetRepo, repo, new Set(["node_modules", ".git"]));
    log?.info?.("workspace", `copied target repository into ${repo}`, { from: targetRepo });
  }
  return { workspaceRoot, repo };
}

function copyTree(from, to, skip) {
  mkdirSync(to, { recursive: true });
  for (const entry of safeReaddir(from)) {
    if (skip.has(entry)) continue;
    const src = join(from, entry);
    const dest = join(to, entry);
    const stat = safeStat(src);
    if (!stat) continue;
    if (stat.isDirectory()) copyTree(src, dest, skip);
    else if (stat.isFile()) copyFileSync(src, dest);
  }
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function safeStat(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** Read and parse the package.json of a repository. */
export function readPackageJson(repo) {
  try {
    const text = readFileSync(join(repo, "package.json"), "utf8");
    const parsed = JSON.parse(text);
    return { text, json: parsed };
  } catch {
    return null;
  }
}

/**
 * Replace (or add) a dependency's declared range in package.json, preserving
 * 2-space indentation and a trailing newline. Returns the previous range and
 * the section it lived in, or null if the package was not declared.
 */
export function setDeclaredDependency(repo, name, newRange) {
  const read = readPackageJson(repo);
  if (!read) throw new Error(`no readable package.json in ${repo}`);
  const { json } = read;
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = json[section];
    if (deps && Object.prototype.hasOwnProperty.call(deps, name)) {
      const previous = deps[name];
      deps[name] = newRange;
      writeFileSync(join(repo, "package.json"), `${JSON.stringify(json, null, 2)}\n`, "utf8");
      return { previous, section };
    }
  }
  return null;
}

/**
 * What to write into package.json for an upgrade: keep the existing range
 * prefix style (`^`, `~`, or an exact pin) so the change matches the
 * project's conventions. Returns null when there is no declared range.
 */
export function rangeForUpgrade({ previousRange, targetVersion }) {
  if (!previousRange) return null;
  const trimmed = String(previousRange).trim();
  if (/^\d+\.\d+\.\d+/.test(trimmed)) return targetVersion;
  const prefixMatch = /^([\^~])/.exec(trimmed);
  return `${prefixMatch ? prefixMatch[1] : "^"}${targetVersion}`;
}

/**
 * Scan a workspace's package.json + package-lock.json for the versions that
 * are actually installed, which is what makes the report evidence rather than
 * a guess. Falls back to the declared range when there is no lockfile entry.
 */
export function installedVersion(repo, name) {
  const pkg = readPackageJson(repo)?.json;
  const lockPath = join(repo, "package-lock.json");
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8"));
      const entry =
        lock?.packages?.[`node_modules/${name}`] ??
        lock?.dependencies?.[name];
      if (entry?.version) return { version: entry.version, source: "package-lock.json" };
    } catch {
      // fall through to declared range
    }
  }
  const declared =
    pkg?.dependencies?.[name] ??
    pkg?.devDependencies?.[name] ??
    pkg?.optionalDependencies?.[name] ??
    pkg?.peerDependencies?.[name];
  return declared ? { version: declared, source: "package.json" } : null;
}

/** Compare two installed versions; true when `after` is strictly newer than `before`. */
export function isVersionIncreased(before, after) {
  if (!before || !after) return false;
  return compareSemver(after, before) > 0;
}

export function writeRunFile(dir, name, content) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, content, "utf8");
  return file;
}
