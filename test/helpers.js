import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { runNightShift } from "../src/workflow.js";
import { runCommand } from "../src/util/command.js";

/** Minimal in-memory stand-in for `runCommand` used by the workflow tests. */
export function createFakeExec({ audit = {}, outdated = {}, testOk = true, agentOk = true, onCall = null } = {}) {
  const calls = [];
  const projects = new Map();

  const exec = async (command, args = [], options = {}) => {
    calls.push({ command, args, cwd: options.cwd });
    if (onCall) await onCall({ command, args, options, calls });
    const cwd = options.cwd;

    if (command === "npm" && args[0] === "audit") {
      return { ok: false, reason: "exit", exitCode: 1, stdout: JSON.stringify({ vulnerabilities: audit, metadata: { vulnerabilities: { total: Object.keys(audit).length } } }), stderr: "", durationMs: 2 };
    }
    if (command === "npm" && args[0] === "outdated") {
      return { ok: false, reason: "exit", exitCode: 1, stdout: JSON.stringify(outdated), stderr: "", durationMs: 2 };
    }
    if (command === "npm" && args[0] === "install") {
      return { ok: true, reason: "ok", exitCode: 0, stdout: "installed", stderr: "", durationMs: 2 };
    }
    if (command === "npm" && args[0] === "test") {
      return { ok: testOk, reason: testOk ? "ok" : "exit", exitCode: testOk ? 0 : 1, stdout: testOk ? "pass 8" : "not ok 1", stderr: "", durationMs: 2 };
    }
    if (command === "tirion") {
      if (agentOk) {
        // The real worker edits the project; the fake does the same so the
        // gate's commit has something to commit.
        const prompt = args[args.indexOf("--prompt") + 1] ?? "";
        const match = /upgrade dependency `([^`]+)` from (\S+) to (\S+)/.exec(prompt);
        if (match) {
          const pkgName = match[1];
          const targetVersion = match[3];
          const pkgPath = join(cwd, "package.json");
          const fs = await import("node:fs");
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
          const section = ["dependencies", "devDependencies"].find((s) => pkg[s] && pkg[s][pkgName] !== undefined);
          if (section) {
            pkg[section][pkgName] = `^${targetVersion}`;
            fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
          }
          const lockPath = join(cwd, "package-lock.json");
          if (fs.existsSync(lockPath)) {
            const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
            if (lock?.packages?.[`node_modules/${pkgName}`]) {
              lock.packages[`node_modules/${pkgName}`].version = targetVersion;
            }
            if (lock?.dependencies?.[pkgName]) {
              lock.dependencies[pkgName].version = targetVersion;
            }
            fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
          }
        }
      }
      return { ok: agentOk, reason: agentOk ? "ok" : "exit", exitCode: agentOk ? 0 : 1, stdout: "agent done", stderr: agentOk ? "" : "agent failed", durationMs: 2 };
    }
    if (command === "git") return await runCommand(command, args, options);
    return { ok: false, reason: "not_found", exitCode: null, stdout: "", stderr: "", durationMs: 0 };
  };
  exec.calls = calls;
  return exec;
}

export const SAMPLE_AUDIT = {
  ms: { severity: "high", via: [{ title: "ReDoS in ms" }], range: "<2.0.3", fixAvailable: true }
};

export const SAMPLE_OUTDATED = {
  ms: { current: "2.0.0", wanted: "2.0.0", latest: "2.1.3", dependent: "." },
  picocolors: { current: "1.0.0", wanted: "1.0.0", latest: "1.1.1", dependent: "." }
};

export function fakeSonarFetch(projectStatus = "OK") {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async json() {
        return { projectStatus: { status: projectStatus, conditions: [] } };
      }
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/** Build config for a temp run dir without touching the real ./runs. */
export function testConfig(tmpRoot, overrides = {}) {
  const sonar = {
    host: "https://sonarcloud.io",
    organization: "yuvraj2637",
    projectKey: "Yuvraj2637_depguard-night-watch",
    token: "test-token",
    branch: undefined,
    timeoutMs: 5000,
    mode: "lenient",
    ...(overrides.sonar ?? {})
  };
  const config = loadConfig({
    env: { PATH: process.env.PATH },
    overrides: { runsDir: mkdtempSync(join(tmpRoot, "runs-")), maxPackages: 2, fastPathUpgrade: false, ...overrides, sonar }
  });
  return config;
}

export function writeResult(config, name, value) {
  writeFileSync(join(config.paths.stateDir, "noop"), "", { flag: "a" });
}
