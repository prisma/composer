// Pure helpers for `promote-release.ts`, exercised under `node --test`
// from `pnpm test:scripts`. All npm and file I/O lives in the caller.

const RELEASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const DEV_BUILD_PATTERN = /-dev\.\d+$/;
const ORM_PACKAGE_PREFIX = '@prisma/orm-';

export function assertReleaseVersion(version: string): void {
  if (!RELEASE_VERSION_PATTERN.test(version)) {
    throw new Error(
      `"${version}" is not a release version. Give the version of a published release, such as "0.41.0".`,
    );
  }
}

/** Whether version `a` is older than version `b` by Semantic Versioning precedence. */
export function isOlderVersion(a: string, b: string): boolean {
  const [coreA, preA] = splitVersion(a);
  const [coreB, preB] = splitVersion(b);
  const core = compareIdentifiers(coreA, coreB);
  if (core !== 0) return core < 0;
  if (preA.length === 0 || preB.length === 0) return preA.length > preB.length;
  return compareIdentifiers(preA, preB) < 0;
}

function splitVersion(version: string): [core: string[], prerelease: string[]] {
  const [core = '', ...prerelease] = version.split('-');
  return [core.split('.'), prerelease.length === 0 ? [] : prerelease.join('-').split('.')];
}

function compareIdentifiers(a: readonly string[], b: readonly string[]): number {
  for (const [i, x] of a.entries()) {
    const y = b[i];
    if (y === undefined) return 1;
    if (x === y) continue;
    const [numericX, numericY] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (numericX && numericY) return Number(x) - Number(y);
    if (numericX !== numericY) return numericX ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.length - b.length;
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
      const back = pkg.latest !== undefined && isOlderVersion(version, pkg.latest);
      promotion.moves.push({ name: pkg.name, from: pkg.latest, back });
    }
  }
  return promotion;
}

/** Whether the run only moves `latest` back, so that no promotion of the ORM is coming to wait for. */
export function isRollback(promotion: Promotion, allowDowngrade: boolean): boolean {
  return allowDowngrade && promotion.moves.length > 0 && promotion.moves.every((move) => move.back);
}

/**
 * What the promote job moves: every package of the release, at its version. It first waits for
 * every ORM pin to be at `latest`, those already there included, because a rerun reuses the plan.
 */
export interface PromotionPlan {
  version: string;
  packages: { name: string; version: string }[];
  waitsFor: OrmPin[];
}

export function promotionPlan(
  version: string,
  names: readonly string[],
  ormPins: readonly OrmPin[],
): PromotionPlan {
  return {
    version,
    packages: names.map((name) => ({ name, version })),
    waitsFor: ormPins.map((pin) => ({ name: pin.name, version: pin.version })),
  };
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

export interface OrmPinOnNpm extends OrmPin {
  hasVersion: boolean;
  latest: string | undefined;
}

export interface OrmPinCheck {
  /** Pinned versions that are not on npm. */
  missing: OrmPinOnNpm[];
  /** Pins whose package's `latest` is a newer release. */
  superseded: OrmPinOnNpm[];
  /** Pins whose package's `latest` has yet to move to them. */
  waiting: OrmPinOnNpm[];
}

export function checkOrmPins(pins: readonly OrmPinOnNpm[]): OrmPinCheck {
  const check: OrmPinCheck = { missing: [], superseded: [], waiting: [] };
  for (const pin of pins) {
    if (!pin.hasVersion) check.missing.push(pin);
    else if (pin.latest === pin.version) continue;
    else if (
      pin.latest !== undefined &&
      !DEV_BUILD_PATTERN.test(pin.latest) &&
      isOlderVersion(pin.version, pin.latest)
    ) {
      check.superseded.push(pin);
    } else check.waiting.push(pin);
  }
  return check;
}
