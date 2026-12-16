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
  routingUrls: [],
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

  describe('a public URL', () => {
    const site = {
      logicalId: 'shop.site',
      parentLogicalId: 'shop',
      kind: 'resource',
      type: 'public-url',
    } as const;
    const row = {
      id: 'url_1',
      logicalId: 'shop.site',
      hostname: 'shop.com',
      firstUnmetCondition: null,
      setupUrl: null,
      records: [],
    };

    test('that serves is its custom domain, at https://<hostname>', () => {
      expect(
        deployListNodes({ ...empty, nodes: [site], routingUrls: [{ ...row, status: 'active' }] }),
      ).toEqual([
        {
          address: 'shop.site',
          kind: 'public-url',
          entities: [
            {
              kind: 'public-url',
              id: 'url_1',
              url: 'https://shop.com',
              details: { hostname: 'shop.com', status: 'active' },
            },
          ],
        },
      ]);
    });

    test('that is pending has no URL, carries what is still to do, and its note says what it waits on and where to check it', () => {
      expect(
        deployListNodes({
          ...empty,
          nodes: [site],
          routingUrls: [
            {
              id: 'url_other',
              logicalId: 'shop.other',
              hostname: 'other.com',
              status: 'active',
              firstUnmetCondition: null,
              setupUrl: null,
              records: [],
            },
            {
              ...row,
              status: 'pending',
              firstUnmetCondition: 'ownershipVerified',
              setupUrl: 'https://console.prisma.io/urls/url_1',
              records: [
                {
                  type: 'TXT',
                  name: '_prisma-verification.shop.com',
                  value: 'prisma-verification=token',
                },
                { type: 'CNAME', name: 'shop.com', value: 'switchboard.ewr.prisma.build' },
              ],
            },
          ],
        }),
      ).toEqual([
        {
          address: 'shop.site',
          kind: 'public-url',
          entities: [
            {
              kind: 'public-url',
              id: 'url_1',
              details: {
                hostname: 'shop.com',
                status: 'pending',
                firstUnmetCondition: 'ownershipVerified',
                setupUrl: 'https://console.prisma.io/urls/url_1',
                'TXT _prisma-verification.shop.com': 'prisma-verification=token',
                'CNAME shop.com': 'switchboard.ewr.prisma.build',
              },
            },
          ],
          note: 'shop.com is pending, waiting on ownershipVerified. Publish TXT _prisma-verification.shop.com = prisma-verification=token and CNAME shop.com = switchboard.ewr.prisma.build, then press Check once at https://console.prisma.io/urls/url_1.',
        },
      ]);
    });

    test('that is pending with nothing to publish says what it waits on and where to look', () => {
      const [node] = deployListNodes({
        ...empty,
        nodes: [site],
        routingUrls: [
          {
            ...row,
            status: 'pending',
            firstUnmetCondition: 'certificateActive',
            setupUrl: 'https://console.prisma.io/urls/url_1',
          },
        ],
      });

      expect(node?.note).toBe(
        'shop.com is pending, waiting on certificateActive. See its page for what to do: https://console.prisma.io/urls/url_1.',
      );
    });

    test('with no RoutingUrl of its address says so in one sentence', () => {
      expect(
        deployListNodes({
          ...empty,
          nodes: [site],
          routingUrls: [{ ...row, logicalId: null, status: 'active' }],
        }),
      ).toEqual([
        {
          address: 'shop.site',
          kind: 'public-url',
          entities: [],
          note: 'No custom domain on this Branch has this address yet.',
        },
      ]);
    });

    test("whose Branch's RoutingUrls could not be read says why", () => {
      const [node] = deployListNodes({
        ...empty,
        nodes: [site],
        routingUrlsFailure: 'status 500',
      });

      expect(node?.entities).toEqual([]);
      expect(node?.note).toBe("Could not read this Branch's custom domains: status 500");
    });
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
