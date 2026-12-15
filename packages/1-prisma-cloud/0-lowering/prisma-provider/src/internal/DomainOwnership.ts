// Modified by Prisma: only `coveringDomainsOf`, which `RoutingUrl.ts` uses, is kept. `Prisma.DomainOwnership` is not part of this copy.

/**
 * The domains whose domain ownership covers a normalized `hostname`: the
 * hostname itself, and the wildcard whose `*` stands for its first label
 * (`*.example.com` for `api.example.com`). A wildcard's base needs two
 * labels, and a wildcard does not cover its apex.
 */
export const coveringDomainsOf = (hostname: string): ReadonlyArray<string> => {
  const labels = hostname.split(".");
  return labels.length >= 3 ? [hostname, `*.${labels.slice(1).join(".")}`] : [hostname];
};
