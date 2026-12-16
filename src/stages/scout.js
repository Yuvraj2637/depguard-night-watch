import { parseNpmJson } from "../util/npm.js";
import { compareSemver, isMajorUpgrade, isMinorUpgrade } from "../semver.js";

const SEVERITY_SCORE = { critical: 100, high: 60, moderate: 30, low: 10, info: 1 };

function declaredRange(pkgJson, name) {
  return (
    pkgJson?.dependencies?.[name] ??
    pkgJson?.devDependencies?.[name] ??
    pkgJson?.optionalDependencies?.[name] ??
    pkgJson?.peerDependencies?.[name] ??
    null
  );
}

export function dependencyKind(pkgJson, name) {
  if (pkgJson?.dependencies?.[name] !== undefined) return "prod";
  if (pkgJson?.devDependencies?.[name] !== undefined) return "dev";
  if (pkgJson?.optionalDependencies?.[name] !== undefined) return "optional";
  if (pkgJson?.peerDependencies?.[name] !== undefined) return "peer";
  return null;
}

function auditSeverities(auditJson) {
  const byPackage = new Map();
  for (const [name, vuln] of Object.entries(auditJson?.vulnerabilities ?? {})) {
    const severity = String(vuln?.severity ?? "low").toLowerCase();
    byPackage.set(name, {
      severity,
      score: SEVERITY_SCORE[severity] ?? 1,
      via: Array.isArray(vuln?.via)
        ? vuln.via.slice(0, 5).map((v) => (typeof v === "string" ? v : v?.title ?? v?.url ?? v?.name ?? "advisory"))
        : [],
      range: vuln?.range ?? null,
      fixAvailable: Boolean(vuln?.fixAvailable)
    });
  }
  return byPackage;
}

/**
 * Run `npm audit --json` and `npm outdated --json` against the target repo.
 * Both exit non-zero when there is something to report, so the JSON body is
 * parsed regardless of exit status. A missing lockfile is not fatal: the Scout
 * records that fact and falls back to declared package.json ranges.
 */
export async function scanTarget({ exec, repo, log = null, timeoutMs = 120_000, env = process.env }) {
  const npmEnv = {
    ...env,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    NO_COLOR: "1"
  };

  const [auditRun, outdatedRun] = await Promise.all([
    exec("npm", ["audit", "--json", "--no-fund"], { cwd: repo, timeoutMs, env: npmEnv }),
    exec("npm", ["outdated", "--json"], { cwd: repo, timeoutMs, env: npmEnv })
  ]);

  const auditJson = parseNpmJson(auditRun.stdout);
  const outdatedJson = parseNpmJson(outdatedRun.stdout);
  const notes = [];
  if (auditRun.reason === "not_found" || outdatedRun.reason === "not_found") notes.push("npm is not installed on PATH");
  if (auditRun.reason === "timeout") notes.push("npm audit timed out");
  if (outdatedRun.reason === "timeout") notes.push("npm outdated timed out");
  if (!auditJson) notes.push(`npm audit produced no JSON (${auditRun.reason}, exit ${auditRun.exitCode})`);
  if (!outdatedJson) {
    notes.push(
      outdatedRun.ok || outdatedRun.exitCode === 0
        ? "npm outdated reported no updates"
        : `npm outdated produced no JSON (${outdatedRun.reason}, exit ${outdatedRun.exitCode})`
    );
  }

  return {
    repo,
    scannedAt: new Date().toISOString(),
    audit: {
      ok: Boolean(auditJson),
      exitCode: auditRun.exitCode,
      metadata: auditJson?.metadata ?? null,
      vulnerabilities: auditJson?.vulnerabilities ?? {}
    },
    outdated: {
      ok: Boolean(outdatedJson),
      exitCode: outdatedRun.exitCode,
      packages: outdatedJson ?? {}
    },
    notes
  };
}

/**
 * Turn npm reports plus the target package.json into one prioritized queue.
 *
 * Ordering (highest first), then package name for a stable tie-break:
 *   1. known vulnerabilities, by severity (critical > high > moderate > low)
 *   2. major-version jumps (more risk, scheduled earlier)
 *   3. production dependencies before dev dependencies
 *   4. bigger version jumps first
 */
export function prioritize({ audit, outdated, pkgJson }) {
  const severityByPackage = auditSeverities(audit?.ok ? audit : null);
  const outdatedPackages = outdated?.ok ? outdated.packages ?? {} : {};
  const names = new Set([...Object.keys(outdatedPackages), ...severityByPackage.keys()]);
  const items = [];

  for (const name of names) {
    const info = outdatedPackages[name] ?? {};
    if (info.error) {
      // npm reports registry lookup errors inline; do not pretend there is an upgrade.
      continue;
    }
    const pkgRange = declaredRange(pkgJson, name);
    const current = String(info.current ?? pkgRange ?? "0.0.0");
    const wanted = String(info.wanted ?? current);
    const latest = String(info.latest ?? wanted);
    const from = current;
    const target = latest;

    const vuln = severityByPackage.get(name) ?? null;
    const major = isMajorUpgrade(from, target);
    const minor = !major && isMinorUpgrade(from, target);
    const kind = dependencyKind(pkgJson, name) ?? (info.dependent ? "transitive" : "unknown");
    const direction = compareSemver(target, from);

    const reasons = [];
    if (vuln) reasons.push(`security:${vuln.severity}`);
    if (major) reasons.push("major");
    else if (minor) reasons.push("minor");
    else if (direction > 0) reasons.push("patch");
    else reasons.push("downgrade-or-reinstall");

    if (!vuln && direction <= 0 && info.latest === undefined) {
      // Not outdated and no advisory: nothing to do.
      continue;
    }

    const priorityScore =
      (vuln?.score ?? 0) +
      (major ? 25 : minor ? 10 : 5) +
      (kind === "prod" ? 8 : kind === "dev" ? 4 : 1);

    items.push({
      name,
      current: from,
      wanted,
      latest: target,
      declaredRange: pkgRange,
      kind,
      severity: vuln?.severity ?? null,
      vulnerability: vuln ? { severity: vuln.severity, via: vuln.via, range: vuln.range, fixAvailable: vuln.fixAvailable } : null,
      updateType: major ? "major" : minor ? "minor" : direction > 0 ? "patch" : "reinstall",
      priorityScore,
      reasons,
      branch: null,
      status: "pending",
      attempts: 0
    });
  }

  items.sort((a, b) => b.priorityScore - a.priorityScore || a.name.localeCompare(b.name));
  return items.map((item, index) => ({ ...item, rank: index + 1 }));
}

/** Convert a package name (including scoped names) into a branch-safe fragment. */
export function branchFragment(name) {
  return String(name)
    .replace(/^@/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

/** The isolated branch for a dependency: `nightshift/dep-<pkg>` by default. */
export function branchFor(name, prefix = "nightshift/dep") {
  return `${prefix.replace(/\/+$/, "")}-${branchFragment(name)}`;
}
