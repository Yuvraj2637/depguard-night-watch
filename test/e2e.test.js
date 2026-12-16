import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeExec, fakeSonarFetch, testConfig, SAMPLE_AUDIT, SAMPLE_OUTDATED } from "./helpers.js";
import { runNightShift } from "../src/workflow.js";

test("end-to-end: four stages pass and write logs and reports", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", { maxPackages: 2, targetRepo: new URL("../sample-target-app", import.meta.url).pathname });
  const exec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED });
  const fetchImpl = fakeSonarFetch("OK");

  const result = await runNightShift({ config, exec, fetchImpl });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, "succeeded");

  const queue = JSON.parse(readFileSync(config.paths.queueFile, "utf8"));
  assert.equal(queue.items.length, 2);
  assert.equal(queue.items[0].name, "ms", "vulnerable package is prioritized first");
  assert.ok(queue.items.every((item) => item.status === "passed"), JSON.stringify(queue.items));

  // The tirion worker ran once per package on its own branch.
  const tirionCalls = exec.calls.filter((c) => c.command === "tirion");
  assert.equal(tirionCalls.length, 2);
  for (const call of tirionCalls) {
    assert.equal(call.args[0], "--prompt");
    assert.ok(call.args.includes("--format"));
    assert.ok(call.args.includes("jsonl"));
  }

  // Sonar was queried for the documented project.
  assert.ok(fetchImpl.calls.length >= 1);
  assert.match(fetchImpl.calls[0].url, /projectKey=Yuvraj2637_depguard-night-watch/);
  assert.equal(fetchImpl.calls[0].init.headers.Authorization, "Bearer test-token");

  // Reports and PR drafts exist.
  const md = readFileSync(config.paths.reportMd, "utf8");
  const html = readFileSync(config.paths.reportHtml, "utf8");
  assert.match(md, /DepGuard Night Watch/);
  assert.match(md, /ms/);
  assert.match(html, /DepGuard Night Watch/);
  const prFiles = exec.calls.length > 0 ? existsSync(join(config.paths.prDir, "pr-ms.md")) : false;
  assert.equal(prFiles, true, "PR draft written for passed package");
  assert.match(readFileSync(join(config.paths.prDir, "pr-ms.md"), "utf8"), /upgrade ms/);

  // Log is JSON lines with timestamps.
  const logLines = readFileSync(config.paths.logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(logLines.length > 5);
  assert.ok(logLines.every((l) => typeof l.ts === "string" && l.stage && l.message));
  const stages = new Set(logLines.map((l) => l.stage));
  for (const stage of ["scout", "planner", "upgrader", "sonar", "gatekeeper", "reporter"]) {
    assert.ok(stages.has(stage), `log should include stage ${stage}`);
  }

  // The workspace finished back on main, with commits on the dep branches.
  assert.ok(exec.calls.find((c) => c.command === "tirion"), "tirion worker was invoked");
});

test("end-to-end: failed Sonar gate discards the upgrade and records an honest failure", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", { maxPackages: 1, targetRepo: new URL("../sample-target-app", import.meta.url).pathname });
  const exec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED });
  const fetchImpl = fakeSonarFetch("ERROR");

  const result = await runNightShift({ config, exec, fetchImpl });
  assert.equal(result.ok, true, JSON.stringify(result));

  const results = JSON.parse(readFileSync(join(config.paths.stateDir, "results.json"), "utf8")).results;
  const first = Object.values(results)[0];
  assert.equal(first.status, "failed");
  assert.equal(first.failureCode, "sonar_gate_failed");
  assert.equal(existsSync(join(config.paths.prDir, "pr-ms.md")), false, "no PR draft on failure");
  const md = readFileSync(config.paths.reportMd, "utf8");
  assert.match(md, /failed/i);
  assert.match(md, /sonar_gate_failed/);
});

test("end-to-end: missing SONAR_TOKEN is recorded as a caveat, not a pass", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", {
    maxPackages: 1,
    targetRepo: new URL("../sample-target-app", import.meta.url).pathname,
    sonar: { token: undefined, mode: "lenient" }
  });
  const exec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED });
  const result = await runNightShift({ config, exec, fetchImpl: fakeSonarFetch("OK") });
  assert.equal(result.ok, true);
  const md = readFileSync(config.paths.reportMd, "utf8");
  assert.match(md, /Caveat: Sonar gate skipped/);
  assert.match(md, /SONAR_TOKEN/);
});

test("end-to-end: failed worker test run is reported honestly", async () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", { maxPackages: 1, targetRepo: new URL("../sample-target-app", import.meta.url).pathname });
  const exec = createFakeExec({ audit: SAMPLE_AUDIT, outdated: SAMPLE_OUTDATED, testOk: false });
  const result = await runNightShift({ config, exec, fetchImpl: fakeSonarFetch("OK") });
  assert.equal(result.ok, true);
  const results = JSON.parse(readFileSync(join(config.paths.stateDir, "results.json"), "utf8")).results;
  const first = Object.values(results)[0];
  assert.equal(first.status, "failed");
  assert.match(first.failureReason, /tests failed/);
});
