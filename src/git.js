import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const GIT_IDENTITY = ["-c", "user.name=DepGuard Night Watch", "-c", "user.email=depguard-night-watch@users.noreply.github.com"];

function isIgnoredPath(porcelainLine) {
  const filePath = porcelainLine.slice(3).trim();
  return (
    filePath === "node_modules" ||
    filePath.startsWith("node_modules/") ||
    filePath.includes("/node_modules/") ||
    filePath.endsWith(".DS_Store")
  );
}

/**
 * Git helpers for the target repository. All commands go through the injected
 * runner, and none of them use a shell, so package names and paths are passed
 * as argv entries.
 */
export function createGit({ exec, repo, log = null }) {
  const run = (args, options = {}) => exec("git", ["-C", repo, ...args], { timeoutMs: 60_000, ...options });

  /**
   * True only when `repo` is the root of its *own* git repository. A plain
   * directory nested inside another checkout (e.g. a run workspace inside the
   * project repo) answers `--is-inside-work-tree` with the outer repo, which
   * would make us commit the host project instead of the workspace copy.
   */
  async function isGitRepo() {
    if (!existsSync(join(repo, ".git"))) return false;
    const result = await run(["rev-parse", "--show-toplevel"]);
    if (!result.ok) return false;
    try {
      return realpathSync(result.stdout.trim()) === realpathSync(repo);
    } catch {
      return false;
    }
  }

  async function currentBranch() {
    const result = await run(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!result.ok) return null;
    const name = result.stdout.trim();
    return name === "HEAD" ? null : name;
  }

  async function headExists() {
    const result = await run(["rev-parse", "--verify", "HEAD"]);
    return result.ok;
  }

  async function ensureIdentity() {
    // Best effort: a nested repo has its own config. Commits also pass the
    // identity via `-c`, so a read-only .git/config can never block a commit.
    const name = await run(["config", "user.name"]);
    if (!name.ok || name.stdout.trim() === "") {
      await run(["config", "user.name", "DepGuard Night Watch"]);
    }
    const email = await run(["config", "user.email"]);
    if (!email.ok || email.stdout.trim() === "") {
      await run(["config", "user.email", "depguard-night-watch@users.noreply.github.com"]);
    }
  }

  function ensureGitExclude() {
    const excludeFile = join(repo, ".git", "info", "exclude");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
    const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    const additions = ["node_modules/", ".DS_Store"].filter((entry) => !lines.has(entry));
    if (additions.length === 0) return;
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    writeFileSync(excludeFile, `${existing}${prefix}${additions.join("\n")}\n`, "utf8");
  }

  /**
   * Make sure `repo` is a git repository with at least one commit and a known
   * base branch. The sample target app ships as plain files, so the first run
   * snapshots it as the initial commit instead of failing.
   */
  async function ensureRepo({ baseBranch = "main" } = {}) {
    let created = false;
    if (!(await isGitRepo())) {
      const init = await run(["init", "-b", baseBranch]);
      if (!init.ok) throw new Error(`git init failed in ${repo}: ${init.stderr.trim() || init.reason}`);
      created = true;
      log?.info?.("git", `initialized git repository in ${repo} on ${baseBranch}`);
    }
    ensureGitExclude();
    await ensureIdentity();

    if (!(await headExists())) {
      const add = await run(["add", "-A"]);
      if (!add.ok) throw new Error(`git add failed in ${repo}: ${add.stderr.trim() || add.reason}`);
      const commit = await run([...GIT_IDENTITY, "commit", "-m", "chore: snapshot target repository", "--allow-empty"], { timeoutMs: 60_000 });
      if (!commit.ok) throw new Error(`git initial commit failed in ${repo}: ${commit.stderr.trim() || commit.reason}`);
      created = true;
    }

    let branch = await currentBranch();
    if (!branch) {
      const checkout = await run(["checkout", "-B", baseBranch]);
      if (!checkout.ok) throw new Error(`git checkout ${baseBranch} failed: ${checkout.stderr.trim() || checkout.reason}`);
      branch = baseBranch;
    }
    return { repo, baseBranch: branch, initialized: created, exists: existsSync(join(repo, ".git")) !== false };
  }

  async function branchExists(branch) {
    const result = await run(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return result.ok;
  }

  /**
   * Create or check out the isolated dependency branch. `-B` resets a leftover
   * branch to the base commit, which keeps every package upgrade independent
   * even when a previous run used the same branch name.
   */
  async function ensureBranch(branch, baseBranch) {
    if (!(await branchExists(baseBranch))) throw new Error(`base branch "${baseBranch}" does not exist in ${repo}`);
    const reset = await run(["checkout", "-B", branch, baseBranch]);
    if (!reset.ok) throw new Error(`could not create branch "${branch}" from "${baseBranch}": ${reset.stderr.trim() || reset.reason}`);
    return { branch, baseBranch };
  }

  async function statusPorcelain() {
    const result = await run(["status", "--porcelain"]);
    return result.ok ? result.stdout.split("\n").map((l) => l.trimEnd()).filter(Boolean) : [];
  }

  async function commitAll(message) {
    ensureGitExclude();
    const dirty = (await statusPorcelain()).filter((line) => !isIgnoredPath(line));
    if (dirty.length === 0) return { committed: false, files: [] };
    const add = await run(["add", "-A"]);
    if (!add.ok) throw new Error(`git add failed: ${add.stderr.trim() || add.reason}`);
    const staged = await run(["diff", "--cached", "--name-only"]);
    if (!staged.ok || staged.stdout.trim() === "") return { committed: false, files: [] };
    const commit = await run([...GIT_IDENTITY, "commit", "-m", message]);
    if (!commit.ok) throw new Error(`git commit failed: ${commit.stderr.trim() || commit.reason}`);
    const head = await run(["rev-parse", "--short", "HEAD"]);
    return { committed: true, files: dirty, commit: head.ok ? head.stdout.trim() : null, message };
  }

  async function diffStats(fromRef, toRef) {
    const result = await run(["diff", "--stat", `${fromRef}..${toRef}`]);
    return result.ok ? result.stdout.trim() : "";
  }

  async function logOneline(fromRef, toRef) {
    const result = await run(["log", "--oneline", `${fromRef}..${toRef}`]);
    return result.ok ? result.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  }

  async function changedFiles(fromRef, toRef) {
    const result = await run(["diff", "--name-only", `${fromRef}..${toRef}`]);
    return result.ok ? result.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  }

  return {
    run,
    isGitRepo,
    currentBranch,
    ensureRepo,
    branchExists,
    ensureBranch,
    statusPorcelain,
    commitAll,
    diffStats,
    logOneline,
    changedFiles
  };
}
