/**
 * SonarQube Cloud quality-gate client. It never throws for a remote failure:
 * the Gatekeeper gets a structured verdict, so an unreachable or unauthorized
 * API is reported honestly rather than silently treated as a pass.
 */

export function sonarGateUrl({ host = "https://sonarcloud.io", projectKey, branch }) {
  const base = host.replace(/\/+$/, "");
  const params = new URLSearchParams({ projectKey });
  if (branch) params.set("branch", branch);
  return `${base}/api/qualitygates/project_status?${params.toString()}`;
}

export function sonarDashboardUrl({ host = "https://sonarcloud.io", projectKey, branch }) {
  const base = host.replace(/\/+$/, "");
  const params = new URLSearchParams({ id: projectKey });
  if (branch) params.set("branch", branch);
  return `${base}/dashboard?${params.toString()}`;
}

export async function checkSonarGate({ sonar, fetchImpl = globalThis.fetch, log = null, branch = undefined }) {
  const effectiveBranch = branch ?? sonar.branch;
  const url = sonarGateUrl({ host: sonar.host, projectKey: sonar.projectKey, branch: effectiveBranch });
  const dashboard = sonarDashboardUrl({ host: sonar.host, projectKey: sonar.projectKey, branch: effectiveBranch });
  const base = {
    projectKey: sonar.projectKey,
    organization: sonar.organization,
    branch: effectiveBranch ?? null,
    dashboard
  };

  if (!sonar.token) {
    log?.warn?.("sonar", "SONAR_TOKEN is not set; the SonarQube Cloud quality gate was not queried", {
      projectKey: sonar.projectKey, organization: sonar.organization
    });
    return {
      ...base,
      state: "skipped",
      passed: false,
      reason: "missing_token",
      message: "SONAR_TOKEN not configured; quality gate was not queried."
    };
  }

  if (typeof fetchImpl !== "function") {
    return { ...base, state: "unavailable", passed: false, reason: "no_fetch", message: "No fetch implementation available to query SonarQube Cloud." };
  }

  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${sonar.token}`,
        Accept: "application/json",
        "User-Agent": "depguard-night-watch/1.0"
      },
      signal: AbortSignal.timeout(sonar.timeoutMs)
    });
  } catch (error) {
    log?.warn?.("sonar", "SonarQube Cloud request failed", { error: error.message });
    return { ...base, state: "unavailable", passed: false, reason: "network_error", message: `SonarQube Cloud unreachable: ${error.message}` };
  }

  if (response.status === 401 || response.status === 403) {
    return {
      ...base,
      state: "unauthorized",
      passed: false,
      reason: "unauthorized",
      status: response.status,
      message: `SonarQube Cloud rejected the token (HTTP ${response.status}).`
    };
  }

  if (!response.ok) {
    let detail = "";
    try {
      const body = await response.json();
      detail = (body?.errors ?? []).map((e) => e.msg).filter(Boolean).join("; ");
    } catch {
      // Non-JSON error body.
    }
    return {
      ...base,
      state: "unavailable",
      passed: false,
      reason: "http_error",
      status: response.status,
      message: `SonarQube Cloud returned HTTP ${response.status}${detail ? `: ${detail}` : ""}.`
    };
  }

  let body;
  try {
    body = await response.json();
  } catch {
    return { ...base, state: "unavailable", passed: false, reason: "invalid_json", status: response.status, message: "SonarQube Cloud returned a non-JSON response." };
  }

  const status = String(body?.projectStatus?.status ?? "UNKNOWN").toUpperCase();
  const conditions = Array.isArray(body?.projectStatus?.conditions)
    ? body.projectStatus.conditions.map((c) => ({
        metricKey: c.metricKey,
        comparator: c.comparator,
        errorThreshold: c.errorThreshold,
        actualValue: c.actualValue,
        status: String(c.status ?? "").toUpperCase()
      }))
    : [];
  const failing = conditions.filter((c) => c.status === "ERROR" || c.status === "FAIL");

  if (status === "OK") {
    return {
      ...base, state: "passed", passed: true, status, conditions, failing,
      message: `SonarQube Cloud quality gate passed for ${sonar.projectKey}.`
    };
  }
  if (status === "ERROR" || status === "FAIL") {
    return {
      ...base, state: "failed", passed: false, status, conditions, failing,
      message: `SonarQube Cloud quality gate failed for ${sonar.projectKey}${failing.length ? ` (${failing.map((c) => c.metricKey).join(", ")})` : ""}.`
    };
  }
  if (status === "NONE") {
    return {
      ...base, state: "not_analyzed", passed: false, status, conditions, failing,
      message: `SonarQube Cloud has no analysis for ${sonar.projectKey}; quality gate status is NONE.`
    };
  }
  return {
    ...base, state: "unknown", passed: false, status, conditions, failing,
    message: `SonarQube Cloud returned unexpected quality gate status "${status}".`
  };
}
