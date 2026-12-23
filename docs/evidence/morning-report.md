# DepGuard Night Watch — Morning Report

Generated: **2026-12-17T21:34:18.945Z**

- Run ID: `night_25fe8aaa-acfc-4562-a5b1-e2e1bde08532`
- Target repository: `/home/uvhihu/Desktop/Nightshift/sample-target-app`
- Working copy: `/home/uvhihu/Desktop/Nightshift/runs/workspace/repo`
- Base branch: `main`
- Mode: live
- SonarQube Cloud project: `Yuvraj2637_depguard-night-watch` (org `yuvraj2637`, gate mode `lenient`)
- SonarQube Cloud dashboard: https://sonarcloud.io/dashboard?id=Yuvraj2637_depguard-night-watch

## Summary

- Packages queued: **2**
- Passed: **0**
- Failed: **2**
- Pending: **0**  •  In progress: **0**
- Last scan: 2026-12-17T21:23:25.506Z (npm audit ok, npm outdated ok, 0 vulnerabilities reported)

## Dependency queue

| # | Package | Update | Type | Kind | Security | Branch | Status | Commit |
|---|---------|--------|------|------|----------|--------|--------|--------|
| 1 | `ms` | 2.0.0 → 2.1.3 | minor | prod | — | `nightshift/dep-ms` | ❌ failed | — |
| 2 | `picocolors` | 1.0.0 → 1.1.1 | minor | prod | — | `nightshift/dep-picocolors` | ❌ failed | — |

## Details

### ms — ❌ failed

- Upgrade: `2.0.0` → `2.1.3` (minor, prod)
- Branch: `nightshift/dep-ms`
- Tests: failed — upgrader stage failed
- SonarQube Cloud quality gate: **not_run** — gate not reached because the worker stage failed
- Failure (upgrader_failed): Upgrader worker failed for ms: coding agent failed (exit 1)
- Caveat: [object Object]
- Outcome: Upgrader worker failed for ms: coding agent failed (exit 1)

### picocolors — ❌ failed

- Upgrade: `1.0.0` → `1.1.1` (minor, prod)
- Branch: `nightshift/dep-picocolors`
- Tests: failed — upgrader stage failed
- SonarQube Cloud quality gate: **not_run** — gate not reached because the worker stage failed
- Failure (upgrader_failed): Upgrader worker failed for picocolors: coding agent failed (exit 1)
- Caveat: [object Object]
- Outcome: Upgrader worker failed for picocolors: coding agent failed (exit 1)

## Artifacts

- Timestamped log: `/home/uvhihu/Desktop/Nightshift/runs/night-shift.log`
- HTML report: `/home/uvhihu/Desktop/Nightshift/runs/morning-report.html`
- PR summary drafts: `/home/uvhihu/Desktop/Nightshift/runs/pr-summaries`

