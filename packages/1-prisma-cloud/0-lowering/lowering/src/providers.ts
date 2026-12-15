import { Credentials, Retry } from '@distilled.cloud/prisma';
import type { CallerCredentials } from '@internal/core/config';
import * as Prisma from '@internal/prisma-provider';
import * as DeployRetry from 'alchemy/DeployRetry';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import type { ManagementApiClient } from './client.ts';
import * as client from './client.ts';
import { suppliedClientOrigin, tokenClientOrigin } from './credentials.ts';
import { managementApiHttpClientLayer } from './management-api-http-client.ts';
import { customDomainMoveCheck } from './state/custom-domain-move.ts';

/** The collection a Composer deploy registers: the Prisma Cloud resources from `@internal/prisma-provider`. */
export class Providers extends Provider.ProviderCollection<Providers>()('PrismaComposer') {}

/**
 * The provider's `PrismaEnvironment`, with no token: the bundle's `HttpClient`
 * sends Management API requests through `ManagementClient`, which
 * authenticates them. The type has no case for "the HTTP client
 * authenticates", so `type` is the only value it allows, and `source` says
 * where the credential really is.
 */
const prismaEnvironment = (baseUrl: string, clientSupplied: boolean) =>
  Layer.succeed(
    Prisma.PrismaEnvironment,
    Effect.succeed({
      type: 'serviceToken' as const,
      source: clientSupplied
        ? {
            type: 'stored' as const,
            details:
              "held by the caller's Management API client (for `prisma deploy`, the `prisma` CLI's signed-in credential), which authenticates each request",
          }
        : { type: 'env' as const, details: 'PRISMA_SERVICE_TOKEN' },
      baseUrl,
    }),
  );

const operationCredentials = (apiBaseUrl: string) =>
  Layer.succeed(Credentials, Effect.succeed({ apiBaseUrl }));

/** The bundle's `HttpClient`, over `ManagementClient` (see `managementApiHttpClientLayer`). */
const managementApiHttpLayer = (origin: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      return managementApiHttpClientLayer(yield* client.ManagementClient, origin);
    }),
  );

/**
 * The live providers for the postgres family (Project,
 * Database, Connection), the compute family (App, Deployment,
 * EnvironmentVariable, CustomDomain, RoutingUrl), and the bucket family (Bucket, BucketAccessKey),
 * over the provider package's management clients, configured by
 * {@link prismaEnvironment}.
 *
 * Distilled's own retry policy suits runtime calls and gives up after two
 * retries; a deploy uses Alchemy's, which retries a transient failure up to
 * eight times over about 20 seconds.
 *
 * Composed without Alchemy's profile store
 * (`AlchemyProfile`/`CredentialsStore`): Composer deliberately runs without
 * one — no TTY prompt, no non-interactive hard-fail.
 */
const livePrismaProviders = (baseUrl: string, clientSupplied: boolean) =>
  Layer.mergeAll(
    Prisma.ProjectProvider(),
    Prisma.DatabaseProvider(),
    Prisma.ConnectionProvider(),
    Prisma.AppProvider(),
    Prisma.DeploymentProvider(),
    Prisma.EnvironmentVariableProvider(),
    Prisma.BucketProvider(),
    Prisma.BucketAccessKeyProvider(),
    Prisma.CustomDomainProvider(),
    Prisma.RoutingUrlProvider(),
  ).pipe(
    Layer.provideMerge(Prisma.PrismaClientLive),
    Layer.provideMerge(prismaEnvironment(baseUrl, clientSupplied)),
    Layer.provideMerge(operationCredentials(baseUrl)),
    Layer.provideMerge(Layer.succeed(Retry.Retry, DeployRetry.policy)),
  );

/**
 * The live providers, with the check that refuses a public URL's first deploy as a RoutingUrl when it also changes its custom domain's hostname or service.
 * Throws `DEPLOY.MANAGEMENT_API_URL_CONFLICT` when the caller supplies a client and `PRISMA_API_URL` names another host.
 */
export const providers = (credentials?: Pick<CallerCredentials<ManagementApiClient>, 'client'>) => {
  const suppliedOrigin =
    credentials?.client === undefined ? undefined : suppliedClientOrigin(process.env);
  return Layer.unwrap(
    Effect.map(
      suppliedOrigin === undefined ? tokenClientOrigin() : Effect.succeed(suppliedOrigin),
      (origin) =>
        Layer.effect(
          Providers,
          Provider.collection([
            Prisma.Project,
            Prisma.Database,
            Prisma.Connection,
            Prisma.App,
            Prisma.Deployment,
            Prisma.EnvironmentVariable,
            Prisma.Bucket,
            Prisma.BucketAccessKey,
            Prisma.CustomDomain,
            ...Prisma.RoutingUrlResources,
          ]),
        ).pipe(
          Layer.provideMerge(livePrismaProviders(origin, credentials?.client !== undefined)),
          Layer.provideMerge(managementApiHttpLayer(origin)),
          Layer.provideMerge(client.suppliedOrFromEnv(credentials, origin)),
        ),
    ),
  ).pipe(Layer.orDie, Layer.merge(customDomainMoveCheck));
};
