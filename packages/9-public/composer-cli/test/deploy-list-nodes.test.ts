import { describe, expect, test } from 'bun:test';
import type { DeployedEnvironment } from '@internal/lowering/deployed';
import { deployListNodes } from '../src/family/deploy-list-nodes.ts';

const empty: DeployedEnvironment = {
  projectId: 'proj_1',
  branchId: 'br_1',
  nodes: [],
  services: [],
  databases: [],
  buckets: [],
};

describe('deployListNodes', () => {
  test('the root node deployed to the Project', () => {
    expect(
      deployListNodes({
        ...empty,
        nodes: [{ logicalId: 'shop', parentLogicalId: null, kind: 'module' }],
      }),
    ).toEqual([{ address: 'shop', kind: 'module', entities: [{ kind: 'project', id: 'proj_1' }] }]);
  });

  test('a service deployed to its row, a compute service with the URL a deploy prints', () => {
    expect(
      deployListNodes({
        ...empty,
        nodes: [{ logicalId: 'shop.api', parentLogicalId: 'shop', kind: 'service' }],
        services: [
          { id: 'svc_other', logicalId: 'shop.web', appEndpointDomain: 'https://web.prisma.app' },
          { id: 'svc_1', logicalId: 'shop.api', appEndpointDomain: 'https://api.prisma.app' },
        ],
      }),
    ).toEqual([
      {
        address: 'shop.api',
        kind: 'service',
        entities: [{ kind: 'compute-service', id: 'svc_1', url: 'https://api.prisma.app' }],
      },
    ]);
  });

  test('both Postgres types are databases, found among the databases', () => {
    expect(
      deployListNodes({
        ...empty,
        nodes: [
          { logicalId: 'shop.db', parentLogicalId: 'shop', kind: 'resource', type: 'postgres' },
          {
            logicalId: 'shop.raw',
            parentLogicalId: 'shop',
            kind: 'resource',
            type: 'raw-postgres',
          },
        ],
        databases: [
          { id: 'db_raw', logicalId: 'shop.raw' },
          { id: 'db_1', logicalId: 'shop.db' },
        ],
      }),
    ).toEqual([
      {
        address: 'shop.db',
        kind: 'database',
        entities: [{ kind: 'postgres-database', id: 'db_1' }],
      },
      {
        address: 'shop.raw',
        kind: 'database',
        entities: [{ kind: 'postgres-database', id: 'db_raw' }],
      },
    ]);
  });

  test('an S3 resource is a bucket, found among the buckets', () => {
    expect(
      deployListNodes({
        ...empty,
        nodes: [{ logicalId: 'shop.files', parentLogicalId: 'shop', kind: 'resource', type: 's3' }],
        buckets: [{ id: 'bkt_1', logicalId: 'shop.files' }],
      }),
    ).toEqual([
      { address: 'shop.files', kind: 'bucket', entities: [{ kind: 'bucket', id: 'bkt_1' }] },
    ]);
  });

  test('a module below the root deployed to nothing', () => {
    expect(
      deployListNodes({
        ...empty,
        nodes: [{ logicalId: 'shop.catalog', parentLogicalId: 'shop', kind: 'module' }],
      }),
    ).toEqual([{ address: 'shop.catalog', kind: 'module', entities: [] }]);
  });

  test('another resource shows its type and deployed to nothing', () => {
    expect(
      deployListNodes({
        ...empty,
        nodes: [
          {
            logicalId: 'shop.keys',
            parentLogicalId: 'shop',
            kind: 'resource',
            type: 's3-credentials',
          },
        ],
      }),
    ).toEqual([{ address: 'shop.keys', kind: 's3-credentials', entities: [] }]);
  });

  test('a node whose row is missing lists with no entities', () => {
    expect(
      deployListNodes({
        ...empty,
        nodes: [
          { logicalId: 'shop.api', parentLogicalId: 'shop', kind: 'service' },
          { logicalId: 'shop.db', parentLogicalId: 'shop', kind: 'resource', type: 'postgres' },
        ],
        services: [
          { id: 'svc_1', logicalId: 'shop.web', appEndpointDomain: 'https://web.prisma.app' },
        ],
      }),
    ).toEqual([
      { address: 'shop.api', kind: 'service', entities: [] },
      { address: 'shop.db', kind: 'database', entities: [] },
    ]);
  });

  test('no topology lists nothing', () => {
    expect(deployListNodes(empty)).toEqual([]);
  });

  test('keeps topology order', () => {
    expect(
      deployListNodes({
        ...empty,
        nodes: [
          { logicalId: 'shop', parentLogicalId: null, kind: 'module' },
          { logicalId: 'shop.z', parentLogicalId: 'shop', kind: 'module' },
          { logicalId: 'shop.a', parentLogicalId: 'shop', kind: 'module' },
        ],
      }).map((node) => node.address),
    ).toEqual(['shop', 'shop.z', 'shop.a']);
  });
});
