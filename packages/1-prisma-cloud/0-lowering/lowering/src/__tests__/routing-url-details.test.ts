import { describe, expect, test } from 'bun:test';
import { routingUrlDetails, routingUrlReportOf } from '../routing-url-details.ts';

const pending = {
  hostname: 'shop.com',
  status: 'pending' as const,
  firstUnmetCondition: 'ownershipVerified',
  setupUrl: 'https://console.prisma.io/urls/url_1',
  records: [
    { type: 'TXT', name: '_prisma-verification.shop.com', value: 'prisma-verification=token' },
    { type: 'CNAME', name: 'shop.com', value: 'switchboard.ewr.prisma.build' },
    { type: 'A', name: 'shop.com', value: '198.51.100.7' },
  ],
};

describe('a RoutingUrl in entity details', () => {
  test('reads back what was written, with every record type', () => {
    expect(routingUrlReportOf(routingUrlDetails(pending))).toEqual(pending);
  });

  test('an active one has no condition, page or records', () => {
    const active = {
      hostname: 'shop.com',
      status: 'active' as const,
      firstUnmetCondition: null,
      setupUrl: null,
      records: [],
    };

    expect(routingUrlDetails(active)).toEqual({ hostname: 'shop.com', status: 'active' });
    expect(routingUrlReportOf(routingUrlDetails(active))).toEqual(active);
  });

  test('details that are not a RoutingUrl read as nothing', () => {
    expect(routingUrlReportOf({ status: 'pending' })).toBeUndefined();
    expect(routingUrlReportOf({ hostname: 'shop.com', status: 'unknown' })).toBeUndefined();
  });
});
