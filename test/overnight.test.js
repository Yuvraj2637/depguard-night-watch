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
