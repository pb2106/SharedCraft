const SEMVER_REGEX = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export type SemverTuple = [number, number, number];

export function parseSemver(version: string): SemverTuple | null {
  const match = SEMVER_REGEX.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return [major, minor, patch];
}

/**
 * Returns -1 if a < b, 0 if a == b, 1 if a > b.
 * Throws if either string is not valid semver.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Invalid semver comparison: "${a}" vs "${b}"`);
  }
  for (let i = 0; i < 3; i++) {
    const va = pa[i]!;
    const vb = pb[i]!;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

export function isAppVersionSupported(
  clientVersion: string | null | undefined,
  minVersion: string
): boolean {
  if (!clientVersion) return false;
  const parsedClient = parseSemver(clientVersion);
  const parsedMin = parseSemver(minVersion);
  if (!parsedClient || !parsedMin) return false;
  return compareSemver(clientVersion, minVersion) >= 0;
}
