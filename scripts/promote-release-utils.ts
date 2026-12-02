// Pure helpers for `promote-release.ts`, exercised under `node --test`
// from `pnpm test:scripts`. All npm and file I/O lives in the caller.

const RELEASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const ORM_PACKAGE_PREFIX = '@prisma/orm-';

export function assertReleaseVersion(version: string): void {
  if (!RELEASE_VERSION_PATTERN.test(version)) {
    throw new Error(
      `"${version}" is not a release version. Give the version of a published release, such as "0.41.0".`,
    );
  }
}

/** Whether release `a` is older than release `b` (both `major.minor.patch`). */
export function isOlderRelease(a: string, b: string): boolean {
  const [pa, pb] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) {
    const [x, y] = [pa?.[i] ?? 0, pb?.[i] ?? 0];
    if (x !== y) return x < y;
  }
  return false;
}

export interface PackageOnNpm {
  name: string;
  hasVersion: boolean;
  latest: string | undefined;
}

export interface Promotion {
  /** Packages without the version on npm; the caller then changes nothing. */
  missing: string[];
  /** Packages whose `latest` moves to the version, with where it moves from. */
  moves: { name: string; from: string | undefined; back: boolean }[];
  /** Packages whose `latest` is already on the version. */
  unchanged: string[];
}

/** What promoting `version` does to each package. */
export function planPromotion(version: string, packages: readonly PackageOnNpm[]): Promotion {
  const promotion: Promotion = { missing: [], moves: [], unchanged: [] };
  for (const pkg of packages) {
    if (!pkg.hasVersion) promotion.missing.push(pkg.name);
    else if (pkg.latest === version) promotion.unchanged.push(pkg.name);
    else {
      const back = pkg.latest !== undefined && isOlderRelease(version, pkg.latest);
      promotion.moves.push({ name: pkg.name, from: pkg.latest, back });
    }
  }
  return promotion;
}

/** What the promote job moves: every package of the release, at its version. */
export interface PromotionPlan {
  version: string;
  packages: { name: string; version: string }[];
}

export function promotionPlan(version: string, names: readonly string[]): PromotionPlan {
  return { version, packages: names.map((name) => ({ name, version })) };
}

export interface PublishedManifest {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export interface OrmPin {
  name: string;
  version: string;
}

/** The exact Prisma ORM versions the published packages depend on. */
export function collectOrmPins(manifests: readonly PublishedManifest[]): OrmPin[] {
  const pins = new Map<string, OrmPin>();
  for (const manifest of manifests) {
    for (const deps of [manifest.dependencies, manifest.peerDependencies]) {
      for (const [name, version] of Object.entries(deps ?? {})) {
        if (name.startsWith(ORM_PACKAGE_PREFIX) && EXACT_VERSION_PATTERN.test(version)) {
          pins.set(`${name}@${version}`, { name, version });
        }
      }
    }
  }
  return [...pins.values()];
}

/** The ORM pins whose package's `latest` is not on the pinned version. */
export function ormPinsNotLatest(
  pins: readonly OrmPin[],
  latestOf: (name: string) => string | undefined,
): OrmPin[] {
  return pins.filter((pin) => latestOf(pin.name) !== pin.version);
}
