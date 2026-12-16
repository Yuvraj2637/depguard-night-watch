/** Tiny semver helpers: compare the numeric major.minor.patch core and detect bump kinds. */
export function semverParts(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(version ?? "").trim().replace(/^[\^~=v]/, ""));
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ?? "" };
}

export function compareSemver(a, b) {
  const pa = semverParts(a);
  const pb = semverParts(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] - pb[key];
  }
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === "") return 1;
  if (pb.prerelease === "") return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

export function isMajorUpgrade(from, to) {
  const a = semverParts(from);
  const b = semverParts(to);
  return Boolean(a && b && b.major !== a.major);
}

export function isMinorUpgrade(from, to) {
  const a = semverParts(from);
  const b = semverParts(to);
  return Boolean(a && b && b.major === a.major && b.minor !== a.minor);
}

export function isPrerelease(version) {
  return Boolean(semverParts(version)?.prerelease);
}
