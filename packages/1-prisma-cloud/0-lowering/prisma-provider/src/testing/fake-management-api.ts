import { Credentials, Retry } from '@distilled.cloud/prisma';
import type { GetUrlResponseData } from '@distilled.cloud/prisma/unstable/management';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientResponse from 'effect/http/HttpClientResponse';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';

export interface ApiRequest {
  method: string;
  path: string;
  body: unknown;
}

export const data = (value: unknown): Response => Response.json({ data: value });
export const page = (values: unknown[]): Response =>
  Response.json({ data: values, pagination: { hasMore: false, nextCursor: null } });

export function fakeManagementApi(
  respond: (request: ApiRequest) => Effect.Effect<Response>,
): Layer.Layer<HttpClient.HttpClient | Credentials | Retry.Retry> {
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const url = new URL(request.url);
      const body = request.body;
      const text = body._tag === 'Uint8Array' ? new TextDecoder().decode(body.body) : '';
      const response = yield* respond({
        method: request.method,
        path: `${url.pathname}${url.search}`,
        body: text ? JSON.parse(text) : undefined,
      });
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
  return Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(
      Credentials,
      Effect.succeed({
        apiToken: Redacted.make('fake-token'),
        apiBaseUrl: 'https://api.prisma.test',
      }),
    ),
    Layer.succeed(Retry.Retry, Retry.makeDefault),
  );
}

/** A RoutingUrl as `/v1/urls` returns it: pending on `ownershipVerified`, with its two records to publish. */
export const routingUrl = (
  row: { id: string; serviceId: string; hostname: string } & Partial<GetUrlResponseData>,
): GetUrlResponseData => ({
  type: 'url',
  branchId: 'br_1',
  logicalId: null,
  status: 'pending',
  state: 'not_verified',
  certificateLimitResetsAt: null,
  conditions: {
    ownershipVerified: 'unmet',
    servicePresent: 'met',
    liveDeployment: 'met',
    dnsPointsAtSwitchboard: 'unmet',
    customDomainBound: 'unmet',
    certificateActive: 'unmet',
  },
  firstUnmetCondition: 'ownershipVerified',
  ownershipExpiry: null,
  records: [
    {
      condition: 'ownershipVerified',
      type: 'TXT',
      name: `_prisma-verification.${row.hostname}`,
      value: 'prisma-verification=token',
      ttl: 300,
    },
    {
      condition: 'dnsPointsAtSwitchboard',
      type: 'CNAME',
      name: row.hostname,
      value: 'switchboard.us-east-1.prisma.build',
      ttl: 300,
    },
  ],
  heldBy: null,
  customDomain: null,
  customDomainSyncError: null,
  switchboardDns: null,
  setupUrl: `https://console.prisma.test/urls/${row.id}`,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...row,
});
