import * as bun from 'bun:test';
import { blindCast } from '@internal/foundation/casts';
import type * as Alchemist from 'alchemy/Alchemist';
import type { StackServices } from 'alchemy/Stack';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import type * as Scope from 'effect/Scope';
import * as TestClock from 'effect/testing/TestClock';
import * as TestConsole from 'effect/testing/TestConsole';
import { runScratch, scratchStack } from '../testing/scratch-stack.ts';
import { testStackContext } from './upstream/fixtures/StackContext.ts';

/**
 * The parts of the unpublished `@alchemy.run/test` that the tests in `upstream/`
 * call, on top of `bun test` and `scratchStack`.
 */

interface Options {
  readonly tags?: readonly string[];
  readonly timeout?: number;
}

const TIMEOUT_MS = 30_000;
const timeoutOf = (options: Options | undefined) => options?.timeout ?? TIMEOUT_MS;

export const expect = bun.expect;

export function describe(name: string, body: () => void): void;
export function describe(name: string, options: Options, body: () => void): void;
export function describe(name: string, ...rest: [() => void] | [Options, () => void]): void {
  bun.describe(name, rest.length === 1 ? rest[0] : rest[1]);
}

const testEnvironment = Layer.mergeAll(TestConsole.layer, TestClock.layer());

export const it = Object.assign(
  (name: string, body: () => void | Promise<void>, options?: Options): void => {
    bun.test(name, body, timeoutOf(options));
  },
  {
    /** Runs on a test clock, so a pending sleep only ends when the test advances it. */
    effect: <A, E>(
      name: string,
      body: () => Effect.Effect<A, E, Scope.Scope | TestClock.TestClock | TestConsole.TestConsole>,
      options?: Options,
    ): void => {
      bun.test(
        name,
        async () => {
          await Effect.runPromise(body().pipe(Effect.scoped, Effect.provide(testEnvironment)));
        },
        timeoutOf(options),
      );
    },
    live: <A, E>(
      name: string,
      body: () => Effect.Effect<A, E, Scope.Scope>,
      options?: Options,
    ): void => {
      bun.test(
        name,
        async () => {
          await Effect.runPromise(Effect.scoped(body()));
        },
        timeoutOf(options),
      );
    },
  },
);

export const make = <ROut>(options: {
  readonly providers: Layer.Layer<ROut, never, StackServices>;
  readonly adopt?: boolean;
}) => ({
  test: {
    /** Runs `body` with the providers and a scratch stack of its own that uses them. */
    provider: <E>(
      name: string,
      body: (
        stack: ReturnType<typeof scratchStack<ROut>>,
      ) => Effect.Effect<void, E, ROut | StackServices>,
      testOptions?: Options,
    ): void => {
      bun.test(
        name,
        () =>
          runScratch(
            blindCast<
              Effect.Effect<void, E, Alchemist.Services>,
              'the stack services not provided here are ones a provider under test only needs during a deploy, and scratchStack supplies them there'
            >(
              body(scratchStack(options, name)).pipe(
                Effect.provide(options.providers),
                Effect.provide(testStackContext),
                Effect.provide(PlatformServices),
                Effect.scoped,
              ),
            ),
          ),
        timeoutOf(testOptions),
      );
    },
  },
});
