import { expect, test } from 'bun:test';
import type { GetUrlResponseData } from '@distilled.cloud/prisma/unstable/management';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import * as Prisma from '../exports/index.ts';
import { DnsLookups, DnsQueryFailed } from '../internal/AuthoritativeDns.ts';
import { data, fakeManagementApi, page, routingUrl } from '../testing/fake-management-api.ts';
import { runScratch, scratchStack } from '../testing/scratch-stack.ts';

const API = 'https://api.prisma.test';
const CREATED_AT = '2026-12-01T00:00:00.000Z';
const HOSTNAME = 'shop.example.test';

const service = {
  id: 'app_1',
  url: `${API}/v1/services/app_1`,
  name: 'web',
  type: 'app',
  region: { id: 'us-east-1', name: 'US East' },
  projectId: 'proj_1',
  branchId: 'br_1',
  latestDeploymentId: null,
  appEndpointDomain: 'https://app_1.us-east-1.prisma.build',
  createdAt: CREATED_AT,
  logicalId: 'app',
};

const customDomain = (id: string, hostname: string) => ({
  id,
  url: `${API}/v1/domains/${id}`,
  name: id,
  type: 'custom-domain',
  hostname,
  appId: 'app_1',
  status: 'active',
  foundryStatus: 'active',
  failureReason: null,
  failureCategory: null,
  certExpiresAt: null,
  dnsRecords: [],
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
});

/**
 * The Management API's RoutingUrl and custom domain routes over one in-memory
 * store. Like the platform since its backfill, a new custom domain also gets a
 * RoutingUrl row with no `logicalId`.
 */
function fakePlatform() {
  const urls = new Map<string, GetUrlResponseData>();
  const domains = new Map<string, ReturnType<typeof customDomain>>();
  const writes: string[] = [];
  const bodies: unknown[] = [];
  let next = 1;

  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.sync(() => {
      const { pathname, searchParams } = new URL(path, API);
      if (method !== 'GET') {
        writes.push(`${method} ${pathname}`);
        bodies.push(body);
      }
      const input = { ...Object(body) } as Record<string, unknown>;
      const parts = pathname.split('/').slice(2);

      if (method === 'GET' && pathname === '/v1/services/app_1') return data(service);
      if (method === 'GET' && pathname === '/v1/projects/proj_1/branches/br_1/urls') {
        const logicalId = searchParams.get('logicalId');
        return page(
          [...urls.values()].filter((url) => logicalId === null || url.logicalId === logicalId),
        );
      }
      if (parts[0] === 'services' && parts[2] === 'urls') {
        if (method === 'GET') {
          return page([...urls.values()].filter((url) => url.serviceId === parts[1]));
        }
        const url = routingUrl({
          id: `url_${next++}`,
          serviceId: String(parts[1]),
          hostname: String(input['hostname']),
          logicalId: typeof input['logicalId'] === 'string' ? input['logicalId'] : null,
        });
        urls.set(url.id, url);
        return Response.json({ data: url }, { status: 201 });
      }
      if (parts[0] === 'urls' && parts[1] !== undefined) {
        const url = urls.get(parts[1]);
        if (url === undefined) {
          return Response.json({ error: { code: 'not_found', message: 'gone' } }, { status: 404 });
        }
        if (method === 'DELETE') {
          urls.delete(url.id);
          return new Response(null, { status: 204 });
        }
        if (method === 'PATCH') {
          const { createDomainOwnership: _, ...change } = input;
          urls.set(url.id, { ...url, ...change });
        }
        return data(urls.get(url.id));
      }
      if (pathname === '/v1/apps/app_1/domains') {
        if (method === 'GET') return page([...domains.values()]);
        const domain = customDomain(`dom_${next++}`, String(input['hostname']));
        domains.set(domain.id, domain);
        const backfilled = routingUrl({
          id: `url_${next++}`,
          serviceId: 'app_1',
          hostname: domain.hostname,
          status: 'active',
          state: 'active',
        });
        urls.set(backfilled.id, backfilled);
        return Response.json({ data: domain }, { status: 201 });
      }
      if (parts[0] === 'domains' && parts[1] !== undefined) {
        const domain = domains.get(parts[1]);
        if (method === 'DELETE') domains.delete(parts[1]);
        return method === 'DELETE' ? new Response(null, { status: 204 }) : data(domain);
      }
      if (method === 'GET' && pathname === '/v1/projects/proj_1') {
        return data({
          id: 'proj_1',
          url: `${API}/v1/projects/proj_1`,
          name: 'shop',
          type: 'project',
          createdAt: CREATED_AT,
          defaultRegion: 'us-east-1',
          logicalId: null,
          workspace: { id: 'ws_1', url: `${API}/v1/workspaces/ws_1`, name: 'ws' },
        });
      }
      if (method === 'GET' && pathname === '/v1/workspaces/ws_1/domain-ownerships') {
        return page([]);
      }
      return Response.json(
        { error: { code: 'unhandled', message: `${method} ${path}` } },
        { status: 400 },
      );
    }),
  );
  return { api, urls, domains, writes, bodies };
}

const noDns = {
  recursive: () => Effect.fail(new DnsQueryFailed({ code: 'ENOTFOUND' })),
  authoritative: () => Effect.fail(new DnsQueryFailed({ code: 'ENOTFOUND' })),
};

const providersOver = (platform: ReturnType<typeof fakePlatform>) =>
  Layer.effect(
    Prisma.Providers,
    Provider.collection([...Prisma.RoutingUrlResources, Prisma.CustomDomain]),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(Prisma.RoutingUrlProvider(), Prisma.CustomDomainProvider())),
    Layer.provideMerge(Prisma.PrismaClientLive),
    Layer.provideMerge(
      Layer.succeed(
        Prisma.PrismaEnvironment,
        Effect.succeed({
          type: 'serviceToken' as const,
          source: { type: 'env' },
          serviceToken: Redacted.make('fake-token'),
          baseUrl: API,
        }),
      ),
    ),
    Layer.provideMerge(platform.api),
    Layer.provideMerge(Layer.succeed(DnsLookups, noDns)),
  );

/** Without `dns`, `Prisma.RoutingUrl` never fails before its row is declared. */
const site = (hostname = HOSTNAME, createDomainOwnership = true) =>
  Prisma.RoutingUrl('site', {
    app: 'app_1',
    hostname,
    logicalId: 'site',
    createDomainOwnership,
  }).pipe(Effect.orDie);

const domain = Prisma.CustomDomain('domain', { app: 'app_1', hostname: HOSTNAME });

test('a RoutingUrl creates its row with its logicalId, and destroy deletes it', async () => {
  const platform = fakePlatform();
  const stack = scratchStack({ providers: providersOver(platform) }, 'routing-url-create');

  const url = await runScratch(stack.deploy(site('Shop.Example.Test.')));

  expect(url).toMatchObject({
    routingUrlId: 'url_1',
    branchId: 'br_1',
    serviceId: 'app_1',
    hostname: HOSTNAME,
    logicalId: 'site',
    status: 'pending',
    firstUnmetCondition: 'ownershipVerified',
    setupUrl: 'https://console.prisma.test/urls/url_1',
  });
  expect(url.records.map((record) => record.type)).toEqual(['TXT', 'CNAME']);
  expect(platform.writes).toEqual(['POST /v1/services/app_1/urls']);
  expect(platform.bodies[0]).toEqual({
    hostname: HOSTNAME,
    logicalId: 'site',
    createDomainOwnership: true,
  });

  await runScratch(stack.deploy(site()));
  expect(platform.writes).toHaveLength(1);

  await runScratch(stack.destroy());
  expect(platform.writes.at(-1)).toBe('DELETE /v1/urls/url_1');
  expect(platform.urls.size).toBe(0);
});

test('a RoutingUrl takes over the row with no logicalId on its service and hostname', async () => {
  const platform = fakePlatform();
  const backfilled = routingUrl({ id: 'url_9', serviceId: 'app_1', hostname: HOSTNAME });
  platform.urls.set(backfilled.id, backfilled);
  const stack = scratchStack({ providers: providersOver(platform) }, 'routing-url-adopt');

  const url = await runScratch(stack.deploy(site()));

  expect(url.routingUrlId).toBe('url_9');
  expect(platform.writes).toEqual(['PATCH /v1/urls/url_9']);
  expect(platform.urls.get('url_9')?.logicalId).toBe('site');
});

test('a RoutingUrl refuses a hostname another row on the Branch has', async () => {
  const platform = fakePlatform();
  const other = routingUrl({
    id: 'url_9',
    serviceId: 'app_2',
    hostname: HOSTNAME,
    logicalId: 'other',
  });
  platform.urls.set(other.id, other);
  const stack = scratchStack({ providers: providersOver(platform) }, 'routing-url-taken');

  const failure = await runScratch(Effect.flip(stack.deploy(site())));

  expect(JSON.stringify(failure)).toContain('RoutingUrlHostnameTaken');
  expect(platform.writes).toEqual([]);
});

test('a serving RoutingUrl refuses a hostname change it cannot show will serve, and changes nothing', async () => {
  const platform = fakePlatform();
  const stack = scratchStack({ providers: providersOver(platform) }, 'routing-url-refused');
  const url = await runScratch(stack.deploy(site(HOSTNAME, false)));
  const created = platform.urls.get(url.routingUrlId);
  if (created === undefined) throw new Error('the RoutingUrl was not created');
  platform.urls.set(url.routingUrlId, { ...created, status: 'active', state: 'active' });
  platform.writes.length = 0;

  const failure = await runScratch(Effect.flip(stack.deploy(site('next.example.test', false))));

  expect(JSON.stringify(failure)).toContain('RoutingUrlHostnameChangeRefused');
  expect(JSON.stringify(failure)).toContain('noDomainOwnership');
  expect(platform.writes).toEqual([]);
  expect(platform.urls.get(url.routingUrlId)?.hostname).toBe(HOSTNAME);
});

test('replacing a CustomDomain with a RoutingUrl in one deploy leaves the custom domain in place', async () => {
  const platform = fakePlatform();
  const stack = scratchStack({ providers: providersOver(platform) }, 'custom-domain-moved');
  await runScratch(stack.deploy(domain));
  const [backfilled] = platform.urls.keys();
  platform.writes.length = 0;

  const url = await runScratch(stack.deploy(site()));

  expect(url.routingUrlId).toBe(String(backfilled));
  expect(platform.writes).toEqual([`PATCH /v1/urls/${url.routingUrlId}`]);
  expect(platform.domains.size).toBe(1);
  expect(stack.stored[stack.name]?.[stack.stage]?.['domain']).toBeUndefined();
});

test('removing a CustomDomain no RoutingUrl has taken over deletes it', async () => {
  const platform = fakePlatform();
  const stack = scratchStack({ providers: providersOver(platform) }, 'custom-domain-removed');
  await runScratch(stack.deploy(domain));
  const [created] = platform.domains.keys();
  platform.writes.length = 0;

  await runScratch(stack.deploy(Effect.void));

  expect(platform.writes).toEqual([`DELETE /v1/domains/${created}`]);
  expect(platform.domains.size).toBe(0);
});
