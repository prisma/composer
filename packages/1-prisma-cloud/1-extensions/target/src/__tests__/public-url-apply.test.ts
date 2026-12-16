/** A hostname public URL under the real Alchemy apply engine and the real `Prisma.RoutingUrl` provider, against a fake Management API. */
import { describe, expect, mock, spyOn, test } from 'bun:test';
import type { GetUrlResponseData } from '@distilled.cloud/prisma/unstable/management';
import { Load, module } from '@internal/core';
import type { ContainerInstance } from '@internal/core/config';
import type { LowerContext } from '@internal/core/deploy';
import { rawHttpContract } from '@internal/http';
import { routingUrlEntity } from '@internal/lowering/routing-url-details';
import * as Prisma from '@internal/prisma-provider';
import {
  data,
  fakeManagementApi,
  page,
  routingUrl,
  runScratch,
  scratchStack,
} from '@internal/prisma-provider/testing';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import { compute } from '../compute.ts';
import { publicUrlDescriptor } from '../descriptors/public-url.ts';
import { localTargetDescriptor } from '../local-target/descriptor.ts';
import { publicUrl } from '../public-url.ts';
import { routingUrlTakeoverCheck } from '../routing-url-takeover.ts';

// The providers look up the hostname's authoritative nameservers. With none found, they do not wait and touch no network.
const realDns = await import('node:dns/promises');
mock.module('node:dns/promises', () => ({
  ...realDns,
  resolveNs: () => Promise.reject(new Error('no DNS in this test')),
  resolve4: () => Promise.reject(new Error('no DNS in this test')),
}));

const API = 'https://api.prisma.test';
const CREATED_AT = '2026-12-01T00:00:00.000Z';
const APP_IDS: Readonly<Record<string, string>> = { web: 'app_1', admin: 'app_2' };

const ref = (collection: string, id: string) => ({
  id,
  url: `${API}/v1/${collection}/${id}`,
  name: id,
});

const app = (id: string, displayName: string): Record<string, unknown> & { id: string } => ({
  ...ref('services', id),
  type: 'app',
  name: displayName,
  region: { id: 'us-east-1', name: 'US East' },
  projectId: 'proj_1',
  branchId: 'br_1',
  latestDeploymentId: null,
  appEndpointDomain: `https://${id}.us-east-1.prisma.build`,
  createdAt: CREATED_AT,
  logicalId: null,
});

const customDomain = (id: string, appId: string, hostname: string) => ({
  ...ref('domains', id),
  type: 'custom-domain',
  hostname,
  appId,
  status: 'active',
  foundryStatus: 'active',
  failureReason: null,
  failureCategory: null,
  certExpiresAt: null,
  dnsRecords: [],
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
});

const notFound = () =>
  Response.json({ error: { code: 'not_found', message: 'gone' } }, { status: 404 });

/**
 * Apps, RoutingUrls and custom domains over one in-memory store. Like the
 * platform since its backfill, a new custom domain also gets a RoutingUrl row
 * with no `logicalId`.
 */
function fakePlatform() {
  const apps = new Map<string, ReturnType<typeof app>>();
  const urls = new Map<string, GetUrlResponseData>();
  const domains = new Map<string, ReturnType<typeof customDomain>>();
  const writes: string[] = [];
  let next = 1;

  const respond = (method: string, url: URL, input: Record<string, unknown>): Response => {
    const path = url.pathname;
    const [, , collection, id, child] = path.split('/');
    if (path === '/v1/projects/proj_1/branches') {
      return page([
        {
          ...ref('branches', 'br_1'),
          type: 'branch',
          gitName: 'main',
          isDefault: true,
          role: 'production',
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT,
          project: ref('projects', 'proj_1'),
        },
      ]);
    }
    if (path === '/v1/projects/proj_1/branches/br_1/urls') {
      const logicalId = url.searchParams.get('logicalId');
      return page(
        [...urls.values()].filter((u) => logicalId === null || u.logicalId === logicalId),
      );
    }
    if (path === '/v1/projects/proj_1') {
      return data({
        ...ref('projects', 'proj_1'),
        type: 'project',
        createdAt: CREATED_AT,
        defaultRegion: 'us-east-1',
        logicalId: null,
        workspace: ref('workspaces', 'ws_1'),
      });
    }
    if (path === '/v1/workspaces/ws_1/domain-ownerships') return page([]);
    if (path === '/v1/workspaces/ws_1/domain-ownerships/verification') {
      const domain = url.searchParams.get('domain');
      return data({
        type: 'TXT',
        name: `_prisma-verification.${domain}`,
        value: 'prisma-verification=token',
        ttl: 300,
      });
    }
    if (collection === 'services' && child === 'urls') {
      if (method === 'GET') return page([...urls.values()].filter((u) => u.serviceId === id));
      const created = routingUrl({
        id: `url_${next++}`,
        serviceId: String(id),
        hostname: String(input['hostname']),
        logicalId: typeof input['logicalId'] === 'string' ? input['logicalId'] : null,
      });
      urls.set(created.id, created);
      return Response.json({ data: created }, { status: 201 });
    }
    if (collection === 'services') {
      if (method === 'POST') {
        const displayName = String(input['displayName']);
        const created = {
          ...app(APP_IDS[displayName] ?? `app_${next++}`, displayName),
          logicalId: typeof input['logicalId'] === 'string' ? input['logicalId'] : null,
        };
        apps.set(created.id, created);
        return data(created);
      }
      if (id === undefined) return page([...apps.values()]);
      if (method === 'DELETE') {
        apps.delete(id);
        return new Response(null, { status: 204 });
      }
      const found = apps.get(id);
      if (found === undefined) return notFound();
      if (method === 'PATCH') apps.set(id, { ...found, ...input });
      return data(apps.get(id));
    }
    if (collection === 'urls' && id !== undefined) {
      const found = urls.get(id);
      if (found === undefined) return notFound();
      if (method === 'DELETE') {
        urls.delete(id);
        return new Response(null, { status: 204 });
      }
      if (method === 'PATCH') {
        const { createDomainOwnership: _, ...change } = input;
        urls.set(id, { ...found, ...change });
      }
      return data(urls.get(id));
    }
    if (collection === 'apps' && child === 'domains') {
      if (method === 'GET') return page([...domains.values()].filter((d) => d.appId === id));
      const created = customDomain(`dom_${next++}`, String(id), String(input['hostname']));
      domains.set(created.id, created);
      const backfilled = routingUrl({
        id: `url_${next++}`,
        serviceId: String(id),
        hostname: created.hostname,
        status: 'active',
        state: 'active',
      });
      urls.set(backfilled.id, backfilled);
      return Response.json({ data: created }, { status: 201 });
    }
    if (collection === 'domains' && id !== undefined) {
      const found = domains.get(id);
      if (found === undefined) return notFound();
      if (method === 'DELETE') {
        domains.delete(id);
        return new Response(null, { status: 204 });
      }
      return data(found);
    }
    return Response.json(
      { error: { code: 'unhandled', message: `${method} ${path}` } },
      { status: 400 },
    );
  };

  const api = fakeManagementApi(({ method, path, body }) =>
    Effect.sync(() => {
      const url = new URL(path, API);
      if (method !== 'GET') writes.push(`${method} ${url.pathname}`);
      return respond(method, url, { ...Object(body) });
    }),
  );
  return { api, apps, urls, domains, writes };
}

function stackOver(platform: ReturnType<typeof fakePlatform>, name: string) {
  const providers = Layer.effect(
    Prisma.Providers,
    Provider.collection([Prisma.App, Prisma.CustomDomain, ...Prisma.RoutingUrlResources]),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Prisma.AppProvider(),
        Prisma.CustomDomainProvider(),
        Prisma.RoutingUrlProvider(),
      ),
    ),
    Layer.provideMerge(Prisma.PrismaClientLive),
    Layer.provideMerge(
      Layer.succeed(
        Prisma.PrismaEnvironment,
        Effect.succeed({
          type: 'serviceToken' as const,
          serviceToken: Redacted.make('fake-token'),
          source: { type: 'env' as const },
          baseUrl: API,
        }),
      ),
    ),
    Layer.provideMerge(platform.api),
    Layer.merge(routingUrlTakeoverCheck),
  );
  return scratchStack({ providers, dev: false }, name);
}

const build = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};
const web = compute({ name: 'web', deps: {}, build, expose: { http: rawHttpContract } });
const admin = compute({ name: 'admin', deps: {}, build, expose: { http: rawHttpContract } });

const apps = Effect.gen(function* () {
  const declare = (name: string) =>
    Prisma.App(`shop.${name}`, { project: 'proj_1', displayName: name });
  return { web: yield* declare('web'), admin: yield* declare('admin') };
});

/** The deploy as Composer 0.44.0 and earlier made it: one custom domain per named hostname. */
function customDomainProgram(hostname: string) {
  return Effect.gen(function* () {
    const { web } = yield* apps;
    yield* Prisma.CustomDomain(`shop.site.domain.${hostname}`, { app: web.appId, hostname });
  });
}

/** The services' Apps, then the public URL's lowering, as core runs it after the target service's deploy. */
function program(hostname: string, target: 'web' | 'admin' = 'web') {
  const graph = Load(
    module('shop', ({ provision }) => {
      const services = { web: provision(web), admin: provision(admin) };
      provision(publicUrl({ id: 'site', url: hostname, target: services[target].http }));
    }),
  );
  const site = graph.nodes.find((n) => n.id === 'shop.site');
  const lowering = publicUrlDescriptor();
  if (lowering.kind !== 'resource') throw new Error('expected a resource descriptor');
  return Effect.gen(function* () {
    const declared = yield* apps;
    const service = declared[target];
    const ctx = {
      id: 'shop.site',
      address: 'shop.site',
      node: site?.node,
      graph,
      lowered: new Map([
        [`shop.${target}`, { serviceId: service.appId, url: service.appEndpointDomain }],
      ]),
    } as unknown as LowerContext;
    return yield* lowering(ctx) as unknown as Effect.Effect<{
      entities: Record<string, unknown>[];
    }>;
  });
}

/** The public URL's lowering alone, on a target service already lowered as `serviceId`. */
function lowerOn(hostname: string, serviceId: string) {
  const graph = Load(
    module('shop', ({ provision }) => {
      provision(publicUrl({ id: 'site', url: hostname, target: provision(web).http }));
    }),
  );
  const ctx = {
    id: 'shop.site',
    address: 'shop.site',
    node: graph.nodes.find((n) => n.id === 'shop.site')?.node,
    graph,
    lowered: new Map([['shop.web', { serviceId, url: 'http://localhost:4000' }]]),
  } as unknown as LowerContext;
  const lowering = publicUrlDescriptor();
  if (lowering.kind !== 'resource') throw new Error('expected a resource descriptor');
  return lowering(ctx) as unknown as Effect.Effect<{ entities: Record<string, unknown>[] }>;
}

function failureText(exit: Exit.Exit<unknown, unknown>): string {
  return Exit.isFailure(exit) ? String(exit.cause) : '';
}

describe('a hostname public URL under the Alchemy apply engine', () => {
  test('declares one RoutingUrl under the address, and reports it pending with the records to publish', async () => {
    const platform = fakePlatform();
    const stack = stackOver(platform, 'public-url-pending');

    const { entities } = await runScratch(stack.deploy(program('shop.com')));

    expect(platform.writes).toEqual([
      'POST /v1/services',
      'POST /v1/services',
      'POST /v1/services/app_1/urls',
    ]);
    expect(platform.urls.get('url_1')).toMatchObject({
      hostname: 'shop.com',
      logicalId: 'shop.site',
    });
    expect(stack.stored[stack.name]?.[stack.stage]?.['shop.site']?.resourceType).toBe(
      'Prisma.RoutingUrl',
    );
    expect(entities as unknown[]).toEqual([
      {
        kind: 'public-url',
        id: 'url_1',
        details: {
          hostname: 'shop.com',
          status: 'pending',
          firstUnmetCondition: 'ownershipVerified',
          setupUrl: 'https://console.prisma.test/urls/url_1',
          'TXT _prisma-verification.shop.com': 'prisma-verification=token',
          'CNAME shop.com': 'switchboard.us-east-1.prisma.build',
        },
      },
    ]);
  });

  test('an app deployed with a custom domain moves: the RoutingUrl takes over its row and no custom domain delete is sent', async () => {
    const platform = fakePlatform();
    const stack = stackOver(platform, 'public-url-from-custom-domain');
    await runScratch(stack.deploy(customDomainProgram('shop.com')));
    const [backfilled] = platform.urls.keys();
    platform.writes.length = 0;

    const { entities } = await runScratch(stack.deploy(program('shop.com')));

    expect(platform.writes).toEqual([`PATCH /v1/urls/${backfilled}`]);
    expect(platform.urls.get(String(backfilled))?.logicalId).toBe('shop.site');
    expect(platform.domains.size).toBe(1);
    const rows = stack.stored[stack.name]?.[stack.stage] ?? {};
    expect(Object.keys(rows).filter((fqn) => fqn.startsWith('shop.site'))).toEqual(['shop.site']);
    expect(entities).toMatchObject([{ id: backfilled, url: 'https://shop.com' }]);
  });

  test('each deploy through the same providers reads the deploy state afresh, so the deploy after the move may change the hostname', async () => {
    const platform = fakePlatform();
    const stack = stackOver(platform, 'public-url-after-move');
    await runScratch(stack.deploy(customDomainProgram('shop.com')));
    await runScratch(stack.deploy(program('shop.com')));
    const [backfilled] = platform.urls.keys();
    const row = platform.urls.get(String(backfilled));
    if (row === undefined) throw new Error('the custom domain left no row');
    platform.urls.set(row.id, { ...row, status: 'pending', state: 'not_verified' });
    platform.writes.length = 0;

    await runScratch(stack.deploy(program('new.shop.com')));

    expect(platform.writes).toEqual([`PATCH /v1/urls/${row.id}`]);
    expect(platform.urls.get(row.id)?.hostname).toBe('new.shop.com');
  });

  test('the first deploy of an app deployed with a custom domain refuses a hostname change before applying anything', async () => {
    const platform = fakePlatform();
    const stack = stackOver(platform, 'public-url-custom-domain-hostname');
    await runScratch(stack.deploy(customDomainProgram('shop.com')));
    platform.writes.length = 0;

    const exit = await runScratch(Effect.exit(stack.deploy(program('new.shop.com'))));

    expect(failureText(exit)).toContain('RoutingUrlTakeoverRefused');
    expect(failureText(exit)).toContain("its hostname from 'shop.com' to 'new.shop.com'");
    expect(failureText(exit)).toContain('Deploy once with the hostname and target it had before');
    expect(platform.writes).toEqual([]);
    expect(platform.domains.size).toBe(1);
  });

  test('the first deploy of an app deployed with a custom domain refuses a service change before applying anything', async () => {
    const platform = fakePlatform();
    const stack = stackOver(platform, 'public-url-custom-domain-service');
    await runScratch(stack.deploy(customDomainProgram('shop.com')));
    platform.writes.length = 0;

    const exit = await runScratch(Effect.exit(stack.deploy(program('shop.com', 'admin'))));

    expect(failureText(exit)).toContain("its service from 'shop.web' to 'shop.admin'");
    expect(platform.writes).toEqual([]);
  });

  test('a hostname change on a serving RoutingUrl fails with the resource error and keeps the old hostname', async () => {
    const platform = fakePlatform();
    const stack = stackOver(platform, 'public-url-serving-change');
    await runScratch(stack.deploy(program('shop.com')));
    const serving = platform.urls.get('url_1');
    if (serving === undefined) throw new Error('the RoutingUrl was not created');
    platform.urls.set('url_1', { ...serving, status: 'active', state: 'active' });
    platform.writes.length = 0;

    const exit = await runScratch(Effect.exit(stack.deploy(program('new.shop.com'))));

    expect(failureText(exit)).toContain('RoutingUrlHostnameChangeRefused');
    expect(failureText(exit)).toContain(
      "Prisma RoutingUrl 'shop.com' is serving, and 'new.shop.com' cannot be shown to serve yet.",
    );
    expect(platform.writes).toEqual([]);
    expect(platform.urls.get('url_1')?.hostname).toBe('shop.com');
  });
});

describe('a public URL entity', () => {
  test('has a url only once the hostname is active, and no records then', () => {
    const active = {
      id: 'url_1',
      hostname: 'shop.com',
      status: 'active',
      firstUnmetCondition: null,
      setupUrl: null,
      records: [],
    } as const;

    expect(routingUrlEntity({ ...active, records: [] })).toEqual({
      kind: 'public-url',
      id: 'url_1',
      url: 'https://shop.com',
      details: { hostname: 'shop.com', status: 'active' },
    });
  });
});

describe('a hostname public URL under the local providers', () => {
  const container: ContainerInstance = {
    input: { appName: 'shop', environment: 'dev' },
    serialize: () => 'x',
  };
  const providers = localTargetDescriptor().providers({
    container,
    devDir: '/nonexistent/.prisma-composer/dev/dev',
    plainVariableText: {},
    namedSecrets: {},
  });

  test('an app deployed with a custom domain moves under prisma dev, even with a new hostname, and replaces the custom domain row and calls nothing', async () => {
    const fetch = spyOn(globalThis, 'fetch');
    const stack = scratchStack({ providers, dev: false }, 'local-public-url-from-custom-domain');
    await runScratch(
      stack.deploy(
        Prisma.CustomDomain('shop.site.domain.shop.com', {
          app: 'local-app',
          hostname: 'shop.com',
        }) as unknown as Effect.Effect<unknown>,
      ),
    );

    const { entities } = await runScratch(stack.deploy(lowerOn('new.shop.com', 'local-app')));

    expect(Object.keys(stack.stored[stack.name]?.[stack.stage] ?? {})).toEqual(['shop.site']);
    expect(entities as unknown[]).toEqual([
      {
        kind: 'public-url',
        id: 'local-shop.site',
        url: 'https://new.shop.com',
        details: { hostname: 'new.shop.com', status: 'active' },
      },
    ]);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });
});
