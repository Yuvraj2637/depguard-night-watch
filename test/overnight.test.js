import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { runOvernight } from "../src/overnight.js";

test("runOvernight loops until deadline and logs each cycle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nightshift-overnight-"));
  try {
    const config = loadConfig({ overrides: { runsDir: dir } });
    let now = 1_000_000;
    let shifts = 0;

    const result = await runOvernight({
      config,
      fresh: true,
      durationHours: 1 / 3600 * 5, // 5 seconds
      intervalMs: 2000,
      clock: () => now,
      sleepFn: async (ms) => { now += ms; },
      runShiftFn: async () => {
        shifts += 1;
        return { ok: true, status: "succeeded" };
      },
      checkSonarFn: async () => ({ state: "passed", status: "OK" })
    });

    assert.equal(result.ok, true);
    assert.equal(result.state.status, "finished");
    assert.equal(shifts, 4);
    const log = readFileSync(config.paths.logFile, "utf8");
    assert.match(log, /starting overnight watch/);
    assert.match(log, /overnight watch finished/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runOvernight resumes toward the original deadline after a crash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nightshift-overnight-resume-"));
  try {
    const config = loadConfig({ overrides: { runsDir: dir } });
    let now = 5_000_000;
    const ac = new AbortController();

    const first = await runOvernight({
      config,
      fresh: true,
      durationHours: 1 / 3600 * 10, // 10 seconds
      intervalMs: 4000,
      clock: () => now,
      sleepFn: async (ms) => {
        now += ms;
        ac.abort(); // simulate interruption during sleep
      },
      runShiftFn: async () => ({ ok: true, status: "succeeded" }),
      checkSonarFn: async () => ({ state: "passed", status: "OK" }),
      signal: ac.signal
    });
    assert.equal(first.ok, false);
    assert.equal(first.state.status, "aborted");

    // Re-mark running as if hard-killed with SIGKILL, then resume
    const { writeFileSync } = await import("node:fs");
    const statePath = join(config.paths.stateDir, "overnight.json");
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    saved.status = "running";
    writeFileSync(statePath, JSON.stringify(saved));

    const resumed = await runOvernight({
      config,
      fresh: false,
      durationHours: 1 / 3600 * 10,
      intervalMs: 4000,
      clock: () => now,
      sleepFn: async (ms) => { now += ms; },
      runShiftFn: async () => ({ ok: true, status: "succeeded" }),
      checkSonarFn: async () => ({ state: "passed", status: "OK" })
    });

    assert.equal(resumed.ok, true);
    assert.equal(resumed.state.deadlineMs, saved.deadlineMs);
    const log = readFileSync(config.paths.logFile, "utf8");
    assert.match(log, /resuming overnight watch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runOvernight archives cycle 1 commit and PR draft before cycle 2 fails and clears workspace", async () => {
  const { existsSync } = await import("node:fs");
  const { runNightShift } = await import("../src/workflow.js");
  const { createGit } = await import("../src/git.js");
  const { runCommand } = await import("../src/util/command.js");
  const { createFakeExec, fakeSonarFetch, SAMPLE_AUDIT, SAMPLE_OUTDATED } = await import("./helpers.js");

  const dir = mkdtempSync(join(tmpdir(), "nightshift-overnight-archive-"));
  try {
    const config = loadConfig({
      overrides: {
        runsDir: dir,
        maxPackages: 1,
        fastPathUpgrade: false,
        targetRepo: new URL("../sample-target-app", import.meta.url).pathname
      }
    });
    config.sonar = { ...config.sonar, token: "test-token", mode: "lenient" };
    let now = 10_000_000;
    let cycleCall = 0;

    const result = await runOvernight({
      config,
      fresh: true,
      durationHours: 1 / 3600 * 3, // 3 seconds -> 2 cycles at interval 4s
      intervalMs: 4000,
      clock: () => now,
      sleepFn: async (ms) => { now += ms; },
      checkSonarFn: async () => ({ state: "passed", status: "OK" }),
      runShiftFn: async (opts) => {
        cycleCall += 1;
        const exec = createFakeExec({
          audit: SAMPLE_AUDIT,
          outdated: SAMPLE_OUTDATED,
          agentOk: cycleCall === 1 // cycle 1 passes, cycle 2 fails
        });
        return await runNightShift({
          ...opts,
          exec,
          fetchImpl: fakeSonarFetch("OK")
        });
      }
    });

    assert.equal(result.ok, true);
    assert.equal(result.state.cycles.length, 2);

    const cycle1Pr = join(dir, "cycles", "cycle-1", "pr-summaries", "pr-ms.md");
    const cycle1Repo = join(dir, "cycles", "cycle-1", "workspace", "repo");
    assert.equal(existsSync(cycle1Pr), true, "cycle 1 PR draft must survive cycle 2 reset");
    assert.equal(existsSync(join(cycle1Repo, ".git")), true, "cycle 1 workspace git repo must survive cycle 2 reset");

    const git = createGit({ exec: runCommand, repo: cycle1Repo });
    const commits = await git.logOneline("main", "nightshift/dep-ms");
    assert.ok(commits.length >= 1, "cycle 1 upgrade commit must still exist in archived workspace");

    const summary = readFileSync(join(dir, "night-summary.md"), "utf8");
    assert.match(summary, /## Cycle 1/);
    assert.match(summary, /## Cycle 2/);
    assert.match(summary, /✅ \*\*ms\*\* — passed/);
    assert.match(summary, /pr-ms\.md/);
    assert.match(summary, /❌ \*\*ms\*\* — failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runOvernight resumes an interrupted cycle without repeating finished packages", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { runNightShift } = await import("../src/workflow.js");
  const { createFakeExec, fakeSonarFetch, SAMPLE_AUDIT, SAMPLE_OUTDATED } = await import("./helpers.js");

  const dir = mkdtempSync(join(tmpdir(), "nightshift-overnight-interrupt-"));
  try {
    const config = loadConfig({
      overrides: {
        runsDir: dir,
        maxPackages: 2,
        fastPathUpgrade: false,
        targetRepo: new URL("../sample-target-app", import.meta.url).pathname
      }
    });
    mkdirSync(config.paths.stateDir, { recursive: true });
    config.sonar = { ...config.sonar, token: "test-token", mode: "lenient" };
    let now = 20_000_000;
    const workerPackages = [];

    const firstExec = createFakeExec({
      audit: SAMPLE_AUDIT,
      outdated: SAMPLE_OUTDATED,
      onCall: ({ command, args }) => {
        if (command === "tirion") {
          const prompt = args[args.indexOf("--prompt") + 1] ?? "";
          const match = /upgrade dependency `([^`]+)`/.exec(prompt);
          if (match) workerPackages.push(match[1]);
          if (match?.[1] === "picocolors") {
            throw new Error("simulated kill mid-picocolors");
          }
        }
      }
    });

    // Simulate cycle 1 starting, passing ms, and being killed during picocolors.
    writeFileSync(
      join(config.paths.stateDir, "overnight.json"),
      JSON.stringify({
        startedAt: new Date(now).toISOString(),
        deadlineMs: now + 1000,
        deadlineAt: new Date(now + 1000).toISOString(),
        cycle: 1,
        cycles: [],
        status: "running"
      }),
      "utf8"
    );
    await runNightShift({ config, exec: firstExec, fetchImpl: fakeSonarFetch("OK") });
    assert.deepEqual(workerPackages, ["ms", "picocolors"]);

    // Restore checkpoint phase to running as if hard-killed with SIGKILL (no
    // cycle-1 entry in overnight.json's cycles[] yet).
    const ckPath = config.paths.checkpointFile;
    const ck = JSON.parse(readFileSync(ckPath, "utf8"));
    ck.checkpoint.phase = "after_superstep";
    writeFileSync(ckPath, JSON.stringify(ck), "utf8");

    // Resume via runOvernight: ms must NOT be invoked again, and cycle 1 must
    // appear in night-summary.md.
    const resumedPackages = [];
    const resumeExec = createFakeExec({
      audit: SAMPLE_AUDIT,
      outdated: SAMPLE_OUTDATED,
      onCall: ({ command, args }) => {
        if (command === "tirion") {
          const prompt = args[args.indexOf("--prompt") + 1] ?? "";
          const match = /upgrade dependency `([^`]+)`/.exec(prompt);
          if (match) resumedPackages.push(match[1]);
        }
      }
    });

    const resumed = await runOvernight({
      config,
      fresh: false,
      durationHours: 1 / 3600 * 1,
      intervalMs: 1000,
      clock: () => now + 2000,
      sleepFn: async (ms) => { now += ms; },
      checkSonarFn: async () => ({ state: "passed", status: "OK" }),
      runShiftFn: async (opts) => await runNightShift({ ...opts, exec: resumeExec, fetchImpl: fakeSonarFetch("OK") })
    });

    assert.equal(resumed.ok, true);
    assert.equal(resumedPackages.includes("ms"), false, "ms already passed in cycle 1 and must not be repeated on resume");
    const summary = readFileSync(join(dir, "night-summary.md"), "utf8");
    assert.match(summary, /## Cycle 1/);
    assert.match(summary, /✅ \*\*ms\*\* — passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
