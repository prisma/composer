/** `deploy` through the published family: what it tells a person about a public URL whose hostname is not serving yet. */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ok } from '@internal/foundation/result';
import { routingUrlDetails } from '@internal/lowering/routing-url-details';
import { createTestCli, mintTestJwt } from '@prisma/cli-engine/testing';
import { createComposerFamily } from '../src/exports/family.ts';
import { createOperationsDouble } from '../src/exports/testing.ts';
import { pendingPublicUrlTexts } from '../src/family/pending-public-urls.ts';

const CWD = (() => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'composer-pending-urls-')));
  fs.writeFileSync(path.join(dir, 'prisma.config.ts'), '');
  return dir;
})();

const pending = {
  kind: 'public-url',
  id: 'url_1',
  details: routingUrlDetails({
    hostname: 'shop.com',
    status: 'pending',
    firstUnmetCondition: 'ownershipVerified',
    setupUrl: 'https://console.prisma.io/urls/url_1',
    records: [
      { type: 'TXT', name: '_prisma-verification.shop.com', value: 'prisma-verification=token' },
      { type: 'CNAME', name: 'shop.com', value: 'switchboard.cdg.prisma.build' },
      { type: 'A', name: 'shop.com', value: '198.51.100.7' },
    ],
  }),
};

const summary = {
  app: 'shop',
  findings: { unset: [] },
  nodes: [
    {
      address: 'shop.web',
      entities: [
        {
          kind: 'compute',
          id: 'svc_1',
          url: 'https://svc_1.cdg.prisma.build',
          details: { status: 'pending', input: '{"secret":"document"}' },
        },
      ],
    },
    { address: 'shop.site', entities: [pending] },
    {
      address: 'shop.live',
      entities: [
        {
          kind: 'public-url',
          id: 'url_2',
          url: 'https://live.com',
          details: { hostname: 'live.com', status: 'active' },
        },
      ],
    },
  ],
};

const SHOP_SITE = [
  'shop.site: shop.com is pending, waiting on ownershipVerified.',
  '  Publish these DNS records at your DNS host:',
  '    TXT    _prisma-verification.shop.com  prisma-verification=token',
  '    CNAME  shop.com                       switchboard.cdg.prisma.build',
  '    A      shop.com                       198.51.100.7',
  '  Then press Check once at https://console.prisma.io/urls/url_1.',
  '  This is as of the last change this deploy made to it; its page shows the current state.',
].join('\n');

describe('a pending public URL after deploy', () => {
  test('from the details the deploy writes, lists every record to publish, the page to press Check on and that it may be out of date, and nothing of other entities', () => {
    expect(pendingPublicUrlTexts(summary)).toEqual([SHOP_SITE]);
  });

  test('with nothing left to publish, says what it waits on and where to look, and nothing about publishing', () => {
    const certificate = {
      kind: 'public-url',
      id: 'url_3',
      details: routingUrlDetails({
        hostname: 'www.shop.com',
        status: 'pending',
        firstUnmetCondition: 'certificateActive',
        setupUrl: 'https://console.prisma.io/urls/url_3',
        records: [],
      }),
    };

    expect(
      pendingPublicUrlTexts({
        ...summary,
        nodes: [{ address: 'shop.www', entities: [certificate] }],
      }),
    ).toEqual([
      [
        'shop.www: www.shop.com is pending, waiting on certificateActive.',
        '  See its page for what to do: https://console.prisma.io/urls/url_3.',
        '  This is as of the last change this deploy made to it; its page shows the current state.',
      ].join('\n'),
    ]);
  });

  test('a summary with no pending public URL says nothing', () => {
    expect(pendingPublicUrlTexts({ ...summary, nodes: summary.nodes.slice(2) })).toEqual([]);
  });

  test('the published deploy command prints it as a warning, and keeps compute details out', async () => {
    const double = createOperationsDouble({ deploy: ok({ summary, durationMs: 0 }) });
    const family = createComposerFamily({ operations: double.operations });
    const cli = createTestCli({
      commandFamilies: [family],
      commands: family.commands,
      groups: {
        deploy: { brief: 'Deploy the app.' },
        dev: { brief: 'Run the app on this machine.' },
        emulator: { brief: 'The local emulators on this machine.' },
      },
      config: {
        deploy: {
          entry: path.join(CWD, 'shop.ts'),
          extensions: [{ id: 'ext-a', nodes: {} }],
          state: {
            extension: 'ext-a',
            create: (): never => {
              throw new Error('the double deploys nothing');
            },
          },
        },
      },
      environmentCredential: {
        token: mintTestJwt({
          sub: 'user_1',
          workspace_id: 'ws_1',
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
        refreshToken: undefined,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });

    const result = await cli.run(['deploy', '--format', 'human'], { cwd: CWD });

    expect(result.exitCode).toBe(0);
    for (const line of SHOP_SITE.split('\n')) expect(result.stderr).toContain(line.trim());
    expect(result.stderr).not.toContain('secret');
    expect(result.stderr).not.toContain('live.com is pending');
  });
});
