import { blindCast } from '@internal/foundation/casts';
import * as Alchemy from 'alchemy';
import * as Alchemist from 'alchemy/Alchemist';
import type { Input } from 'alchemy/Input';
import type { StackServices } from 'alchemy/Stack';
import * as State from 'alchemy/State';
import { InMemoryService } from 'alchemy/State/InMemoryState';
import type { ConfigError } from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';

/**
 * Runs Alchemy's real plan and apply in-process, through `alchemy/Alchemist`,
 * for Composer's own provider tests; not re-exported by any public package.
 * Each scratch stack owns a private in-memory state, exposed as `state`, and what
 * Alchemy wrote to it as `stored`.
 */
export interface ScratchStackOptions<ROut> {
  readonly providers: Layer.Layer<ROut, never, StackServices>;
  readonly dev?: boolean;
  readonly adopt?: boolean;
  /** Wraps the in-memory state, as a hosted deploy converts old rows when it reads them. */
  readonly wrapState?: (service: State.StateService) => Effect.Effect<State.StateService>;
}

const STAGE = 'test';

export const scratchStack = <ROut>(options: ScratchStackOptions<ROut>, name: string) => {
  const stored: Parameters<typeof InMemoryService>[0] = {};
  const stateLayer: Layer.Layer<State.State> = Layer.effect(
    State.State,
    // One service per run, as in a hosted deploy.
    Effect.cached(Effect.flatMap(InMemoryService(stored), options.wrapState ?? Effect.succeed)),
  );

  const providers = blindCast<
    Layer.Layer<never, never, StackServices>,
    "the program's provider requirements are exactly what these providers supply; Alchemy.Stack ties the two through one inferred type that a generic ROut cannot name"
  >(options.providers);

  const stackOf = <A, R extends ROut | StackServices>(effect: Effect.Effect<A, ConfigError, R>) =>
    Alchemy.Stack(
      name,
      { providers, state: stateLayer },
      blindCast<
        Effect.Effect<A, ConfigError>,
        'its requirements are the providers above and the stack services Alchemy.Stack supplies'
      >(effect),
    );
  const build = { stage: STAGE, dev: options.dev ?? false, adopt: options.adopt ?? false };

  const planned = <A, R extends ROut | StackServices>(effect: Effect.Effect<A, ConfigError, R>) =>
    Alchemist.plan({ ...build, stack: stackOf(effect), operation: 'deploy' });

  return {
    name,
    stage: STAGE,
    state: stateLayer,
    /** What Alchemy wrote to the stack's state, by stack, stage and resource. */
    stored,
    /** Plans and applies `effect` as this stack's program; returns its output. */
    deploy: <A, R extends ROut | StackServices>(effect: Effect.Effect<A, ConfigError, R>) =>
      Effect.scoped(Effect.flatMap(planned(effect), Alchemist.apply)).pipe(
        Effect.map((output) =>
          blindCast<
            Input.Resolve<A>,
            "apply returns the program's output with every resource resolved; Alchemist.plan types that output as unknown"
          >(output),
        ),
      ),
    /** Plans `effect` as this stack's program; returns the engine plan. */
    plan: <A, R extends ROut | StackServices>(effect: Effect.Effect<A, ConfigError, R>) =>
      Effect.scoped(Effect.map(planned(effect), (plan) => plan.native)),
    /** Deletes every resource in the stack's state. */
    destroy: () =>
      Effect.scoped(
        Effect.flatMap(
          Alchemist.plan({ ...build, stack: stackOf(Effect.void), operation: 'destroy' }),
          Alchemist.apply,
        ),
      ),
  };
};

/** Runs a scratch-stack program with the services `Alchemist.layer()` provides. */
export const runScratch = <A, E>(effect: Effect.Effect<A, E, Alchemist.Services>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(Alchemist.layer())));
