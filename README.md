# DepGuard Night Watch

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=Yuvraj2637_depguard-night-watch&metric=alert_status)](https://sonarcloud.io/project/overview?id=Yuvraj2637_depguard-night-watch)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A crash-safe, four-stage Omega agent workflow that upgrades dependencies overnight, gated by tests and the SonarQube Cloud quality gate, and leaves a timestamped log plus a morning report for a human to review.

Built on the installed `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory` packages (Node.js ESM, `node --test`).

## Architecture

```mermaid
flowchart LR
  S["1. Scout Agent\n(npm audit + outdated)"] --> Q["Omega Memory\n(FileMemoryStore + queue)"]
  Q --> P["2. Planner Agent\n(branch nightshift/dep-pkg)"]
  P --> U["3. Upgrader Worker\n(tirion --prompt headless)"]
  U --> G["4. Gatekeeper & Reporter\n(npm test + SonarQube Cloud)"]
  G -->|Passed| PR["Commit on branch +\nPR Summary Draft"]
  G -->|Failed / Timeout| FAIL["Discard + Log Honest Reason\n(never touches main)"]
  PR --> R["Morning Report\n(.md / .html + night-shift.log)"]
  FAIL --> R
  G -.->|Next package| P
```

## The four stages

| Stage | Omega node | What it does |
|-------|-----------|--------------|
| **Scout Agent** | `scout` (agent) → `scan_dependencies` tool | Runs `npm audit --json` and `npm outdated --json` on the target repo (default `./sample-target-app`, or `TARGET_REPO_PATH`), prioritizes updates (vulnerabilities by severity → major bumps → production deps → size of jump), and saves the ordered queue to disk via Omega memory (`FileMemoryStore`) plus a JSON mirror. |
| **Planner Agent** | `plan` (agent) → `pick_next_package` tool | Picks the next pending package, creates the isolated branch `nightshift/dep-<pkg>` from the base branch, writes the upgrade plan and worker prompt to disk, and marks the queue item `in_progress`. |
| **Upgrader Worker** | `upgrade` (agent) → `run_upgrader_worker` tool | Bumps the version, runs `npm install` and `npm test`. Invokes headless Tirion only if the tests fail, passing it the failure output. Set `NIGHTSHIFT_FAST_PATH_UPGRADE=false` to always use Tirion. |
| **Gatekeeper & Reporter** | `gate` (agent) → `verify_and_report` tool | Re-runs the tests itself, checks the SonarQube Cloud quality gate for project `Yuvraj2637_depguard-night-watch` (org `yuvraj2637`), commits on pass and writes a PR summary draft; on failure it discards the changes, records an honest reason, and moves on. Writes `runs/night-shift.log` and `runs/morning-report.{md,html}`. |

The Omega graph uses real `agentStep`s with a provider (default: a deterministic offline `PolicyModelProvider`; set `NIGHTSHIFT_MODEL_PROVIDER=openai-compatible` to use a Chat Completions endpoint), branch edges, and a `workflowLoopEdge` back to the Planner until the queue is empty or `MAX_PACKAGES` is reached.

## Crash safety and resume

Two layers of durable state make a hard kill (`SIGKILL`, power loss) resumable without repeating finished work:

1. **Omega workflow checkpoint** (`runs/state/checkpoint.json`) — saved by `AgentWorkflowRunner`'s `onCheckpoint` hook after every superstep via temp-file + atomic rename. On restart, the runner resumes from that checkpoint and only the node that was in flight runs again.
2. **Per-operation journal** (`runs/state/journal.json`) — every expensive, non-idempotent operation (Scout scan, coding-agent invocation, install, test, Sonar query, commit, discard, queue update) is recorded as `started` → `done` under a deterministic hash key. On resume, a `done` operation returns its stored result instead of running again; only a `started` operation that was interrupted is retried. Commits and queue updates are idempotent for the same reason.

The queue itself lives in an Omega memory record (one record for the whole ordered queue, so every transition is a single atomic `put`/`update`) and is mirrored to `runs/dependency-queue.json`.

```
npm start               # start, or automatically resume an interrupted run
npm run start:overnight # run in a crash-safe 6.5h watch loop (--duration-hours, --interval-ms)
npm run status          # show run state, queue, checkpoint and resume status
npm start -- --fresh    # discard saved state and start over
```

## Setup

1. Install dependencies (already installed in this workspace):

   ```bash
   npm install
   ```

2. Configure environment:

   ```bash
   cp .env.example .env
   # edit .env — at minimum set SONAR_TOKEN for a real quality gate check
   ```

3. (Optional) Install the sample target app's dependencies so it runs locally:

   ```bash
   npm --prefix sample-target-app install
   npm test
   ```

4. Run a dry rehearsal (skips the coding agent and commits, still scans, plans, installs, tests, and reports):

   ```bash
   npm start -- --dry-run --max-packages 2
   ```

5. Run for real (needs the `tirion` CLI on `PATH` and a `SONAR_TOKEN` unless your settings allow a caveated pass):

   ```bash
   npm start
   ```

## Configuration (`.env`)

| Variable | Default | Meaning |
|----------|---------|---------|
| `TARGET_REPO_PATH` | `./sample-target-app` | Repository to scan and upgrade. It is copied to `runs/workspace/repo`; the source tree is never modified. |
| `NIGHTSHIFT_RUNS_DIR` | `./runs` | Where state, logs, reports, and PR drafts go. |
| `NIGHTSHIFT_BASE_BRANCH` | `main` | Base branch; dependency branches start from it. |
| `NIGHTSHIFT_BRANCH_PREFIX` | `nightshift/dep` | Branch name prefix; full name is `nightshift/dep-<pkg>`. |
| `MAX_PACKAGES` | `3` | Maximum packages processed in one run (loop ceiling follows this). |
| `NIGHTSHIFT_TEST_COMMAND` | `npm test` | Test command run by the worker and, independently, by the Gatekeeper. |
| `NIGHTSHIFT_UPGRADER_COMMAND` | `tirion` | Coding agent command launched headless with `--prompt`. |
| `NIGHTSHIFT_UPGRADER_ACCESS` | `auto` | Passed to Tirion `--access`. |
| `NIGHTSHIFT_UPGRADER_PERMISSION_MODE` | `allow-and-record` | Passed to Tirion `--prompt-permission-mode`. |
| `NIGHTSHIFT_UPGRADER_TIMEOUT_MS` | `900000` | Coding-agent timeout. |
| `NIGHTSHIFT_MODEL_PROVIDER` | `policy` | `policy` (offline deterministic) or `openai-compatible`. |
| `NIGHTSHIFT_MODEL_BASE_URL` / `_NAME` / `_API_KEY` | — | Chat Completions endpoint, model, key (fall back to `OMEGA_MODEL_*`). |
| `SONAR_TOKEN` | — | SonarQube Cloud token (Bearer). |
| `SONAR_HOST_URL` | `https://sonarcloud.io` | SonarQube Cloud host. |
| `SONAR_ORGANIZATION` | `yuvraj2637` | Sonar organization. |
| `SONAR_PROJECT_KEY` | `Yuvraj2637_depguard-night-watch` | Project key. |
| `SONAR_BRANCH` | — | Optional branch to query; omit for the main branch. |
| `SONAR_GATE_MODE` | `lenient` | `lenient`: block only on explicit `ERROR`/`FAIL` gate; record missing token / unreachable API / `NONE` (never analyzed) as caveats. `strict`: require an explicit `OK` gate whenever a token is configured. |
| `NIGHTSHIFT_DRY_RUN` | `false` | Skip the coding agent and commits. |

## Outputs

- `runs/night-shift.log` — append-only JSON lines: `{ts, level, stage, message, data}`.
- `runs/morning-report.md` and `runs/morning-report.html` — regenerated after every package outcome.
- `runs/pr-summaries/pr-<pkg>.md` — PR title/body draft written only for packages that passed the gate.
- `runs/dependency-queue.json` — readable mirror of the Omega-memory queue.
- `runs/state/` — `checkpoint.json`, `journal.json`, `run-state.json`, `results.json`, `scan.json`, `plan-*.json`, gate evidence `gate-*.json`, and test logs.

The PR summary is a **draft**; the workflow never pushes or opens a pull request. On a passed package the commit exists on `nightshift/dep-<pkg>` in the working copy and the base branch is restored; on a failed package the working copy is reset and no PR draft is written.

## Sample target app

`sample-target-app/` is a small ESM project that pins older exact versions of `ms` (2.0.0) and `picocolors` (1.0.0), has a lockfile, and ships with tests (`node --test`). `npm outdated` reports both as upgrade candidates, so the workflow has real work to plan. Note that npm may treat exact pins as `wanted == current`; the Scout therefore targets `latest` from `npm outdated`.

## Tests

```bash
npm test
```

Runs unit tests for Scout prioritization, Planner branching/plans, Gatekeeper gating rules, Sonar client states, queue persistence through Omega memory, journal/checkpoint behavior, reporters, and an end-to-end dry run against the sample app. Tests that need npm registry access are skipped when `npm outdated` cannot reach the registry.

## SonarQube Cloud note

The quality gate is queried at:

```
GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=Yuvraj2637_depguard-night-watch[&branch=...]
Authorization: Bearer $SONAR_TOKEN
```

A brand-new project that has never been analyzed answers `200` with `projectStatus.status = "NONE"`. The report shows that honestly as `not_analyzed`; it is not reported as a pass. Set `SONAR_GATE_MODE=strict` if you want that (or an unreachable API/token) to block approval. Also keep the project's own code free of Sonar issues: no `eval`, no hard-coded credentials, no empty catch blocks with side effects, and no unused imports.

> **Scope note on local branches:** Because `nightshift/dep-<pkg>` branches live only in the local `runs/workspace/repo` copy and are never pushed automatically, the Gatekeeper queries SonarQube Cloud for the configured analyzed branch (`SONAR_BRANCH`, defaulting to `main`) and explicitly notes this in the PR summary draft. It does not claim SonarQube analyzed unpushed local changes.

Real SonarQube Cloud issues caught and resolved on `main` during the hackathon:
- **`javascript:S3923` (Bug):** Removed duplicate conditional branches in `src/workflow.js` (commit `dc8d3f5`).
- **`javascript:S8786` (Code Smells):** Simplified backtracking-prone regular expressions in `src/config.js`, `src/reporter.js`, `src/stages/scout.js`, and `src/stages/sonar.js` (commits `76ba0a2`, `dc8d3f5`).
- **Live dashboard:** [SonarQube Cloud — `Yuvraj2637_depguard-night-watch`](https://sonarcloud.io/project/overview?id=Yuvraj2637_depguard-night-watch).

## Unattended Overnight Run Evidence

### Latest Run — Dec 23, 2026 (commit **`47536bd`**, **14/14 cycles · 28/28 passed · 0 failed**)
A continuous **6-hour 30-minute** unattended run (`2026-12-23T09:21:22Z` → `2026-12-23T15:51:40Z`, 14 cycles, every cycle archived in `runs/cycles/cycle-<n>/`) is in [`docs/evidence/run-2026-12-23/`](docs/evidence/run-2026-12-23/):
- [`docs/evidence/run-2026-12-23/night-summary.md`](docs/evidence/run-2026-12-23/night-summary.md) — full summary across all 14 cycles (28 passed upgrades, 0 failures, commit SHAs & PR draft paths).
- [`docs/evidence/run-2026-12-23/night-shift.log`](docs/evidence/run-2026-12-23/night-shift.log) — continuous timestamped JSONL log across all 14 cycles.
- [`docs/evidence/run-2026-12-23/morning-report.md`](docs/evidence/run-2026-12-23/morning-report.md) & [`morning-report.html`](docs/evidence/run-2026-12-23/morning-report.html) — final cycle morning reports.
- [`docs/evidence/run-2026-12-23/pr-summaries/`](docs/evidence/run-2026-12-23/pr-summaries/) — sample PR summary drafts (`pr-ms.md`, `pr-picocolors.md`).

> **Note:** All 28 upgrades passed tests on the fast path, so Tirion was not invoked in this run. 26 passed with a Sonar gate of `OK` on `main`; 2 passed with a caveat because SonarCloud was unreachable (`fetch failed`, lenient mode). The Dec 17 run shows headless Tirion invocations, including failures and timeouts.

### Earlier Run — Dec 17–18, 2026 (commit **`c08aa15`**, pre-fast-path)
An archived, uninterrupted **6-hour 41-minute** overnight run (8 cycles, `2026-12-17T14:53:24Z` → `2026-12-17T21:34:19Z`, run on commit **`c08aa15`**) is kept in [`docs/evidence/`](docs/evidence/):
- [`docs/evidence/night-shift.log`](docs/evidence/night-shift.log) — continuous timestamped JSONL log across all 8 cycles (captured on commit `c08aa15`, which added `preserveLog` across overnight cycles).
- [`docs/evidence/morning-report.md`](docs/evidence/morning-report.md) — Markdown morning report generated from the final cycle *(captured on commit `c08aa15`, prior to commit `9307288`'s caveat-formatting fix and prior to overnight cycle archiving in `runs/cycles/cycle-<n>/` + `runs/night-summary.md`)*.
- [`docs/evidence/morning-report.html`](docs/evidence/morning-report.html) — styled one-page HTML morning report *(commit `c08aa15`)*.

## Tools & Disclosure

- **Primary coding agent:** **Tirion** (by Sonar) — used to scaffold and build the project, run SonarQube-checked edits, and executed headlessly at runtime via `tirion --prompt` by the Omega Upgrader worker.
- **Agent framework:** **Omega** (by Future AGI) — `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`.
- **Code quality gate:** **SonarQube Cloud** (Automatic Analysis + live Quality Gate API check).
- **Helper tools:**
  - **Google Antigravity** — used for planning, repository/SonarQube setup assistance, fixing remaining SonarQube issues, implementing review fixes and `--overnight` mode, and polishing documentation.
  - **Claude** — used for code review, adversarial testing, and fix suggestions.

## License

MIT License — see [LICENSE](LICENSE).
