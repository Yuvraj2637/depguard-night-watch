import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatDuration,
  parseDuration,
  formatStatus,
  summarizeJobs,
  readJsonFile
} from "../src/index.js";

test("formatDuration renders milliseconds in long form", () => {
  assert.equal(formatDuration(250), "250ms");
  assert.equal(formatDuration(2000), "2s");
  assert.equal(formatDuration(90_000), "2m");
});

test("formatDuration rejects negative and non-finite input", () => {
  assert.throws(() => formatDuration(-1), RangeError);
  assert.throws(() => formatDuration(Number.NaN), RangeError);
  assert.throws(() => formatDuration(Number.POSITIVE_INFINITY), RangeError);
});

test("parseDuration understands common short tokens", () => {
  assert.equal(parseDuration("250ms"), 250);
  assert.equal(parseDuration("2s"), 2000);
  assert.equal(parseDuration("1.5m"), 90_000);
  assert.equal(parseDuration("1h"), 3_600_000);
});

test("parseDuration rejects empty and unrecognized input", () => {
  assert.throws(() => parseDuration(""), TypeError);
  assert.throws(() => parseDuration("   "), TypeError);
  assert.throws(() => parseDuration(null), TypeError);
  assert.throws(() => parseDuration("soon"), RangeError);
});

test("formatStatus includes PASS/FAIL, name, and duration when given", () => {
  const pass = formatStatus({ name: "lint", ok: true, durationMs: 1500 });
  assert.match(pass, /PASS/);
  assert.match(pass, /lint/);
  assert.match(pass, /1s|2s/);
  const fail = formatStatus({ name: "test", ok: false });
  assert.match(fail, /FAIL/);
  assert.match(fail, /test/);
  assert.doesNotMatch(fail, /undefined/);
});

test("summarizeJobs counts passes and failures and keeps one line per job", () => {
  const summary = summarizeJobs([
    { name: "install", ok: true, durationMs: 1000 },
    { name: "test", ok: true, durationMs: 250 },
    { name: "audit", ok: false }
  ]);
  assert.equal(summary.total, 3);
  assert.equal(summary.passed, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.lines.length, 3);
  assert.match(summary.lines[2], /FAIL audit/);
});

test("readJsonFile parses a valid JSON file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sample-target-"));
  const file = join(dir, "config.json");
  await writeFile(file, JSON.stringify({ retries: 3, enabled: true }), "utf8");
  assert.deepEqual(await readJsonFile(file), { retries: 3, enabled: true });
});

test("readJsonFile reports invalid JSON with the file path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sample-target-"));
  const file = join(dir, "broken.json");
  await writeFile(file, "{ not json", "utf8");
  await assert.rejects(() => readJsonFile(file), /invalid JSON in .*broken\.json/);
});
