import { test } from "node:test";
import assert from "node:assert/strict";
import { gateDecision } from "../src/stages/gatekeeper.js";
import { checkSonarGate, sonarGateUrl, sonarDashboardUrl } from "../src/stages/sonar.js";

const passedSonar = { state: "passed", passed: true, status: "OK", message: "gate passed", failing: [], conditions: [] };

function sonarWith(overrides) {
  return {
    host: "https://sonarcloud.io",
    organization: "yuvraj2637",
    projectKey: "Yuvraj2637_depguard-night-watch",
    token: "test-token",
    branch: undefined,
    timeoutMs: 1000,
    ...overrides
  };
}

function fakeResponse({ status = 200, ok = status >= 200 && status < 300, body = {} } = {}) {
  return { ok, status, async json() { return body; } };
}

test("gateDecision requires local tests and an explicit OK gate in strict mode", () => {
  const pass = gateDecision({ tests: { ok: true }, sonar: passedSonar, mode: "strict" });
  assert.equal(pass.passed, true);
  assert.deepEqual(pass.reasons, []);
  assert.deepEqual(pass.caveats, []);

  const testsFailed = gateDecision({ tests: { ok: false, summary: "tests failed (exit 1)" }, sonar: passedSonar, mode: "strict" });
  assert.equal(testsFailed.passed, false);
  assert.equal(testsFailed.reasons[0].code, "tests_failed");

  const skippedStrict = gateDecision({ tests: { ok: true }, sonar: { state: "skipped", message: "no token" }, mode: "strict" });
  assert.equal(skippedStrict.passed, false);
  assert.equal(skippedStrict.reasons[0].code, "sonar_skipped");
});

test("gateDecision blocks an explicit Sonar failure in either mode and never hides it as a caveat", () => {
  for (const mode of ["strict", "lenient"]) {
    const decision = gateDecision({
      tests: { ok: true },
      sonar: { state: "failed", message: "gate failed (coverage)", failing: [{ metricKey: "coverage" }] },
      mode
    });
    assert.equal(decision.passed, false);
    assert.equal(decision.reasons[0].code, "sonar_gate_failed");
    assert.ok(decision.reasons[0].message.includes("coverage"));
    assert.deepEqual(decision.caveats, []);
  }
});

test("gateDecision lenient mode records skipped/unavailable gates as caveats, not passes", () => {
  for (const state of ["skipped", "unavailable", "unauthorized", "not_analyzed", "unknown"]) {
    const decision = gateDecision({ tests: { ok: true }, sonar: { state, message: `${state} reason` }, mode: "lenient" });
    assert.equal(decision.passed, true, `${state} should not block in lenient mode`);
    assert.equal(decision.caveats.length, 1);
    assert.match(decision.caveats[0], new RegExp(`Sonar gate ${state}`));
  }
  const both = gateDecision({
    tests: { ok: false, summary: "tests failed (exit 2)" },
    sonar: { state: "skipped", message: "no token" },
    mode: "lenient"
  });
  assert.equal(both.passed, false);
  assert.equal(both.reasons[0].code, "tests_failed");
});

test("Sonar URLs target the documented project and optional branch", () => {
  assert.equal(
    sonarGateUrl({ projectKey: "Yuvraj2637_depguard-night-watch" }),
    "https://sonarcloud.io/api/qualitygates/project_status?projectKey=Yuvraj2637_depguard-night-watch"
  );
  assert.match(
    sonarGateUrl({ host: "https://sonarcloud.io/", projectKey: "Yuvraj2637_depguard-night-watch", branch: "main" }),
    /branch=main$/
  );
  assert.equal(
    sonarDashboardUrl({ projectKey: "Yuvraj2637_depguard-night-watch" }),
    "https://sonarcloud.io/dashboard?id=Yuvraj2637_depguard-night-watch"
  );
});

test("checkSonarGate reports OK, ERROR conditions, NONE and HTTP failures honestly", async () => {
  const makeFetch = (response) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return response;
    };
    fetchImpl.calls = calls;
    return fetchImpl;
  };

  const okFetch = makeFetch(fakeResponse({ body: { projectStatus: { status: "OK", conditions: [] } } }));
  const ok = await checkSonarGate({ sonar: sonarWith({}), fetchImpl: okFetch });
  assert.equal(ok.state, "passed");
  assert.equal(ok.passed, true);
  assert.equal(okFetch.calls.length, 1);
  assert.equal(okFetch.calls[0].init.headers.Authorization, "Bearer test-token");
  assert.match(okFetch.calls[0].url, /projectKey=Yuvraj2637_depguard-night-watch/);
  assert.equal(ok.organization, "yuvraj2637");

  const errFetch = makeFetch(fakeResponse({
    body: {
      projectStatus: {
        status: "ERROR",
        conditions: [
          { metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "71.2", status: "ERROR" },
          { metricKey: "bugs", comparator: "GT", errorThreshold: "0", actualValue: "0", status: "OK" }
        ]
      }
    }
  }));
  const failed = await checkSonarGate({ sonar: sonarWith({}), fetchImpl: errFetch });
  assert.equal(failed.state, "failed");
  assert.equal(failed.passed, false);
  assert.equal(failed.failing.length, 1);
  assert.equal(failed.failing[0].metricKey, "new_coverage");
  assert.match(failed.message, /new_coverage/);

  const none = await checkSonarGate({
    sonar: sonarWith({}),
    fetchImpl: makeFetch(fakeResponse({ body: { projectStatus: { status: "NONE", conditions: [] } } }))
  });
  assert.equal(none.state, "not_analyzed");
  assert.equal(none.passed, false);

  const unauthorized = await checkSonarGate({ sonar: sonarWith({}), fetchImpl: makeFetch(fakeResponse({ status: 401 })) });
  assert.equal(unauthorized.state, "unauthorized");
  assert.equal(unauthorized.passed, false);

  const serverError = await checkSonarGate({
    sonar: sonarWith({}),
    fetchImpl: makeFetch(fakeResponse({ status: 500, body: { errors: [{ msg: "boom" }] } }))
  });
  assert.equal(serverError.state, "unavailable");
  assert.match(serverError.message, /HTTP 500: boom/);
});

test("checkSonarGate handles a missing token and network errors without throwing", async () => {
  let called = 0;
  const spy = async () => {
    called += 1;
    return fakeResponse({ body: { projectStatus: { status: "OK" } } });
  };
  const skipped = await checkSonarGate({ sonar: sonarWith({ token: undefined }), fetchImpl: spy });
  assert.equal(skipped.state, "skipped");
  assert.equal(skipped.reason, "missing_token");
  assert.equal(skipped.passed, false);
  assert.equal(called, 0);

  const offline = await checkSonarGate({
    sonar: sonarWith({}),
    fetchImpl: async () => { throw new Error("ENOTFOUND"); }
  });
  assert.equal(offline.state, "unavailable");
  assert.equal(offline.reason, "network_error");
  assert.match(offline.message, /ENOTFOUND/);
});

test("checkSonarGate forwards the branch override into the query string", async () => {
  let seen = null;
  await checkSonarGate({
    sonar: sonarWith({ branch: "nightshift/dep-ms" }),
    fetchImpl: async (url) => {
      seen = url;
      return fakeResponse({ body: { projectStatus: { status: "OK", conditions: [] } } });
    }
  });
  assert.match(seen, /branch=nightshift%2Fdep-ms/);
});
