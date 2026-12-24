import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Load, module } from '@internal/core';
import type { ManagementApiClient } from '@internal/lowering';
import { PrismaCloudContainer } from '../container.ts';
import { prismaCloud } from '../exports/control.ts';
import { compute, rawPostgres } from '../exports/index.ts';
import { runRegionPreflight } from '../region-preflight.ts';

const build = {
  extension: '@prisma/composer/node',
  type: 'node',
  module: 'file:///test/service.ts',
  entry: 'server.js',
};

const graph = Load(
  module('shop', ({ provision }) => {
    provision(rawPostgres({ name: 'db' }), { id: 'db' });
    provision(compute({ name: 'web', deps: {}, build }), { id: 'web' });
  }),
);

interface Row {
  readonly name: string;
  readonly region: { readonly id: string } | null;
  readonly branchId: string;
  readonly logicalId: string | null;
  readonly isDefault?: boolean;
}

const row = (region: string | null, overrides: Partial<Row> = {}): Row => ({
  name: 'existing',
  region: region === null ? null : { id: region },
  branchId: 'br_main',
  logicalId: 'shop.existing',
  ...overrides,
});

interface Platform {
  readonly projectRegion?: string;
  readonly databases?: readonly Row[];
  readonly services?: readonly Row[];
}

const clientOf = (platform: Platform) => {
  const page = (rows: readonly Row[] = []) => ({
    data: rows,
    pagination: { nextCursor: null, hasMore: false },
  });
  const answers: Record<string, unknown> = {
    '/v1/projects/{id}': { data: { defaultRegion: platform.projectRegion ?? null } },
    '/v1/databases': page(platform.databases),
    '/v1/services': page(platform.services),
  };
  return {
    GET: async (path: string) => ({
      data: answers[path],
      response: new Response(null, { status: 200 }),
    }),
  } as unknown as ManagementApiClient;
};

const preview = {
  graph,
  configuration: {},
  secrets: {},
  container: new PrismaCloudContainer(
    { appName: 'shop', environment: 'pr-1' },
    'proj_1',
    'br_preview',
    undefined,
  ),
  environment: 'pr-1',
};

const deployPreview = (platform: Platform) =>
  runRegionPreflight(preview, { client: clientOf(platform) });

describe('a deploy that names no region, to a project without one', () => {
  test.each([
    [
      'a database',
      { databases: [row('eu-central-1')] },
      'its database "existing" is in the region eu-central-1',
    ],
    [
      'a service',
      { services: [row('eu-central-1')] },
      'its service "existing" is in the region eu-central-1',
    ],
    [
      'a database of unknown region',
      { databases: [row(null)] },
      'its database "existing" is in an unknown region',
    ],
  ])('stops before it creates a database when %s is elsewhere', async (_, platform, reason) => {
    const deploy = deployPreview(platform);
    await expect(deploy).rejects.toThrow(reason);
    await expect(deploy).rejects.toThrow('create the database "shop.db"');
  });

  test.each([
    ['the project is empty', {}],
    ['everything is in us-east-1', { databases: [row('us-east-1')], services: [row('us-east-1')] }],
    [
      'the database exists',
      { databases: [row('eu-central-1', { branchId: 'br_preview', logicalId: 'shop.db' })] },
    ],
    [
      'the database exists under its address without the app name',
      { databases: [row('eu-central-1', { branchId: 'br_preview', logicalId: 'db' })] },
    ],
    [
      'a database from before logical IDs may be it',
      { databases: [row('eu-central-1', { branchId: 'br_preview', logicalId: null })] },
    ],
    [
      'a default database gives the region',
      { databases: [row('eu-central-1', { isDefault: true })] },
    ],
  ])('goes on when %s', async (_, platform) => {
    await expect(deployPreview(platform)).resolves.toBeUndefined();
  });
});

test('goes on when the project has a region', async () => {
  await expect(
    deployPreview({ projectRegion: 'eu-west-3', services: [row('eu-central-1')] }),
  ).resolves.toBeUndefined();
});

describe("the extension's preflight", () => {
  const regionVariable = process.env['PRISMA_REGION'];
  beforeEach(() => {
    delete process.env['PRISMA_REGION'];
  });
  afterEach(() => {
    if (regionVariable !== undefined) process.env['PRISMA_REGION'] = regionVariable;
  });
  const preflight = async (extension: ReturnType<typeof prismaCloud>) =>
    extension.preflight?.({
      ...preview,
      credentials: {
        workspaceId: undefined,
        client: clientOf({ services: [row('eu-central-1')] }),
      },
    });

  test('makes the check when the deploy names no region', async () => {
    await expect(preflight(prismaCloud())).rejects.toThrow('The project has no region');
  });

  test('leaves it out when the deploy names one', async () => {
    await expect(preflight(prismaCloud({ region: 'eu-central-1' }))).resolves.toBeUndefined();
  });
});
