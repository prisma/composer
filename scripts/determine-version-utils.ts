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

/**
 * The newest `<base>-dev.N` build in `versions`. The registry shows a build only minutes after
 * accepting it, so `versions` has to include the git tags as well as the `dev` dist-tag: a number
 * read from the dist-tag alone can already belong to another commit.
 */
export function latestDevVersionOf(base: string, versions: readonly string[]): string | undefined {
  const numbers = versions
    .map((version) => version.match(DEV_VERSION_PATTERN))
    .filter((match) => match?.[1] === base)
    .map((match) => Number(match?.[2]));
  return numbers.length === 0 ? undefined : `${base}-dev.${Math.max(...numbers)}`;
}

export type PreviousVersionLookup =
  | { available: true; version: string | undefined }
  | { available: false };

export interface PublishPlan {
  version: string;
  tag: string;
  release: boolean;
  devVersion?: string;
}

/**
 * Every release publishes under this dist-tag and never moves `latest`.
 * `latest` moves only when a maintainer promotes a published release.
 */
export const RELEASE_DIST_TAG = 'next';

/**
 * The publish plan for a manual run: `<base>` under the input tag, or
 * `next` when blank. A run under `next` re-publishes a release whose publish
 * failed, so it counts as a release. `latest` is refused because promotion
 * is how `latest` moves; `dev` is refused because a release version under
 * `dev` would sit where dev builds belong.
 */
export function planDispatchPublish(base: string, input: string | undefined): PublishPlan {
  const tag = input?.trim() || RELEASE_DIST_TAG;
  if (tag === 'latest' || tag === 'dev') {
    throw new Error(
      `A manual publish run cannot publish under "${tag}". Re-publish a release under "next", and move "latest" to it by dispatching this workflow with promote-version=${base} (docs/oss/versioning.md).`,
    );
  }
  return { version: base, tag, release: tag === RELEASE_DIST_TAG };
}

/**
 * The publish plan for a push to `main`. A changed root version means
 * the push is a release bump: publish `<base>` under `next`, plus a
 * `<base>-dev.N` follow-up so the `dev` dist-tag never falls behind
 * the release. An unchanged (or unreadable — a transient git error must
 * never silently publish a release) previous version means the usual
 * dev-only publish.
 */
export function planPushPublish(
  base: string,
  previous: PreviousVersionLookup,
  latestDevTag: string | undefined,
): PublishPlan {
  const isReleaseBump = previous.available && previous.version !== base;
  if (isReleaseBump) {
    return {
      version: base,
      tag: RELEASE_DIST_TAG,
      release: true,
      devVersion: nextDevVersion(base, latestDevTag),
    };
  }
  return { version: nextDevVersion(base, latestDevTag), tag: 'dev', release: false };
}
