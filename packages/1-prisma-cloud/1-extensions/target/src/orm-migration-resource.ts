/**
 * The `OrmMigration` Alchemy resource (ADR-0022): the migration step as a
 * tracked resource. Its diff asks for an update on every deploy and every dev
 * converge, because only the ORM can tell whether anything is pending: the
 * database may have been moved by hand, or a ref's policies may be the only
 * change. `reconcile` receives the resolved props, including the database
 * `url`, and runs the ORM's migrate.
 *
 * Deploy-time only: imported by `control.ts`, the local target and tests,
 * never by the authoring entry.
 */
import { toProviderError } from '@internal/core/deploy';
import { Resource } from 'alchemy';
import * as Provider from 'alchemy/Provider';
import * as Effect from 'effect/Effect';
import { loadContractJson, resolveOrmConfig } from './orm-config.ts';
import {
  applyOrmMigration,
  type ConnectionRetry,
  OrmMigrationError,
  targetStorageHash,
} from './orm-migrate.ts';

export interface OrmMigrationProps {
  /** The database node's address, which a failure names. */
  readonly address: string;
  /** The live DB connection string (an Alchemy Output at wiring time, resolved at apply). */
  readonly url: string;
  /** On-disk migrations root, resolved from the resource's `prisma.config.ts`. */
  readonly migrationsDir: string;
  /**
   * The declared contract's `storage.storageHash`, checked against the
   * config-loaded emitted contract before the ORM runs.
   */
  readonly currentContractHash: string;
  /** The ref name or `@contract` the ORM migrates the database to. */
  readonly targetRef: string;
  /** The resource's `prisma.config.ts` path, where reconcile loads the emitted contract and any extension packs. */
  readonly configPath: string;
}

export interface OrmMigrationAttributes {
  /** The storage hash the application space is signed at after the migrate (the ORM's `signature.storageHash`). */
  readonly storageHash: string;
}

export type OrmMigration = Resource<
  'PrismaOrm.Migration',
  OrmMigrationProps,
  OrmMigrationAttributes
>;

/** The `OrmMigration` resource constructor — `yield* OrmMigration(id, props)` in the lowering. */
export const OrmMigration = Resource<OrmMigration>('PrismaOrm.Migration');

/** The `OrmMigration` provider service. `retry` is how long a database that is still starting is waited for. */
export function ormMigrationProviderService(
  retry?: ConnectionRetry,
): Provider.ProviderService<OrmMigration> {
  return {
    list: () => Effect.succeed([]),
    diff: () => Effect.succeed({ action: 'update' as const }),
    reconcile: ({ news, session }) =>
      Effect.tryPromise({
        try: async () => {
          const { contractArtifactPath, extensionPacks } = await resolveOrmConfig(news.configPath);
          let contractJson: unknown;
          try {
            contractJson = await loadContractJson(contractArtifactPath);
          } catch (error) {
            const summary = error instanceof Error ? error.message : String(error);
            throw new OrmMigrationError(
              'CONTRACT_ARTIFACT_UNREADABLE',
              `could not load the emitted contract identified by "${news.configPath}" at ` +
                `"${contractArtifactPath}": ${summary}`,
            );
          }
          const loadedContractHash = targetStorageHash(contractJson);
          if (loadedContractHash !== news.currentContractHash) {
            throw new OrmMigrationError(
              'CONTRACT_IDENTITY_MISMATCH',
              `the emitted contract identified by "${news.configPath}" has storage hash ` +
                `"${loadedContractHash}", but the database resource declared ` +
                `"${news.currentContractHash}"`,
            );
          }
          return applyOrmMigration({
            address: news.address,
            url: news.url,
            contractJson,
            migrationsDir: news.migrationsDir,
            configPath: news.configPath,
            targetRef: news.targetRef,
            extensionPacks,
            ...(retry === undefined ? {} : { retry }),
          });
        },
        catch: toProviderError,
      }).pipe(
        Effect.tap(({ summary }) => (summary === undefined ? Effect.void : session.note(summary))),
        Effect.map(({ signatureHash }) => ({ storageHash: signatureHash })),
      ),
    delete: () => Effect.void,
  };
}

/** The `OrmMigration` provider layer, for deploys and for local dev. */
export const OrmMigrationProvider = () =>
  Provider.effect(OrmMigration, Effect.succeed(ormMigrationProviderService()));
