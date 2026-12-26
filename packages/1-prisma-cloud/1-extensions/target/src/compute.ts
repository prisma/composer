import type {
  BuildAdapter,
  COMPOSER_VERSION,
  ComposerVersion,
  Config,
  Deps,
  Expose,
  HydratedDeps,
  InputValueOf,
  NODE,
  RunnableServiceNode,
  ServiceNode,
} from '@internal/core';
import { hydrateSync, number, service } from '@internal/core';
import { hiddenState } from '@internal/foundation/brand';
import { blindCast } from '@internal/foundation/casts';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { deserialize, inputKey, readInput, readOrigin, stashRows } from './serializer.ts';

const reservedParams = { port: number({ default: 3000 }) } as const;
type ReservedParams = typeof reservedParams;

/** What one service has read in this process, each part once. */
interface Boot {
  config?: Config;
  deps?: HydratedDeps<Deps>;
  input?: { readonly value: unknown };
  origin?: string;
}

const boots = hiddenState<Boot>();

function processConfig(service: ServiceNode): Config {
  const boot = boots.of(service);
  boot.config ??= deserialize(service, '');
  return boot.config;
}

/**
 * A Prisma Compute service — declarations only (deps + one input schema +
 * build + the ports it exposes), no descriptor. The reserved `port` param
 * rides its own channel (ADR-0042 leaves it untouched); a dependency named
 * like it fails at authoring.
 *
 *   · run(address, boot, inputDocument) — the process controller: deserialize
 *     the platform environment (keyed off `address`, the extension's one
 *     environment read) into a typed Config, with the artifact's input
 *     document in place of any `COMPOSER_<ADDRESS>_INPUT` variable; re-emit it
 *     (and the input document) under address-free process-local stash keys,
 *     then call boot() to start the app's entry.
 *   · load() / input() — called from inside the app's entry: read the stash;
 *     load() hydrates + memoizes the deps, input() parses the input document,
 *     replaces each marker with its platform variable's value (a secret in a
 *     redacting box, an unset one left out), validates with the declared
 *     schema, and memoizes (ADR-0042).
 *   · origin() — this service's platform-assigned public origin, read from the
 *     stash `run()` populates; memoized per process.
 *   · port() — this service's resolved reserved port (the value `run()` routes
 *     to and exports as PORT), read from that same stash via processConfig();
 *     defaults to 3000 when the platform binds none.
 *
 * The underlying node carries `extension: '@prisma/composer-prisma-cloud'` —
 * the control-plane registry key `prisma deploy` resolves through the
 * app's `prisma.config.ts` (ADR-0017). This module loads nothing at
 * deploy time; nodes are pure data until run() or load() is called.
 */
export class ComputeService<
  D extends Deps,
  I extends StandardSchemaV1 | undefined,
  E extends Expose,
> implements RunnableServiceNode<D, ReservedParams, E, I>
{
  // `declare` — no initializer, so the constructor's `Object.assign(this, node)`
  // supplies these at runtime without a field initializer clobbering it
  // afterward. Member types copied verbatim from core's ServiceNode/
  // RunnableServiceNode so this class is an honest `implements`, not a cast.
  declare readonly [NODE]: true;
  declare readonly [COMPOSER_VERSION]?: ComposerVersion;
  declare readonly kind: 'service';
  declare readonly name: string;
  declare readonly extension: string;
  declare readonly type: string;
  declare readonly inputs: D;
  declare readonly params: ReservedParams;
  declare readonly inputSchema: I;
  declare readonly build: BuildAdapter;
  declare readonly expose: E | undefined;
  /** Whether the service listens on its port. `prisma dev` waits for the port only when it does. */
  readonly listens: boolean;

  constructor(node: ServiceNode<D, ReservedParams, E, I>, listens: boolean) {
    Object.assign(this, node);
    this.listens = listens;
    boots.set(this, {});
  }

  async run(address: string, boot: () => Promise<unknown>, inputDocument?: unknown) {
    const fromArtifact =
      inputDocument === undefined ? {} : { [inputKey(address)]: JSON.stringify(inputDocument) };
    // The address-free stash, PORT and HOST — the same rows a dev server is
    // started with under `prisma dev` (ADR-0056), so the two cannot drift.
    Object.assign(process.env, stashRows(this, address, { ...process.env, ...fromArtifact }));
    return boot();
  }

  load(): HydratedDeps<D> {
    const boot = boots.of(this);
    boot.deps ??= hydrateSync(this, processConfig(this));
    return blindCast<
      HydratedDeps<D>,
      'hydrateSync returns HydratedDeps<Deps>; for this node the deps are D'
    >(boot.deps);
  }

  input(): InputValueOf<I> {
    const boot = boots.of(this);
    boot.input ??= { value: readInput(this, '') };
    return blindCast<
      InputValueOf<I>,
      "readInput validates the hydrated document with this node's own declared schema, so its unknown return is exactly the schema's inferred output"
    >(boot.input.value);
  }

  /** This service's platform-assigned public origin — read from the stash
   *  run() populates and memoized per process. Throws if called before run()
   *  has stashed it (readOrigin's pinned message). */
  origin(): string {
    const boot = boots.of(this);
    boot.origin ??= readOrigin();
    return boot.origin;
  }

  /** This service's resolved reserved port — the value run() routes to and
   *  exports as PORT — read the same way load() reads the stash. Defaults to
   *  3000 when the platform binds none. */
  port(): number {
    const port = processConfig(this).service['port'];
    if (typeof port !== 'number') {
      throw new Error(
        `service "${this.name}" resolved a non-numeric port — the reserved port param is number({ default: 3000 }), so a stashed config always carries a number here.`,
      );
    }
    return port;
  }
}

export const compute = <
  D extends Deps,
  I extends StandardSchemaV1 | undefined = undefined,
  E extends Expose = Record<never, never>,
>(def: {
  name: string;
  deps: D;
  input?: I;
  build: BuildAdapter;
  expose?: E;
  /** `false` for a service that never listens on its port, such as a scheduler. Defaults to `true`. */
  listens?: boolean;
}): ComputeService<D, I, E> => {
  // A dependency whose name collides with the reserved `port` param would
  // share its config-key prefix; fail at authoring instead.
  for (const reserved of Object.keys(reservedParams)) {
    if (reserved in def.deps) {
      throw new Error(
        `compute(): dependency "${reserved}" collides with the reserved service param of the same name — rename the dependency.`,
      );
    }
  }

  const node = service<D, ReservedParams, E, I>({
    name: def.name,
    extension: '@prisma/composer-prisma-cloud',
    type: 'compute',
    inputs: def.deps,
    params: reservedParams,
    ...(def.input !== undefined ? { input: def.input } : {}),
    build: def.build,
    ...(def.expose !== undefined ? { expose: def.expose } : {}),
  });

  const instance = new ComputeService<D, I, E>(node, def.listens ?? true);
  Object.freeze(instance);
  return instance;
};
