// This module is intentionally pure. All npm/dist-tag I/O and filesystem
// reads live in the callers (`scripts/determine-version.ts`,
// `scripts/bump-minor.ts`); this file is reserved for deterministic
// helpers exercised under `node --test` from `pnpm test:scripts`.

const CANONICAL_BASE_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

/**
 * Parses a semver-shaped version string into its numeric components.
 * Tolerant of pre-release suffixes (`0.7.0-foo` parses the same as
 * `0.7.0`); strict on the leading `major.minor.patch` shape — anything
 * else returns NaN-bearing components.
 */
export function parseVersion(version: string): ParsedVersion {
  const [major, minor, patch] = version.split('-')[0].split('.').map(Number);
  return { major, minor, patch };
}

/**
 * Given the current version, computes the next minor's zero-patch
 * form: `0.7.0` -> `0.8.0`, `1.2.5` -> `1.3.0`. Pure / deterministic.
 * Pre-release suffixes on the input are ignored (`0.7.0-foo` -> `0.8.0`).
 */
export function computeNextMinor(current: string): string {
  const { major, minor } = parseVersion(current);
  return `${major}.${minor + 1}.0`;
}

/**
 * Asserts that a base version is canonical (`major.minor.patch`, no
 * suffix). Used to fail-fast in the publish workflow if root
 * `package.json` was edited to something other than a clean release
 * shape — without this guard, a malformed root would compose nonsense
 * publish versions like `0.7.0-foo-dev.1`.
 */
export function assertCanonicalBase(base: string): void {
  if (!CANONICAL_BASE_PATTERN.test(base)) {
    throw new Error(
      `Base version "${base}" is not canonical major.minor.patch. ` +
        'The root package.json `version` must be a clean release shape (e.g. "0.7.0"); ' +
        'no pre-release suffixes are permitted on `main`.',
    );
  }
}

const DEV_VERSION_PATTERN = /^(\d+\.\d+\.\d+)-dev\.(\d+)$/;

/**
 * The next `<base>-dev.N` version: continues the counter when the
 * registry's `dev` tag is on the same base, otherwise starts at dev.1.
 */
export function nextDevVersion(base: string, latestDevTag: string | undefined): string {
  const match = latestDevTag?.match(DEV_VERSION_PATTERN);
  const buildNumber = match && match[1] === base ? Number.parseInt(match[2] as string, 10) + 1 : 1;
  return `${base}-dev.${buildNumber}`;
}

export type PreviousVersionLookup =
  | { available: true; version: string | undefined }
  | { available: false };

export interface PushPublishPlan {
  version: string;
  tag: string;
  release: boolean;
  devVersion?: string;
}

const RELEASE_DIST_TAG_PATTERN = /^[a-z][a-z0-9-]*$/;
// npm refuses a dist-tag that parses as a semver range: `v1`, `x`, `vx`.
const SEMVER_RANGE_LIKE_PATTERN = /^v?(\d|x$)/;

/**
 * The dist-tag a release bump publishes under: `latest` unless the
 * `RELEASE_DIST_TAG` repository variable names another. `dev` is refused
 * because the release's dev follow-up moves `dev` straight after.
 */
export function resolveReleaseDistTag(configured: string | undefined): string {
  const tag = configured?.trim() || 'latest';
  if (!RELEASE_DIST_TAG_PATTERN.test(tag) || SEMVER_RANGE_LIKE_PATTERN.test(tag) || tag === 'dev') {
    throw new Error(
      `RELEASE_DIST_TAG "${tag}" is not a usable release dist-tag. ` +
        'A usable tag is lowercase letters, digits and hyphens, starts with a letter, ' +
        'is not "dev", and is not something npm reads as a version range (such as "v1" or "x"). ' +
        'Set it to a tag such as "rc", or delete the repository variable to release under "latest".',
    );
  }
  return tag;
}

/**
 * The publish plan for a push to `main`. A changed root version means
 * the push is a release bump: publish `<base>` under `releaseTag`, plus a
 * `<base>-dev.N` follow-up so the `dev` dist-tag never falls behind
 * the release. An unchanged (or unreadable — a transient git error must
 * never silently promote to `latest`) previous version means the usual
 * dev-only publish.
 */
export function planPushPublish(
  base: string,
  previous: PreviousVersionLookup,
  latestDevTag: string | undefined,
  releaseTag = 'latest',
): PushPublishPlan {
  const isReleaseBump = previous.available && previous.version !== base;
  if (isReleaseBump) {
    return {
      version: base,
      tag: releaseTag,
      release: true,
      devVersion: nextDevVersion(base, latestDevTag),
    };
  }
  return { version: nextDevVersion(base, latestDevTag), tag: 'dev', release: false };
}
