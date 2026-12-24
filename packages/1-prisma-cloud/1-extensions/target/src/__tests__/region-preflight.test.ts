import { describe, expect, test } from 'bun:test';
import { Load, module } from '@internal/core';
import type { ManagementApiClient } from '@internal/lowering';
import { PrismaCloudContainer } from '../container.ts';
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

const deployPreview = (platform: {
  readonly projectRegion?: string;
  readonly databases?: readonly Row[];
  readonly services?: readonly Row[];
}) => {
  const page = (rows: readonly Row[] = []) => ({
    data: rows,
    pagination: { nextCursor: null, hasMore: false },
  });
  const answers: Record<string, unknown> = {
    '/v1/projects/{id}': { data: { defaultRegion: platform.projectRegion ?? null } },
    '/v1/databases': page(platform.databases),
    '/v1/services': page(platform.services),
  };
  const client = {
    GET: async (path: string) => ({
      data: answers[path],
      response: new Response(null, { status: 200 }),
    }),
  } as unknown as ManagementApiClient;
  return runRegionPreflight(
    {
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
    },
    { client },
  );
};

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
