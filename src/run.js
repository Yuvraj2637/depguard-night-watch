#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT, loadConfig, loadDotEnv } from "./config.js";
import { readJson } from "./util/json.js";
import { runNightShift, detectResume } from "./workflow.js";
import { runOvernight } from "./overnight.js";

/** Parse CLI flags. Keeps it dependency-free and predictable. */
export function parseArgs(argv) {
  const options = {
    fresh: false,
    status: false,
    help: false,
    overnight: false,
    durationHours: 6.5,
    intervalMs: 30 * 60 * 1000,
    configOverrides: {}
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--fresh") options.fresh = true;
    else if (arg === "--status") options.status = true;
    else if (arg === "--overnight") options.overnight = true;
    else if (arg === "--duration-hours") options.durationHours = Number(argv[++i]);
    else if (arg === "--interval-ms") options.intervalMs = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--dry-run") options.configOverrides.dryRun = true;
    else if (arg === "--runs-dir") options.configOverrides.runsDir = argv[++i];
    else if (arg === "--target") options.configOverrides.targetRepo = argv[++i];
    else if (arg === "--max-packages") options.configOverrides.maxPackages = Number(argv[++i]);
    else if (arg === "--sonar-mode") options.configOverrides.sonar = { mode: argv[++i] };
    else if (arg === "--model-provider") options.configOverrides.modelProvider = argv[++i];
    else {
      console.error(`Unknown argument: ${arg}`);
      options.help = true;
    }
  }
  return options;
}

function usage() {
  return `DepGuard Night Watch — crash-safe overnight dependency upgrades

Usage: node src/run.js [options]

Options:
  --fresh                discard saved checkpoint/state and start a new run
  --status               print saved run state, queue and checkpoint summary
  --overnight            run in a crash-safe watch loop for 6.5 hours (for unattended night shift)
  --duration-hours <n>   override overnight watch duration in hours (default 6.5)
  --interval-ms <ms>     sleep interval between overnight cycles (default 1800000)
  --dry-run              skip the coding agent and commits; still scans, plans, tests and reports
  --runs-dir <dir>       where runs/, state, logs and reports are written (default ./runs)
  --target <dir>         target repository to upgrade (default ./sample-target-app)
  --max-packages <n>     how many packages to process in one run (default 3)
  --sonar-mode <mode>    strict | lenient (default lenient)
  --model-provider <p>   policy (offline default) | openai-compatible
  -h, --help             show this help

Environment: copy .env.example to .env and edit. Real environment variables
override .env; see README.md for every key.`;
}

function printStatus(config) {
  const state = readJson(config.paths.runStateFile, null)?.state ?? null;
  const checkpoint = readJson(config.paths.checkpointFile, null);
  const queue = readJson(config.paths.queueFile, null);
  const journal = readJson(config.paths.journalFile, { entries: [] });
  const scan = readJson(join(config.paths.stateDir, "scan.json"), null);
  const results = readJson(join(config.paths.stateDir, "results.json"), { results: {} });
  const reportExists = existsSync(config.paths.reportMd) && existsSync(config.paths.reportHtml);

  console.log("DepGuard Night Watch — run status");
  console.log("==================================");
  console.log(`Runs directory:   ${config.paths.runsDir}`);
  console.log(`Target repo:      ${config.targetRepo}`);
  console.log(`Dry run:          ${config.dryRun}`);
  console.log(`Sonar project:    ${config.sonar.projectKey} (org ${config.sonar.organization}, gate mode ${config.sonar.mode})`);
  console.log(`Model provider:   ${config.modelProvider}`);
  if (!state) {
    console.log("Run state:        not started");
    return;
  }
  console.log(`Run ID:           ${state.runId}`);
  console.log(`Status:           ${state.status}${state.stopReason ? ` (${state.stopReason})` : ""}`);
  console.log(`Started:          ${state.startedAt}`);
  console.log(`Finished:         ${state.finishedAt ?? "—"}`);
  console.log(`Processed:        ${(state.processed ?? []).join(", ") || "none"}`);
  console.log(`Running packages: ${queue?.items?.length ?? 0} in queue; ${(state.processed ?? []).length} processed this run`);
  if (queue?.items?.length) {
    for (const item of queue.items) {
      const res = results?.results?.[item.name];
      console.log(`  - ${item.name}: ${item.status} (${item.current} -> ${item.latest})${res?.failureCode ? ` [${res.failureCode}]` : ""}`);
    }
  }
  if (scan) {
    console.log(`Last scan:        ${scan.scan?.scannedAt ?? "unknown"} (${scan.items?.length ?? 0} queued)`);
    for (const note of scan.scan?.notes ?? []) console.log(`  note: ${note}`);
  }
  console.log(`Journal entries:  ${journal?.entries?.length ?? 0}`);
  if (checkpoint?.checkpoint) {
    const ck = checkpoint.checkpoint;
    console.log(`Checkpoint:       ${ck.phase} at superstep ${ck.superstep} (${checkpoint.savedAt})`);
    console.log(`  next nodes:     ${ck.nextNodeIds?.join(", ") || "—"}`);
    console.log(`  completed:      ${ck.completedNodeIds?.join(", ") || "—"}`);
  }
  const resume = detectResume(config.paths);
  console.log(`Resumable:        ${resume.resumable ? "yes — run `npm start` to resume" : resume.alreadyFinished ? "no — last run finished" : "no"}`);
  console.log(`Morning report:   ${reportExists ? config.paths.reportMd : "not written"}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return 0;
  }
  loadDotEnv(join(PROJECT_ROOT, ".env"));
  const env = process.env;
  const config = loadConfig({ env, overrides: options.configOverrides });
  if (options.configOverrides.sonar) config.sonar = { ...config.sonar, ...options.configOverrides.sonar };

  if (options.status) {
    printStatus(config);
    return 0;
  }

  if (options.overnight) {
    const overnight = await runOvernight({
      config,
      fresh: options.fresh,
      durationHours: options.durationHours,
      intervalMs: options.intervalMs
    });
    console.log("");
    console.log(`Overnight watch ${overnight.state.status} after ${overnight.state.cycle} cycle(s).`);
    console.log(`Morning report: ${config.paths.reportMd}\nHTML report:    ${config.paths.reportHtml}`);
    return overnight.ok ? 0 : 1;
  }

  const result = await runNightShift({ config, fresh: options.fresh });
  console.log("");
  if (result.ok) {
    console.log(`Night watch ${result.status === "already_finished" ? "was already finished" : result.resumed ? "resumed and finished" : "finished"} (${result.runId ?? "no run"}).`);
    if (result.report?.markdown) console.log(`Morning report: ${result.report.markdown}\n` + `HTML report:    ${result.report.html}`);
    if (result.result?.message) console.log(result.result.message);
    return 0;
  }
  console.error(`Night watch failed: ${result.error ?? result.status}`);
  return 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exitCode = 1;
  });
