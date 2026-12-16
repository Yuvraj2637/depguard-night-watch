import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DependencyQueue, QUEUE_TAG } from "../src/queue.js";
import { StepJournal } from "../src/journal.js";

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "ns-queue-"));
}

function scanned(name, extra = {}) {
  return {
    name,
    current: "1.0.0",
    wanted: "1.0.0",
    latest: "1.1.0",
    declaredRange: "1.0.0",
    kind: "prod",
    severity: null,
    updateType: "minor",
    priorityScore: 18,
    reasons: ["minor"],
    branch: null,
    status: "pending",
    attempts: 0,
    ...extra
  };
}

test("queue is persisted through Omega memory and mirrored to JSON", async () => {
  const root = tempRoot();
  const memoryFile = join(root, "state", "omega-memory.json");
  const mirrorFile = join(root, "queue.json");
  const queue = new DependencyQueue({ memoryFile, mirrorFile });
  await queue.load();
  assert.deepEqual(queue.items, []);

  await queue.seed([scanned("ms"), scanned("picocolors")]);
  assert.equal(queue.summary().total, 2);
  assert.equal(queue.summary().pending, 2);
  assert.ok(existsSync(memoryFile), "Omega memory file was written");
  assert.ok(existsSync(mirrorFile), "JSON mirror was written");
  assert.equal(JSON.parse(readFileSync(mirrorFile, "utf8")).items.length, 2);

  // A fresh process loads the same ordered queue back from memory.
  const reloaded = new DependencyQueue({ memoryFile, mirrorFile });
  await reloaded.load();
  assert.deepEqual(reloaded.items.map((i) => i.name), ["ms", "picocolors"]);
  assert.ok(reloaded.record.tags.includes(QUEUE_TAG));
});

test("markInProgress is idempotent for an item already in progress", async () => {
  const root = tempRoot();
  const queue = new DependencyQueue({ memoryFile: join(root, "memory.json"), mirrorFile: join(root, "queue.json") });
  await queue.load();
  await queue.seed([scanned("ms")]);

  await queue.markInProgress("ms", { branch: "nightshift/dep-ms" });
  await queue.markInProgress("ms", { branch: "nightshift/dep-ms" });
  const ms = queue.item("ms");
  assert.equal(ms.status, "in_progress");
  assert.equal(ms.attempts, 1);
  assert.equal(ms.branch, "nightshift/dep-ms");

  await queue.markPassed("ms", { commit: "abc1234", prFile: "pr-ms.md" });
  assert.equal(queue.item("ms").status, "passed");
  assert.equal(queue.item("ms").commit, "abc1234");
  assert.equal(queue.summary().passed, 1);
  assert.equal(queue.nextPending(), null);
});

test("rescanning preserves terminal results and keeps finished history", async () => {
  const root = tempRoot();
  const memoryFile = join(root, "memory.json");
  const queue = new DependencyQueue({ memoryFile });
  await queue.load();
  await queue.seed([scanned("ms"), scanned("picocolors")]);
  await queue.markFailed("ms", { failureCode: "tests_failed", failureReason: "tests failed (exit 1)", branch: "nightshift/dep-ms" });

  const rescanned = await queue.seed([scanned("ms"), scanned("eslint")]);
  const ms = rescanned.items.find((i) => i.name === "ms");
  assert.equal(ms.status, "failed");
  assert.equal(ms.failureCode, "tests_failed");
  assert.ok(!rescanned.items.some((i) => i.name === "picocolors"), "a dropped pending package no longer appears in the queue");
  assert.equal(rescanned.items.find((i) => i.name === "eslint").status, "pending");
  assert.equal(rescanned.items.find((i) => i.name === "eslint").latest, "1.1.0");
});

test("StepJournal runs a keyed operation once and survives a reload", async () => {
  const root = tempRoot();
  const file = join(root, "journal.json");
  let calls = 0;
  const journal = new StepJournal({ file });
  const key = StepJournal.key("run_1", "ms", "nightshift/dep-ms", "agent");

  const first = await journal.runOnce(key, async () => {
    calls += 1;
    return { ok: true, summary: "agent done" };
  }, { meta: { name: "ms", step: "agent" } });
  assert.equal(first.cached, false);
  assert.equal(first.value.summary, "agent done");
  assert.equal(calls, 1);

  const second = await journal.runOnce(key, async () => {
    calls += 1;
    return { ok: true, summary: "should not run" };
  });
  assert.equal(second.cached, true);
  assert.equal(second.value.summary, "agent done");
  assert.equal(calls, 1);

  // New process, same file: the stored result is reused.
  const reloaded = new StepJournal({ file });
  const third = await reloaded.runOnce(key, async () => {
    calls += 1;
    return { ok: true };
  });
  assert.equal(third.cached, true);
  assert.equal(calls, 1);
  assert.equal(reloaded.get(key).status, "done");
  assert.equal(reloaded.get(key).step, "agent");
});

test("StepJournal retries an operation that threw instead of caching the failure", async () => {
  const root = tempRoot();
  const journal = new StepJournal({ file: join(root, "journal.json") });
  const key = StepJournal.key("run_2", "ms", "nightshift/dep-ms", "tests");
  let attempts = 0;

  await assert.rejects(
    () => journal.runOnce(key, async () => {
      attempts += 1;
      throw new Error("worker crashed");
    }),
    /worker crashed/
  );
  assert.equal(journal.get(key).status, "failed");
  assert.match(journal.get(key).error, /worker crashed/);

  const retried = await journal.runOnce(key, async () => {
    attempts += 1;
    return { ok: true };
  });
  assert.equal(retried.cached, false);
  assert.equal(attempts, 2);
  assert.equal(journal.get(key).status, "done");
});

test("StepJournal keys are deterministic and distinct per step", () => {
  const a = StepJournal.key("run", "ms", "nightshift/dep-ms", "agent");
  const b = StepJournal.key("run", "ms", "nightshift/dep-ms", "agent");
  const c = StepJournal.key("run", "ms", "nightshift/dep-ms", "install");
  const d = StepJournal.key("run", "picocolors", "nightshift/dep-picocolors", "agent");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
});
