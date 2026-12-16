import { join } from "node:path";
import { writeJsonAtomic } from "../util/json.js";
import { isMajorUpgrade } from "../semver.js";
import { branchFor } from "./scout.js";

/**
 * Pick the next pending package from the queue. The queue is already ordered
 * by the Scout's priority score; we take the first item that is pending (or
 * was left in_progress by a crash), so a resumed run continues the same work.
 */
export function chooseNext(queueState) {
  const items = Array.isArray(queueState?.items) ? queueState.items : [];
  return items.find((item) => item.status === "pending" || item.status === "in_progress") ?? null;
}

/**
 * Build the upgrade plan and the worker prompt for a package. The plan is
 * persisted as JSON so the morning report, the resumed worker and a human all
 * read the same facts.
 */
export function buildUpgradePlan(item, { branch, baseBranch, testCommand, maxAttempts = 3 }) {
  const major = isMajorUpgrade(item.current, item.latest);
  const steps = [];
  steps.push(`Inspect \`${item.name}\` and read its release notes between ${item.current} and ${item.latest}.`);
  steps.push(`Update \`${item.name}\` to ${item.latest} in package.json (declared range: ${item.declaredRange ?? "not declared directly"}).`);
  steps.push("Refresh package-lock.json and installed dependencies with `npm install --no-audit --no-fund`.");
  steps.push(`Run \`${testCommand}\` and fix every failing test or error the upgrade caused.`);
  if (major) steps.push(`Major version jump ${item.current} -> ${item.latest}: expect breaking API changes and update call sites.`);
  if (item.severity) steps.push(`This update resolves a ${item.severity} security advisory reported by npm audit; confirm the vulnerable code path is gone.`);
  if (item.kind === "dev") steps.push("This is a dev dependency; avoid runtime changes unless the tests require them.");

  const prompt = [
    "You are the Upgrader Worker for DepGuard Night Watch.",
    `Repository: the current working directory. Stay on branch \`${branch}\` (base \`${baseBranch}\`).`,
    "",
    `Task: upgrade dependency \`${item.name}\` from ${item.current} to ${item.latest}.`,
    item.severity
      ? `Security context: npm audit reports a ${item.severity} vulnerability.`
      : "Security context: no advisory reported for this package.",
    "",
    "Steps:",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    "",
    "Rules:",
    "- Make the smallest change that upgrades the package and keeps the project working.",
    "- Do not upgrade unrelated packages.",
    "- Do not commit or switch branches; the Gatekeeper commits after verification.",
    "- Finish with a short summary of files changed, test results, and any caveats."
  ].join("\n");

  return {
    package: item.name,
    from: item.current,
    to: item.latest,
    declaredRange: item.declaredRange ?? null,
    updateType: major ? "major" : item.updateType,
    kind: item.kind,
    severity: item.severity ?? null,
    branch,
    baseBranch,
    testCommand,
    maxAttempts,
    steps,
    prompt,
    createdAt: new Date().toISOString()
  };
}

/**
 * The Planner stage for one pass: pick the next pending package, create (or
 * re-checkout) the isolated branch `nightshift/dep-<pkg>`, persist the plan,
 * and mark the queue item in progress.
 *
 * Idempotent: if the process is killed after this completes but before Omega
 * saves the checkpoint, the Planner runs again for the same in-progress item
 * and recreates the identical plan and branch without incrementing attempts.
 */
export async function planNext({ queue, config, git, log, baseBranch, state }) {
  const item = chooseNext({ items: queue.items });
  if (!item) {
    return { hasWork: false, reason: "queue_empty", message: "No pending dependencies remain." };
  }

  const processed = state.processed ?? [];
  if (processed.length >= config.maxPackages) {
    return {
      hasWork: false,
      reason: "max_packages_reached",
      message: `Reached MAX_PACKAGES=${config.maxPackages} for this run.`
    };
  }

  const branch = item.branch ?? branchFor(item.name, config.branchPrefix);
  const plan = buildUpgradePlan(item, {
    branch,
    baseBranch,
    testCommand: config.testCommand,
    maxAttempts: config.maxPackages
  });
  const planFile = join(config.paths.stateDir, `plan-${branchFor(item.name, "pkg")}.json`);
  writeJsonAtomic(planFile, plan);

  // Create the isolated branch from the base branch. When resuming a package
  // that is already in progress on its branch, keep the working tree exactly
  // as the interrupted worker left it; resetting it would throw away work.
  const onSameBranch = item.status === "in_progress" && (await git.currentBranch()) === branch;
  if (!onSameBranch) await git.ensureBranch(branch, baseBranch);
  if (!state.current || state.current.item.name !== item.name) {
    await queue.markInProgress(item.name, { branch, planFile });
  } else if (item.branch !== branch || item.planFile !== planFile) {
    await queue.update(item.name, { branch, planFile });
  }

  state.current = { item: queue.item(item.name), branch, plan, planFile };
  log.info("planner", `planned upgrade for ${item.name}`, {
    from: item.current,
    to: item.latest,
    updateType: plan.updateType,
    branch,
    planFile,
    resumed: item.status === "in_progress"
  });

  return {
    hasWork: true,
    pkg: item.name,
    from: item.current,
    to: item.latest,
    updateType: plan.updateType,
    kind: plan.kind,
    severity: plan.severity,
    branch,
    planFile,
    prompt: plan.prompt,
    message: `Planned ${item.name} ${item.current} -> ${item.latest} on ${branch}`
  };
}
