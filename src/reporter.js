import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeTextAtomic } from "./util/json.js";

function formatCaveat(caveat) {
  if (typeof caveat === "string") return caveat;
  if (caveat && typeof caveat === "object") {
    return caveat.message ?? caveat.reason ?? JSON.stringify(caveat);
  }
  return String(caveat ?? "");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function statusBadge(status) {
  const s = String(status ?? "unknown");
  if (s === "passed") return "✅ passed";
  if (s === "failed") return "❌ failed";
  if (s === "in_progress") return "⏳ in progress";
  return `⏸ ${s}`;
}

function packageResult(queueItem, result) {
  return {
    name: queueItem.name,
    from: queueItem.current,
    to: queueItem.latest,
    updateType: queueItem.updateType,
    kind: queueItem.kind,
    severity: queueItem.severity,
    status: queueItem.status,
    branch: queueItem.branch,
    attempts: queueItem.attempts ?? 0,
    failureCode: result?.failureCode ?? queueItem.failureCode ?? null,
    failureReason: result?.message ?? queueItem.failureReason ?? null,
    commit: result?.commit ?? queueItem.commit ?? null,
    tests: result?.tests ?? null,
    sonar: result?.sonar ?? null,
    prFile: result?.prFile ?? queueItem.prFile ?? null,
    caveats: result?.caveats ?? [],
    reasons: result?.reasons ?? [],
    message: result?.message ?? null
  };
}

/** Collect everything the morning report needs from disk (so it works after a resume too). */
export function collectReportData({ config, runState, generatedAt = new Date().toISOString() }) {
  const queueMirror = readJson(config.paths.queueFile, null);
  const resultsFile = readJson(join(config.paths.stateDir, "results.json"), { results: {} });
  const scan = readJson(join(config.paths.stateDir, "scan.json"), null);
  const journal = readJson(config.paths.journalFile, { entries: [] });
  const items = Array.isArray(queueMirror?.items) ? queueMirror.items : [];
  const results = resultsFile?.results ?? {};
  const packages = items.map((item) => packageResult(item, results[item.name]));
  const counts = {
    total: items.length,
    passed: items.filter((i) => i.status === "passed").length,
    failed: items.filter((i) => i.status === "failed").length,
    pending: items.filter((i) => i.status === "pending").length,
    inProgress: items.filter((i) => i.status === "in_progress").length
  };
  return {
    generatedAt,
    runId: runState?.runId ?? "unknown",
    startedAt: runState?.startedAt ?? null,
    targetRepo: runState?.sourceRepo ?? config.targetRepo,
    workspaceRepo: runState?.workspaceRepo ?? config.targetRepo,
    baseBranch: runState?.baseBranch ?? config.baseBranch,
    dryRun: Boolean(config.dryRun),
    sonar: {
      projectKey: config.sonar.projectKey,
      organization: config.sonar.organization,
      mode: config.sonar.mode,
      dashboard: `${config.sonar.host.replace(/\/$/, "")}/dashboard?id=${encodeURIComponent(config.sonar.projectKey)}`
    },
    scan: scan
      ? {
          scannedAt: scan.scan?.scannedAt ?? null,
          auditOk: Boolean(scan.scan?.audit?.ok),
          outdatedOk: Boolean(scan.scan?.outdated?.ok),
          notes: scan.scan?.notes ?? [],
          vulnerabilityCount: scan.scan?.audit?.metadata?.vulnerabilities?.total ?? null
        }
      : null,
    counts,
    packages,
    journalEntries: Array.isArray(journal?.entries) ? journal.entries.length : 0,
    paths: {
      log: config.paths.logFile,
      reportMd: config.paths.reportMd,
      reportHtml: config.paths.reportHtml,
      prDir: config.paths.prDir
    }
  };
}

export function renderMarkdown(data) {
  const lines = [];
  lines.push("# DepGuard Night Watch — Morning Report");
  lines.push("");
  lines.push(`Generated: **${data.generatedAt}**`);
  lines.push("");
  lines.push(`- Run ID: \`${data.runId}\``);
  lines.push(`- Target repository: \`${data.targetRepo}\``);
  lines.push(`- Working copy: \`${data.workspaceRepo}\``);
  lines.push(`- Base branch: \`${data.baseBranch}\``);
  lines.push(`- Mode: ${data.dryRun ? "dry-run (no commits, no worker)" : "live"}`);
  lines.push(`- SonarQube Cloud project: \`${data.sonar.projectKey}\` (org \`${data.sonar.organization}\`, gate mode \`${data.sonar.mode}\`)`);
  lines.push(`- SonarQube Cloud dashboard: ${data.sonar.dashboard}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(`- Packages queued: **${data.counts.total}**`);
  lines.push(`- Passed: **${data.counts.passed}**`);
  lines.push(`- Failed: **${data.counts.failed}**`);
  lines.push(`- Pending: **${data.counts.pending}**  •  In progress: **${data.counts.inProgress}**`);
  if (data.scan) {
    lines.push(`- Last scan: ${data.scan.scannedAt ?? "unknown"} (npm audit ${data.scan.auditOk ? "ok" : "unavailable"}, npm outdated ${data.scan.outdatedOk ? "ok" : "unavailable"}${data.scan.vulnerabilityCount !== null ? `, ${data.scan.vulnerabilityCount} vulnerabilities reported` : ""})`);
    for (const note of data.scan.notes) lines.push(`  - Note: ${note}`);
  }
  lines.push("");
  lines.push("## Dependency queue");
  lines.push("");
  if (data.packages.length === 0) {
    lines.push("_No dependency updates were queued on this run._");
  } else {
    lines.push("| # | Package | Update | Type | Kind | Security | Branch | Status | Commit |");
    lines.push("|---|---------|--------|------|------|----------|--------|--------|--------|");
    data.packages.forEach((p, index) => {
      lines.push(
        `| ${index + 1} | \`${p.name}\` | ${p.from} → ${p.to} | ${p.updateType} | ${p.kind} | ${p.severity ?? "—"} | \`${p.branch ?? "—"}\` | ${statusBadge(p.status)} | ${p.commit ? `\`${p.commit}\`` : "—"} |`
      );
    });
    lines.push("");
    lines.push("## Details");
    for (const p of data.packages) {
      lines.push("");
      lines.push(`### ${p.name} — ${statusBadge(p.status)}`);
      lines.push("");
      lines.push(`- Upgrade: \`${p.from}\` → \`${p.to}\` (${p.updateType}, ${p.kind})`);
      if (p.severity) lines.push(`- Security: **${p.severity}** advisory reported by npm audit`);
      lines.push(`- Branch: \`${p.branch ?? "—"}\``);
      if (p.commit) lines.push(`- Commit: \`${p.commit}\``);
      if (p.tests) {
        lines.push(`- Tests: ${p.tests.ok ? "passed" : "failed"}${p.tests.dryRun ? " (dry-run)" : ""}${p.tests.summary ? ` — ${p.tests.summary}` : ""}`);
      }
      if (p.sonar) {
        lines.push(`- SonarQube Cloud quality gate: **${p.sonar.state}**${p.sonar.status ? ` (${p.sonar.status})` : ""} — ${p.sonar.message}`);
        if (Array.isArray(p.sonar.failing) && p.sonar.failing.length > 0) {
          lines.push(`  - Failing conditions: ${p.sonar.failing.map((c) => `${c.metricKey} (actual ${c.actualValue}, threshold ${c.errorThreshold}, ${c.status})`).join("; ")}`);
        }
      }
      if (p.failureCode || p.status === "failed") {
        lines.push(`- Failure (${p.failureCode ?? "unknown"}): ${p.failureReason ?? "no detail recorded"}`);
      }
      for (const caveat of p.caveats ?? []) lines.push(`- Caveat: ${formatCaveat(caveat)}`);
      if (p.prFile) lines.push(`- PR summary draft: \`${p.prFile}\``);
      if (p.message) lines.push(`- Outcome: ${p.message}`);
    }
  }
  lines.push("");
  lines.push("## Artifacts");
  lines.push("");
  lines.push(`- Timestamped log: \`${data.paths.log}\``);
  lines.push(`- HTML report: \`${data.paths.reportHtml}\``);
  lines.push(`- PR summary drafts: \`${data.paths.prDir}\``);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

export function renderHtml(data) {
  const rows = data.packages
    .map((p) => {
      const cls = p.status === "passed" ? "ok" : p.status === "failed" ? "bad" : "wait";
      return `<tr>
  <td><code>${escapeHtml(p.name)}</code></td>
  <td>${escapeHtml(p.from)} → ${escapeHtml(p.to)}</td>
  <td>${escapeHtml(p.updateType)} / ${escapeHtml(p.kind)}</td>
  <td>${escapeHtml(p.severity ?? "—")}</td>
  <td><code>${escapeHtml(p.branch ?? "—")}</code></td>
  <td><span class="badge ${cls}">${escapeHtml(p.status)}</span></td>
  <td>${p.commit ? `<code>${escapeHtml(p.commit)}</code>` : "—"}</td>
  <td>${escapeHtml(p.sonar?.state ?? "—")}</td>
</tr>`;
    })
    .join("\n");

  const details = data.packages
    .map((p) => {
      const lines = [];
      lines.push(`<li><strong>Upgrade:</strong> <code>${escapeHtml(p.from)}</code> → <code>${escapeHtml(p.to)}</code> (${escapeHtml(p.updateType)}, ${escapeHtml(p.kind)})</li>`);
      if (p.severity) lines.push(`<li><strong>Security:</strong> ${escapeHtml(p.severity)} advisory</li>`);
      lines.push(`<li><strong>Branch:</strong> <code>${escapeHtml(p.branch ?? "—")}</code></li>`);
      if (p.commit) lines.push(`<li><strong>Commit:</strong> <code>${escapeHtml(p.commit)}</code></li>`);
      if (p.tests) lines.push(`<li><strong>Tests:</strong> ${p.tests.ok ? "passed" : "failed"}${p.tests.dryRun ? " (dry-run)" : ""} — ${escapeHtml(p.tests.summary ?? "")}</li>`);
      if (p.sonar) lines.push(`<li><strong>Sonar gate:</strong> ${escapeHtml(p.sonar.state)}${p.sonar.status ? ` (${escapeHtml(p.sonar.status)})` : ""} — ${escapeHtml(p.sonar.message)}</li>`);
      if (p.failureCode || p.status === "failed") lines.push(`<li><strong>Failure (${escapeHtml(p.failureCode ?? "unknown")}):</strong> ${escapeHtml(p.failureReason ?? "no detail recorded")}</li>`);
      for (const caveat of p.caveats ?? []) lines.push(`<li><strong>Caveat:</strong> ${escapeHtml(formatCaveat(caveat))}</li>`);
      if (p.prFile) lines.push(`<li><strong>PR summary draft:</strong> <code>${escapeHtml(p.prFile)}</code></li>`);
      if (p.message) lines.push(`<li><strong>Outcome:</strong> ${escapeHtml(p.message)}</li>`);
      return `<div class="card">
  <h3><code>${escapeHtml(p.name)}</code> <span class="badge ${p.status === "passed" ? "ok" : p.status === "failed" ? "bad" : "wait"}">${escapeHtml(p.status)}</span></h3>
  <ul>${lines.join("")}</ul>
</div>`;
    })
    .join("\n");

  const notes = data.scan?.notes?.length
    ? `<ul>${data.scan.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DepGuard Night Watch — Morning Report</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; background: #0e1320; color: #e6ebf5; }
  main { max-width: 1080px; margin: 0 auto; padding: 32px 20px 64px; }
  h1 { margin: 0 0 4px; font-size: 28px; letter-spacing: -0.02em; }
  .sub { color: #9aa7bd; margin-bottom: 24px; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 20px 0 28px; }
  .stat { background: #161d2e; border: 1px solid #263149; border-radius: 10px; padding: 14px 16px; }
  .stat .n { font-size: 26px; font-weight: 700; }
  .stat .l { color: #9aa7bd; font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; }
  table { width: 100%; border-collapse: collapse; margin: 16px 0 28px; font-size: 14px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid #263149; }
  th { color: #9aa7bd; font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; }
  code { background: #1b2438; padding: 1px 5px; border-radius: 4px; font-size: 0.9em; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .badge.ok { background: #123524; color: #6ee7a8; }
  .badge.bad { background: #3a1519; color: #ff8a8a; }
  .badge.wait { background: #332b13; color: #f5d47a; }
  .card { background: #161d2e; border: 1px solid #263149; border-radius: 10px; padding: 14px 18px; margin-bottom: 12px; }
  .card h3 { margin: 0 0 8px; font-size: 16px; }
  .card ul { margin: 0; padding-left: 18px; line-height: 1.6; }
  .meta { color: #9aa7bd; font-size: 13px; line-height: 1.7; }
  a { color: #7cb7ff; }
</style>
</head>
<body>
<main>
  <h1>DepGuard Night Watch</h1>
  <div class="sub">Morning report generated ${escapeHtml(data.generatedAt)} · run <code>${escapeHtml(data.runId)}</code></div>
  <div class="meta">
    <div><strong>Target repository:</strong> <code>${escapeHtml(data.targetRepo)}</code></div>
    <div><strong>Working copy:</strong> <code>${escapeHtml(data.workspaceRepo)}</code></div>
    <div><strong>Base branch:</strong> <code>${escapeHtml(data.baseBranch)}</code> · <strong>Mode:</strong> ${data.dryRun ? "dry-run" : "live"}</div>
    <div><strong>SonarQube Cloud:</strong> <code>${escapeHtml(data.sonar.projectKey)}</code> (org <code>${escapeHtml(data.sonar.organization)}</code>, mode <code>${escapeHtml(data.sonar.mode)}</code>) · <a href="${escapeHtml(data.sonar.dashboard)}">dashboard</a></div>
    ${data.scan ? `<div><strong>Last scan:</strong> ${escapeHtml(data.scan.scannedAt ?? "unknown")} · npm audit ${data.scan.auditOk ? "ok" : "unavailable"} · npm outdated ${data.scan.outdatedOk ? "ok" : "unavailable"}</div>${notes}` : ""}
  </div>
  <div class="stats">
    <div class="stat"><div class="n">${data.counts.total}</div><div class="l">Queued</div></div>
    <div class="stat"><div class="n">${data.counts.passed}</div><div class="l">Passed</div></div>
    <div class="stat"><div class="n">${data.counts.failed}</div><div class="l">Failed</div></div>
    <div class="stat"><div class="n">${data.counts.pending + data.counts.inProgress}</div><div class="l">Remaining</div></div>
  </div>
  <h2>Dependency queue</h2>
  ${data.packages.length === 0 ? "<p><em>No dependency updates were queued on this run.</em></p>" : `<table>
  <thead><tr><th>Package</th><th>Update</th><th>Type / Kind</th><th>Security</th><th>Branch</th><th>Status</th><th>Commit</th><th>Sonar</th></tr></thead>
  <tbody>${rows}</tbody></table>`}
  <h2>Details</h2>
  ${details || "<p><em>Nothing to detail.</em></p>"}
  <h2>Artifacts</h2>
  <ul class="meta">
    <li>Timestamped log: <code>${escapeHtml(data.paths.log)}</code></li>
    <li>Markdown report: <code>${escapeHtml(data.paths.reportMd)}</code></li>
    <li>PR summary drafts: <code>${escapeHtml(data.paths.prDir)}</code></li>
  </ul>
</main>
</body>
</html>
`;
}

/** Render both report files atomically and return their paths. */
export function writeMorningReport({ config, runState, generatedAt = new Date().toISOString() }) {
  const data = collectReportData({ config, runState, generatedAt });
  writeTextAtomic(config.paths.reportMd, renderMarkdown(data));
  writeTextAtomic(config.paths.reportHtml, renderHtml(data));
  return { markdown: config.paths.reportMd, html: config.paths.reportHtml, data };
}

export function reportExists(config) {
  return existsSync(config.paths.reportMd) && existsSync(config.paths.reportHtml);
}

export function readReportMd(config) {
  return existsSync(config.paths.reportMd) ? readFileSync(config.paths.reportMd, "utf8") : null;
}
