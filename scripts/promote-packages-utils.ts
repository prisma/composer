// Pure helpers for `promote-packages.ts`, exercised under `node --test`
// from `pnpm test:scripts`. All npm I/O lives in the caller.

const RELEASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function assertReleaseVersion(version: string): void {
  if (!RELEASE_VERSION_PATTERN.test(version)) {
    throw new Error(
      `"${version}" is not a release version. Give the version a release published, such as "0.41.0".`,
    );
  }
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
