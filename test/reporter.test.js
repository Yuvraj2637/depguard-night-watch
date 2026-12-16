import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { testConfig } from "./helpers.js";
import { writeJsonAtomic } from "../src/util/json.js";
import { writeMorningReport, reportExists, readReportMd } from "../src/reporter.js";

function seed(config) {
  mkdirSync(config.paths.stateDir, { recursive: true });
  writeJsonAtomic(config.paths.queueFile, {
    version: 1,
    updatedAt: "2026-01-01T00:10:00.000Z",
    items: [
      {
        name: "ms",
        current: "2.0.0",
        latest: "2.1.3",
        updateType: "minor",
        kind: "prod",
        severity: "high",
        status: "passed",
        branch: "nightshift/dep-ms",
        attempts: 1,
        commit: "abc1234",
        prFile: join(config.paths.prDir, "pr-ms.md")
      },
      {
        name: "<script>alert(1)</script>",
        current: "1.0.0",
        latest: "1.1.1",
        updateType: "minor",
        kind: "prod",
        severity: null,
        status: "failed",
        branch: "nightshift/dep-script",
        attempts: 1,
        failureCode: "tests_failed",
        failureReason: "tests failed (exit 1)"
      },
      { name: "leftover", current: "3.0.0", latest: "4.0.0", updateType: "major", kind: "dev", severity: null, status: "pending", branch: null, attempts: 0 }
    ]
  });
  writeJsonAtomic(join(config.paths.stateDir, "results.json"), {
    results: {
      ms: {
        status: "passed",
        commit: "abc1234",
        prFile: join(config.paths.prDir, "pr-ms.md"),
        message: "Gate passed for ms; committed abc1234 on nightshift/dep-ms.",
        reasons: [],
        caveats: [],
        tests: { ok: true, summary: "tests passed" },
        sonar: { state: "passed", status: "OK", message: "SonarQube Cloud quality gate passed for Yuvraj2637_depguard-night-watch.", failing: [] }
      },
      "<script>alert(1)</script>": {
        status: "failed",
        failureCode: "tests_failed",
        failureReason: "tests failed (exit 1)",
        message: "Gate failed for <script>alert(1)</script>: tests failed (exit 1)",
        reasons: [{ code: "tests_failed", message: "tests failed (exit 1)" }],
        caveats: ["Sonar gate skipped: no token"],
        tests: { ok: false, summary: "tests failed (exit 1)" },
        sonar: { state: "passed", status: "OK", message: "gate passed", failing: [] }
      }
    }
  });
}

const runState = {
  runId: "night_test",
  startedAt: "2026-01-01T00:00:00.000Z",
  sourceRepo: "/src/target",
  workspaceRepo: "/tmp/ws",
  baseBranch: "main",
  processed: ["ms", "<script>alert(1)</script>"],
  status: "succeeded"
};

test("writeMorningReport writes both markdown and HTML with honest outcomes", () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", { maxPackages: 2 });
  seed(config);

  const result = writeMorningReport({ config, runState, generatedAt: "2026-01-01T06:00:00.000Z" });
  assert.equal(result.markdown, config.paths.reportMd);
  assert.equal(result.html, config.paths.reportHtml);
  assert.equal(reportExists(config), true);

  const md = readReportMd(config);
  assert.match(md, /^# DepGuard Night Watch — Morning Report/);
  assert.match(md, /Generated: \*\*2026-01-01T06:00:00\.000Z\*\*/);
  assert.match(md, /Yuvraj2637_depguard-night-watch/);
  assert.match(md, /org `yuvraj2637`/);
  assert.match(md, /Packages queued: \*\*3\*\*/);
  assert.match(md, /Passed: \*\*1\*\*/);
  assert.match(md, /Failed: \*\*1\*\*/);
  assert.match(md, /Pending: \*\*1\*\*/);
  assert.match(md, /### ms — ✅ passed/);
  assert.match(md, /Commit: `abc1234`/);
  assert.match(md, /SonarQube Cloud quality gate: \*\*passed\*\* \(OK\)/);
  assert.match(md, /Failure \(tests_failed\): Gate failed for <script>alert\(1\)<\/script>: tests failed \(exit 1\)/);
  assert.match(md, /Caveat: Sonar gate skipped: no token/);
  assert.match(md, /PR summary draft: `.*pr-ms\.md`/);
  assert.match(md, /### leftover — ⏸ pending/);

  const html = readFileSync(config.paths.reportHtml, "utf8");
  assert.match(html, /<title>DepGuard Night Watch — Morning Report<\/title>/);
  assert.match(html, /<span class="badge ok">passed<\/span>/);
  assert.match(html, /<span class="badge bad">failed<\/span>/);
  assert.match(html, /<span class="badge wait">pending<\/span>/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/, "untrusted package name must be escaped");
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("writeMorningReport produces a useful empty report when no packages were queued", () => {
  const config = testConfig(process.env.TMPDIR ?? "/tmp", { maxPackages: 1 });
  mkdirSync(config.paths.stateDir, { recursive: true });
  const result = writeMorningReport({ config, runState: { ...runState, processed: [] }, generatedAt: "2026-01-01T06:00:00.000Z" });
  assert.ok(existsSync(result.markdown));
  const md = readFileSync(result.markdown, "utf8");
  assert.match(md, /No dependency updates were queued on this run/);
  assert.match(md, /Packages queued: \*\*0\*\*/);
  const html = readFileSync(result.html, "utf8");
  assert.match(html, /No dependency updates were queued on this run/);
});
