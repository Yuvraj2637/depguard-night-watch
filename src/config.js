import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJson } from "./util/json.js";

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Build every path from one runs directory, so tests can isolate runs. */
export function pathsFor(runsDir, root = PROJECT_ROOT) {
  const runs = resolve(runsDir);
  const stateDir = join(runs, "state");
  return {
    root,
    sampleTarget: join(root, "sample-target-app"),
    runsDir: runs,
    stateDir,
    logFile: join(runs, "night-shift.log"),
    reportMd: join(runs, "morning-report.md"),
    reportHtml: join(runs, "morning-report.html"),
    queueFile: join(runs, "dependency-queue.json"),
    prDir: join(runs, "pr-summaries"),
    memoryFile: join(stateDir, "omega-memory.json"),
    checkpointFile: join(stateDir, "checkpoint.json"),
    journalFile: join(stateDir, "journal.json"),
    runStateFile: join(stateDir, "run-state.json")
  };
}

export function defaultPaths(root = PROJECT_ROOT) {
  return pathsFor(resolve(root, "runs"), root);
}

/**
 * Minimal .env reader. Real environment variables win. `node --env-file=.env`
 * is an alternative; this keeps `npm start` working without extra flags.
 */
export function loadDotEnv(file = join(PROJECT_ROOT, ".env"), env = process.env) {
  if (!existsSync(file)) return {};
  const loaded = {};
  for (const rawLine of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim().replace(/^export\s+/, "");
    if (!/^[A-Za-z_]\w*$/.test(key)) continue;
    let value = line.slice(eqIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIndex = value.search(/\s+#/);
      if (commentIndex !== -1) value = value.slice(0, commentIndex).trimEnd();
    }
    loaded[key] = value;
    if (env[key] === undefined) env[key] = value;
  }
  return loaded;
}

export function envFlag(env, name, fallback = false) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function envString(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  return raw.trim();
}

function envNumber(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number, got "${raw}"`);
  return value;
}

/**
 * Build the run configuration from the environment plus caller overrides.
 * Overrides win over environment variables, which win over defaults.
 */
export function loadConfig({ env = process.env, overrides = {}, root = PROJECT_ROOT } = {}) {
  const runsDir = overrides.runsDir ?? envString(env, "NIGHTSHIFT_RUNS_DIR", join(root, "runs"));
  const paths = pathsFor(runsDir, root);
  const targetRepo = resolve(overrides.targetRepo ?? envString(env, "TARGET_REPO_PATH", paths.sampleTarget));

  const config = {
    paths,
    root,
    runsDir: paths.runsDir,
    targetRepo,
    baseBranch: envString(env, "NIGHTSHIFT_BASE_BRANCH", "main"),
    branchPrefix: envString(env, "NIGHTSHIFT_BRANCH_PREFIX", "nightshift/dep"),
    maxPackages: Math.max(1, Math.floor(envNumber(env, "MAX_PACKAGES", 3))),
    testCommand: envString(env, "NIGHTSHIFT_TEST_COMMAND", "npm test"),
    testTimeoutMs: envNumber(env, "NIGHTSHIFT_TEST_TIMEOUT_MS", 180_000),
    auditTimeoutMs: envNumber(env, "NIGHTSHIFT_AUDIT_TIMEOUT_MS", 120_000),

    // Upgrader Worker: the coding agent launched headless on the dependency branch.
    upgraderCommand: envString(env, "NIGHTSHIFT_UPGRADER_COMMAND", "tirion"),
    upgraderTimeoutMs: envNumber(env, "NIGHTSHIFT_UPGRADER_TIMEOUT_MS", 900_000),
    upgraderAccess: envString(env, "NIGHTSHIFT_UPGRADER_ACCESS", "auto"),
    upgraderPermissionMode: envString(env, "NIGHTSHIFT_UPGRADER_PERMISSION_MODE", "allow-and-record"),
    // Fast path: bump package.json + `npm install <pkg>@<target>` first and only
    // invoke the coding agent (Tirion) when tests fail.
    fastPathUpgrade: envFlag(env, "NIGHTSHIFT_FAST_PATH_UPGRADE", true),

    // Model used by the Omega agent steps (planner + gatekeeper reasoning).
    modelProvider: envString(env, "NIGHTSHIFT_MODEL_PROVIDER", "policy"),
    modelName: envString(env, "NIGHTSHIFT_MODEL_NAME", envString(env, "OMEGA_MODEL", "")),
    modelBaseUrl: envString(env, "NIGHTSHIFT_MODEL_BASE_URL", envString(env, "OMEGA_MODEL_BASE_URL", "")),
    modelApiKey: envString(env, "NIGHTSHIFT_MODEL_API_KEY", envString(env, "OMEGA_MODEL_API_KEY", "")),

    sonar: {
      host: envString(env, "SONAR_HOST_URL", "https://sonarcloud.io"),
      token: envString(env, "SONAR_TOKEN", undefined),
      organization: envString(env, "SONAR_ORGANIZATION", "yuvraj2637"),
      projectKey: envString(env, "SONAR_PROJECT_KEY", "Yuvraj2637_depguard-night-watch"),
      branch: envString(env, "SONAR_BRANCH", undefined),
      timeoutMs: envNumber(env, "SONAR_TIMEOUT_MS", 30_000),
      // `strict` requires an explicit OK gate whenever a token is configured;
      // `lenient` blocks only on an actual ERROR/FAIL gate result.
      mode: envString(env, "SONAR_GATE_MODE", "lenient")
    },

    // Skip the coding agent and commits for a quick rehearsal.
    dryRun: envFlag(env, "NIGHTSHIFT_DRY_RUN", false)
  };

  return { ...config, ...overrides, paths, targetRepo };
}

export function readTargetPackage(targetRepo) {
  return readJson(join(targetRepo, "package.json"), undefined);
}
