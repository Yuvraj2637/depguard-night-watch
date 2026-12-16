import { test } from "node:test";
import assert from "node:assert/strict";
import { prioritize, branchFor, branchFragment, dependencyKind } from "../src/stages/scout.js";
import { parseNpmJson } from "../src/util/npm.js";
import { compareSemver, isMajorUpgrade, isMinorUpgrade } from "../src/semver.js";

const pkgJson = {
  dependencies: { ms: "2.0.0", picocolors: "1.0.0" },
  devDependencies: { eslint: "7.0.0" }
};

const audit = {
  ok: true,
  vulnerabilities: {
    ms: { severity: "high", via: [{ title: "ReDoS in ms" }], range: "<2.0.3", fixAvailable: true },
    picocolors: { severity: "low", via: ["depends on old ms"], range: "<1.1.0", fixAvailable: true }
  }
};

const outdated = {
  ok: true,
  packages: {
    ms: { current: "2.0.0", wanted: "2.0.0", latest: "2.1.3", dependent: "." },
    picocolors: { current: "1.0.0", wanted: "1.0.0", latest: "1.1.1", dependent: "." },
    eslint: { current: "7.0.0", wanted: "7.0.0", latest: "8.0.0", dependent: "." }
  }
};

test("prioritize puts known vulnerabilities first, ordered by severity", () => {
  const items = prioritize({ audit, outdated, pkgJson });
  assert.equal(items[0].name, "ms");
  assert.equal(items[0].severity, "high");
  assert.equal(items[0].updateType, "minor");
  assert.equal(items[0].kind, "prod");
  assert.equal(items[0].branch, null);
  assert.equal(items[0].status, "pending");
  assert.equal(items[0].latest, "2.1.3");
  assert.equal(items[0].declaredRange, "2.0.0");
  assert.deepEqual(items[0].reasons, ["security:high", "minor"]);
  assert.equal(items[0].rank, 1);
  assert.equal(items[1].name, "eslint", "major dev bump (29) outranks low-security prod minor (10+8+5=23)");
  assert.equal(items[1].updateType, "major");
  assert.equal(items[1].kind, "dev");
  assert.equal(items[2].name, "picocolors");
  assert.equal(items[2].rank, 3);
  assert.ok(items[0].priorityScore > items[1].priorityScore);
  assert.ok(items[1].priorityScore > items[2].priorityScore);
});

test("prioritize skips registry errors and treats missing audit as no security signal", () => {
  const items = prioritize({
    audit: { ok: false, vulnerabilities: {} },
    outdated: { ok: true, packages: { ms: { current: "2.0.0", latest: "2.1.3" }, broken: { error: "E404" } } },
    pkgJson
  });
  assert.deepEqual(items.map((i) => i.name), ["ms"]);
  assert.equal(items[0].severity, null);
  assert.equal(items[0].declaredRange, "2.0.0");
  assert.deepEqual(items[0].reasons, ["minor"]);
});

test("prioritize can find audited packages even when npm outdated is unavailable", () => {
  const items = prioritize({ audit, outdated: { ok: false, packages: {} }, pkgJson });
  const names = items.map((i) => i.name).sort();
  assert.deepEqual(names, ["ms", "picocolors"]);
  assert.equal(items.find((i) => i.name === "ms").severity, "high");
});

test("branch names are derived safely from package names", () => {
  assert.equal(branchFor("ms"), "nightshift/dep-ms");
  assert.equal(branchFor("@scope/pkg"), "nightshift/dep-scope-pkg");
  assert.equal(branchFor("foo_bar.js", "custom/prefix/"), "custom/prefix-foo_bar.js");
  assert.equal(branchFragment("@Scope/Pkg"), "scope-pkg");
  assert.equal(branchFragment("a  b"), "a-b");
});

test("dependencyKind classifies declared dependencies", () => {
  assert.equal(dependencyKind(pkgJson, "ms"), "prod");
  assert.equal(dependencyKind(pkgJson, "eslint"), "dev");
  assert.equal(dependencyKind({ optionalDependencies: { fsevents: "2.0.0" } }, "fsevents"), "optional");
  assert.equal(dependencyKind({}, "ms"), null);
});

test("parseNpmJson tolerates npm notice banners and rejects garbage", () => {
  assert.deepEqual(parseNpmJson('npm notice New minor version available\n{"a":1}'), { a: 1 });
  assert.equal(parseNpmJson("not json at all"), undefined);
  assert.equal(parseNpmJson(""), undefined);
  assert.equal(parseNpmJson(null), undefined);
});

test("semver helpers compare and classify upgrades", () => {
  assert.ok(compareSemver("2.1.3", "2.0.0") > 0);
  assert.ok(compareSemver("1.0.0", "2.0.0") < 0);
  assert.equal(compareSemver("1.0.0", "1.0.0"), 0);
  assert.equal(isMajorUpgrade("1.0.0", "2.0.0"), true);
  assert.equal(isMajorUpgrade("1.0.0", "1.2.0"), false);
  assert.equal(isMinorUpgrade("1.0.0", "1.2.0"), true);
  assert.equal(isMinorUpgrade("1.0.0", "1.0.1"), false);
  assert.equal(isMajorUpgrade("not-a-version", "2.0.0"), false);
});
