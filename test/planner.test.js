import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseNext, buildUpgradePlan, planNext } from "../src/stages/planner.js";
import { DependencyQueue } from "../src/queue.js";
import { loadConfig } from "../src/config.js";

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "ns-planner-"));
}

function item(overrides = {}) {
  return {
    name: "ms",
    current: "2.0.0",
    latest: "2.1.3",
    wanted: "2.0.0",
    declaredRange: "2.0.0",
    kind: "prod",
    severity: "high",
    updateType: "minor",
    status: "pending",
    attempts: 0,
    ...overrides
  };
}

test("chooseNext returns the first pending or interrupted item", () => {
  assert.equal(chooseNext({ items: [] }), null);
  assert.equal(chooseNext(null), null);
  assert.equal(chooseNext({ items: [{ name: "a", status: "passed" }, { name: "b", status: "pending" }] }).name, "b");
  assert.equal(chooseNext({ items: [{ name: "a", status: "failed" }, { name: "b", status: "in_progress" }] }).name, "b");
});

test("buildUpgradePlan captures the upgrade steps and a worker prompt", () => {
  const plan = buildUpgradePlan(item(), { branch: "nightshift/dep-ms", baseBranch: "main", testCommand: "npm test", maxAttempts: 3 });
  assert.equal(plan.package, "ms");
  assert.equal(plan.from, "2.0.0");
  assert.equal(plan.to, "2.1.3");
  assert.equal(plan.updateType, "minor");
  assert.equal(plan.branch, "nightshift/dep-ms");
  assert.equal(plan.baseBranch, "main");
  assert.equal(plan.testCommand, "npm test");
  assert.ok(plan.steps.length >= 4);
  assert.match(plan.prompt, /upgrade dependency `ms` from 2\.0\.0 to 2\.1\.3/);
  assert.match(plan.prompt, /nightshift\/dep-ms/);
  assert.match(plan.prompt, /npm test/);
  assert.match(plan.prompt, /security|Security/i);
  assert.doesNotMatch(plan.prompt, /Major version jump/);

  const major = buildUpgradePlan(item({ current: "1.0.0", latest: "2.0.0" }), {
    branch: "nightshift/dep-ms",
    baseBranch: "main",
    testCommand: "npm test"
  });
  assert.equal(major.updateType, "major");
  assert.match(major.prompt, /Major version jump 1\.0\.0 -> 2\.0\.0/);
});

test("planNext picks the next package, creates its branch once and marks it in progress", async () => {
  const root = tempRoot();
  const config = loadConfig({ env: { PATH: process.env.PATH }, overrides: { runsDir: join(root, "runs"), maxPackages: 3 } });
  const queue = new DependencyQueue({ memoryFile: config.paths.memoryFile, mirrorFile: config.paths.queueFile });
  await queue.load();
  await queue.seed([item(), item({ name: "picocolors", current: "1.0.0", latest: "1.1.1", severity: null })]);
  const state = { processed: [] };

  let branch = "main";
  const ensured = [];
  const git = {
    currentBranch: async () => branch,
    ensureBranch: async (name, base) => {
      ensured.push([name, base]);
      branch = name;
    }
  };
  const log = { info() {}, warn() {}, error() {} };

  const first = await planNext({ queue, config, git, log, baseBranch: "main", state });
  assert.equal(first.hasWork, true);
  assert.equal(first.pkg, "ms");
  assert.equal(first.branch, "nightshift/dep-ms");
  assert.deepEqual(ensured, [["nightshift/dep-ms", "main"]]);
  assert.equal(queue.item("ms").status, "in_progress");
  assert.equal(queue.item("ms").attempts, 1);
  assert.equal(queue.item("ms").branch, "nightshift/dep-ms");
  assert.equal(state.current.item.name, "ms");
  assert.equal(state.current.branch, "nightshift/dep-ms");
  const planOnDisk = JSON.parse(readFileSync(state.current.planFile, "utf8"));
  assert.equal(planOnDisk.prompt, first.prompt);

  // Re-running the Planner for the same in-progress item is idempotent:
  // no second branch reset, no inflated attempt counter.
  const again = await planNext({ queue, config, git, log, baseBranch: "main", state });
  assert.equal(again.hasWork, true);
  assert.equal(again.pkg, "ms");
  assert.equal(ensured.length, 1);
  assert.equal(queue.item("ms").attempts, 1);
});

test("planNext reports empty queue and max packages without touching git", async () => {
  const root = tempRoot();
  const config = loadConfig({ env: { PATH: process.env.PATH }, overrides: { runsDir: join(root, "runs"), maxPackages: 1 } });
  const queue = new DependencyQueue({ memoryFile: config.paths.memoryFile, mirrorFile: config.paths.queueFile });
  await queue.load();
  await queue.seed([item()]);
  await queue.markPassed("ms");
  const git = { currentBranch: async () => "main", ensureBranch: async () => assert.fail("should not create a branch") };
  const log = { info() {}, warn() {}, error() {} };

  const empty = await planNext({ queue, config, git, log, baseBranch: "main", state: { processed: [] } });
  assert.equal(empty.hasWork, false);
  assert.equal(empty.reason, "queue_empty");

  await queue.seed([item(), item({ name: "picocolors" })]);
  const maxed = await planNext({ queue, config, git, log, baseBranch: "main", state: { processed: ["ms"] } });
  assert.equal(maxed.hasWork, false);
  assert.equal(maxed.reason, "max_packages_reached");
});
