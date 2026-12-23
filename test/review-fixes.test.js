import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runNightShift } from "../src/workflow.js";
import { createGit } from "../src/git.js";
import { runCommand } from "../src/util/command.js";
import { recordActiveWorker, terminateStaleWorker } from "../src/worker-pid.js";
import { createFakeExec, fakeSonarFetch, testConfig, SAMPLE_AUDIT, SAMPLE_OUTDATED } from "./helpers.js";

test("no-op coding agent fails gate with version_not_upgraded instead of false pass", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", {
    maxPackages: 1,
    targetRepo: new URL("../sample-target-app", import.meta.url).pathname
  });
  const baseExec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED });
  const noopExec = async (command, args = [], options = {}) => {
    if (command === "tirion") {
      return { ok: true, reason: "ok", exitCode: 0, stdout: "did nothing", stderr: "", durationMs: 2 };
    }
    return await baseExec(command, args, options);
  };
  const fetchImpl = fakeSonarFetch("OK");

  const result = await runNightShift({ config, exec: noopExec, fetchImpl });
  assert.equal(result.ok, true);

  const results = JSON.parse(readFileSync(join(config.paths.stateDir, "results.json"), "utf8")).results;
  assert.equal(results.ms.status, "failed");
  assert.equal(results.ms.failureCode, "version_not_upgraded");
  assert.equal(existsSync(join(config.paths.prDir, "pr-ms.md")), false);
});

test("partial upgrade below target version fails gate with version_not_upgraded", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", {
    maxPackages: 1,
    targetRepo: new URL("../sample-target-app", import.meta.url).pathname
  });
  const baseExec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED });
  const partialExec = async (command, args = [], options = {}) => {
    if (command === "tirion") {
      // Bump ms from 2.0.0 to 2.0.1 instead of exact target 2.1.3.
      const pkgPath = join(options.cwd, "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      pkg.dependencies.ms = "^2.0.1";
      writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
      const lockPath = join(options.cwd, "package-lock.json");
      if (existsSync(lockPath)) {
        const lock = JSON.parse(readFileSync(lockPath, "utf8"));
        if (lock?.packages?.["node_modules/ms"]) lock.packages["node_modules/ms"].version = "2.0.1";
        if (lock?.dependencies?.ms) lock.dependencies.ms.version = "2.0.1";
        writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
      }
      return { ok: true, reason: "ok", exitCode: 0, stdout: "partial bump", stderr: "", durationMs: 2 };
    }
    return await baseExec(command, args, options);
  };

  const result = await runNightShift({ config, exec: partialExec, fetchImpl: fakeSonarFetch("OK") });
  assert.equal(result.ok, true);

  const results = JSON.parse(readFileSync(join(config.paths.stateDir, "results.json"), "utf8")).results;
  assert.equal(results.ms.status, "failed");
  assert.equal(results.ms.failureCode, "version_not_upgraded");
  assert.match(results.ms.failureReason, /expected exact target 2\.1\.3/);
  assert.equal(existsSync(join(config.paths.prDir, "pr-ms.md")), false);
});

test("SonarQube Cloud query does not send unpushed local dependency branch", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", {
    maxPackages: 1,
    targetRepo: new URL("../sample-target-app", import.meta.url).pathname
  });
  const exec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED });
  const fetchImpl = fakeSonarFetch("OK");

  await runNightShift({ config, exec, fetchImpl });
  assert.equal(fetchImpl.calls.length, 1);
  assert.doesNotMatch(fetchImpl.calls[0].url, /branch=nightshift/);
});

test("failed upgrade cleans up untracked junk file before next package runs", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", {
    maxPackages: 2,
    targetRepo: new URL("../sample-target-app", import.meta.url).pathname
  });
  const baseExec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED });
  let firstCall = true;
  const dirtyExec = async (command, args = [], options = {}) => {
    if (command === "tirion" && firstCall) {
      firstCall = false;
      // Fail the first package (ms) while leaving behind an untracked junk file.
      writeFileSync(join(options.cwd, "junk-from-failed-ms.txt"), "leaked", "utf8");
      return { ok: false, reason: "exit", exitCode: 1, stdout: "", stderr: "boom", durationMs: 2 };
    }
    return await baseExec(command, args, options);
  };

  await runNightShift({ config, exec: dirtyExec, fetchImpl: fakeSonarFetch("OK") });

  const git = createGit({ exec: runCommand, repo: join(config.paths.runsDir, "workspace", "repo") });
  const filesOnPicocolors = await git.changedFiles("main", "nightshift/dep-picocolors");
  assert.equal(filesOnPicocolors.includes("junk-from-failed-ms.txt"), false, "untracked junk from failed ms run must not leak into picocolors commit");
});

test("git.commitAll excludes node_modules from commits", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", {
    targetRepo: new URL("../sample-target-app", import.meta.url).pathname
  });
  const repo = join(config.paths.runsDir, "repo-nm");
  mkdirSync(join(repo, "node_modules", "fake-pkg"), { recursive: true });
  writeFileSync(join(repo, "package.json"), '{"name":"nm-test"}\n', "utf8");
  writeFileSync(join(repo, "node_modules", "fake-pkg", "index.js"), "module.exports = 1;\n", "utf8");

  const git = createGit({ exec: runCommand, repo });
  await git.ensureRepo({ baseBranch: "main" });
  writeFileSync(join(repo, "node_modules", "fake-pkg", "extra.js"), "module.exports = 2;\n", "utf8");

  const result = await git.commitAll("should skip node_modules");
  assert.equal(result.committed, false);
});

test("terminateStaleWorker kills orphaned process and removes pid file", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", {
    targetRepo: new URL("../sample-target-app", import.meta.url).pathname
  });
  const pidFile = join(config.paths.stateDir, "active-worker.json");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  await new Promise((resolve) => child.once("spawn", resolve));

  recordActiveWorker(pidFile, {
    pid: child.pid,
    command: "node",
    branch: "nightshift/dep-ms",
    packageName: "ms"
  });
  assert.equal(existsSync(pidFile), true);

  const cleaned = await terminateStaleWorker(pidFile);
  assert.equal(cleaned.cleaned, true);
  assert.equal(cleaned.killedPid, child.pid);
  assert.equal(existsSync(pidFile), false);
});

test("working agent commits upgrade cleanly even when .gitignore ignores node_modules", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", {
    maxPackages: 1,
    targetRepo: new URL("../sample-target-app", import.meta.url).pathname
  });
  const baseExec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED });
  const workingExec = async (command, args = [], options = {}) => {
    if (command === "tirion") {
      // Also create an ignored node_modules entry to prove `git add -A` never fails on it.
      mkdirSync(join(options.cwd, "node_modules", "ms"), { recursive: true });
      writeFileSync(join(options.cwd, "node_modules", "ms", "index.js"), "module.exports = () => 1;\n", "utf8");
    }
    return await baseExec(command, args, options);
  };

  const result = await runNightShift({ config, exec: workingExec, fetchImpl: fakeSonarFetch("OK") });
  assert.equal(result.ok, true);

  const repo = join(config.paths.runsDir, "workspace", "repo");
  const git = createGit({ exec: runCommand, repo });
  const changed = await git.changedFiles("main", "nightshift/dep-ms");
  assert.ok(changed.includes("package.json"), "commit must include package.json");
  assert.equal(changed.some((f) => f.includes("node_modules")), false, "commit must exclude node_modules");

  const md = readFileSync(config.paths.reportMd, "utf8");
  assert.match(md, /Passed: \*\*1\*\*/);
  assert.match(md, /### ms — ✅ passed/);
});
