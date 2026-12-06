/**
 * The `Release` Alchemy resource: a template Service's `release` command, run on the deploying
 * machine in the Service's folder. Like `OrmMigration`, its diff asks for an update on every deploy
 * and every dev converge, and every Deployment of the lowering waits for it.
 *
 * Alchemy writes a resource's props to its state as they are, `Redacted` values included, so the
 * template variables never enter the props: the lowering hands them over in this process and the
 * props carry only the key they are kept under.
 */
import { toProviderError } from '@internal/core/deploy';
import { runRelease } from '@internal/lowering/compute';
import { Resource } from 'alchemy';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';

export interface ReleaseProps {
  /** The Service's address, which a failure names. */
  readonly address: string;
  readonly command: string;
  /** The Service folder, relative to `configDirectory`. */
  readonly dir: string;
  /** The absolute folder of prisma.config.ts. */
  readonly configDirectory: string;
  /** The key `handOverVariables` kept the template variables under. */
  readonly variables: string;
}

export type Release = Resource<'PrismaCloud.Release', ReleaseProps, Record<never, never>>;

/** The `Release` resource constructor — `yield* Release(id, props)` in the lowering. */
export const Release = Resource<Release>('PrismaCloud.Release');

const handedOver = new Map<string, Readonly<Record<string, string>>>();

/**
 * Keeps `variables` in this process for the Release `id` to run with, and returns the key its
 * props carry in their place. The key is the same on every evaluation: Alchemy reconciles a
 * resource again while its props keep changing.
 */
export function handOverVariables(id: string, variables: Readonly<Record<string, string>>): string {
  handedOver.set(id, variables);
  return id;
}

function variablesFor(key: string, address: string): Readonly<Record<string, string>> {
  const variables = handedOver.get(key);
  if (variables === undefined) {
    throw new Error(
      `the release of "${address}" has no template variables: they are handed over in the process that lowers the app, and this is a different one.`,
    );
  }
  return variables;
}

export function releaseProviderService(): Provider.ProviderService<Release> {
  return {
    list: () => Effect.succeed([]),
    diff: () => Effect.succeed({ action: 'update' as const }),
    reconcile: ({ news }) =>
      Effect.tryPromise({
        try: () =>
          runRelease({
            address: news.address,
            command: news.command,
            dir: news.dir,
            configDirectory: news.configDirectory,
            variables: variablesFor(news.variables, news.address),
          }),
        catch: toProviderError,
      }).pipe(Effect.as({})),
    delete: () => Effect.void,
  };
}

/** The `Release` provider layer, for deploys and for local dev. */
export const ReleaseProvider = () =>
  Provider.effect(Release, Effect.succeed(releaseProviderService()));
