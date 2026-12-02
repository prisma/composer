// Pure helpers for `promote-packages.ts`, exercised under `node --test`
// from `pnpm test:scripts`. All npm I/O lives in the caller.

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

export interface PromotionPlan {
  missing: string[];
  toMove: string[];
  alreadyLatest: string[];
}

/**
 * Which packages to move `latest` on. Any package without the version on
 * npm is `missing`, and the caller then changes nothing at all.
 */
export function planPromotion(version: string, packages: readonly PackageOnNpm[]): PromotionPlan {
  const plan: PromotionPlan = { missing: [], toMove: [], alreadyLatest: [] };
  for (const pkg of packages) {
    if (!pkg.hasVersion) plan.missing.push(pkg.name);
    else if (pkg.latest === version) plan.alreadyLatest.push(pkg.name);
    else plan.toMove.push(pkg.name);
  }
  return plan;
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
