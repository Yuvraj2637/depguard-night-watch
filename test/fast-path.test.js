import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runNightShift } from "../src/workflow.js";
import { createFakeExec, fakeSonarFetch, testConfig, SAMPLE_AUDIT, SAMPLE_OUTDATED } from "./helpers.js";

test("fast-path upgrade bumps & installs directly and skips Tirion when tests pass", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", {
    maxPackages: 1,
    fastPathUpgrade: true,
    targetRepo: new URL("../sample-target-app", import.meta.url).pathname
  });
  const baseExec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED });
  const exec = async (command, args = [], options = {}) => {
    if (command === "npm" && args[0] === "install" && args.includes("ms@2.1.3")) {
      const lockPath = join(options.cwd, "package-lock.json");
      if (existsSync(lockPath)) {
        const lock = JSON.parse(readFileSync(lockPath, "utf8"));
        if (lock?.packages?.["node_modules/ms"]) lock.packages["node_modules/ms"].version = "2.1.3";
        writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
      }
    }
    const res = await baseExec(command, args, options);
    return res;
  };

  const result = await runNightShift({ config, exec, fetchImpl: fakeSonarFetch("OK") });
  assert.equal(result.ok, true);
  assert.equal(baseExec.calls.filter((c) => c.command === "tirion").length, 0, "should skip Tirion on clean passing bump");

  const md = readFileSync(config.paths.reportMd, "utf8");
  assert.match(md, /Passed: \*\*1\*\*/);
  assert.match(md, /### ms — ✅ passed/);
});

test("fast-path upgrade invokes Tirion with failing test output when bump breaks tests", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", {
    maxPackages: 1,
    fastPathUpgrade: true,
    targetRepo: new URL("../sample-target-app", import.meta.url).pathname
  });
  const baseExec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED });
  let testRuns = 0;
  let capturedPrompt = "";
  const exec = async (command, args = [], options = {}) => {
    if (command === "npm" && args[0] === "install" && args.includes("ms@2.1.3")) {
      const lockPath = join(options.cwd, "package-lock.json");
      if (existsSync(lockPath)) {
        const lock = JSON.parse(readFileSync(lockPath, "utf8"));
        if (lock?.packages?.["node_modules/ms"]) lock.packages["node_modules/ms"].version = "2.1.3";
        writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
      }
      return { ok: true, reason: "ok", exitCode: 0, stdout: "installed", stderr: "", durationMs: 2 };
    }
    if (command === "npm" && args[0] === "test") {
      testRuns += 1;
      if (testRuns === 1) {
        return { ok: false, reason: "exit", exitCode: 1, stdout: "", stderr: "TypeError: ms.parse is not a function", durationMs: 2 };
      }
      return { ok: true, reason: "ok", exitCode: 0, stdout: "pass 8", stderr: "", durationMs: 2 };
    }
    if (command === "tirion") {
      capturedPrompt = args[args.indexOf("--prompt") + 1] ?? "";
      return { ok: true, reason: "ok", exitCode: 0, stdout: "fixed call site", stderr: "", durationMs: 2 };
    }
    return await baseExec(command, args, options);
  };

  const result = await runNightShift({ config, exec, fetchImpl: fakeSonarFetch("OK") });
  assert.equal(result.ok, true);
  assert.match(capturedPrompt, /TypeError: ms\.parse is not a function/, "repair prompt must include failing test output");

  const md = readFileSync(config.paths.reportMd, "utf8");
  assert.match(md, /Passed: \*\*1\*\*/);
});
