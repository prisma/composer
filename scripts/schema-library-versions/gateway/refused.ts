// Each statement below fails to compile for one reason, a brand. If a released declaration file lost the global
// interface that types the brands, the brands would be `any`, everything here would fit, and
// `skipLibCheck` would hide it (ADR-0076).
import {
  type DependencyEnd,
  type EnvironmentFacts,
  Load,
  type ModuleNode,
  type Pointer,
  type ProvisionNeed,
  type SecretString,
  type Value,
} from '@prisma/composer';
import { RPC_PEER_KEY, serve } from '@prisma/composer/service-rpc';
import {
  compute,
  type generatedParam,
  type STREAMS_API_KEY,
  type variable,
} from '@prisma/composer-prisma-cloud';
import { config } from '@prisma/composer-prisma-cloud/control';
import quotesService from 'quotes/service.ts';

declare const environment: EnvironmentFacts;
declare const secret: SecretString;
declare const plainPointer: Pointer<string>;
declare const secretVariable: ReturnType<typeof variable.secret>;
declare const unbrandedModule: Omit<ModuleNode, symbol>;
declare const unbrandedService: Omit<typeof quotesService, symbol>;
declare const unbrandedDependency: Omit<DependencyEnd, symbol>;

// @ts-expect-error a node is not a pointer
export const nodeForPointer: Pointer<string> = quotesService;

// @ts-expect-error a plain pointer is not a secret one
export const plainForSecret: Pointer<SecretString> = plainPointer;

// @ts-expect-error an object with the methods of a secret box is not one
export const lookAlike: SecretString = {
  expose: () => 'secret',
  toString: () => '',
  toJSON: () => '',
  valueOf: () => '',
  [Symbol.toPrimitive]: () => '',
};

// @ts-expect-error a copy of a secret has lost what the secret holds
export const copiedSecret: SecretString = { ...secret };

// @ts-expect-error a literal is not a value
export const literalForValue: Value<string> = 'dev';

// @ts-expect-error a value of one type is not a value of another
export const valueOfAnotherType: Value<number> = environment.name;

// @ts-expect-error an object without the brand is not a node
Load(unbrandedModule);

// @ts-expect-error an object without the brand is not a service
serve(unbrandedService, { rpc: { random: async () => ({ quote: '' }) } });

// @ts-expect-error an object without the brand is not a dependency
compute({ name: 'web', deps: { quotes: unbrandedDependency }, build: quotesService.build });

// @ts-expect-error an object without the brand is not a provision need
export const unbrandedNeed: ProvisionNeed = { brand: RPC_PEER_KEY, payload: undefined };

// @ts-expect-error the two provision needs have different brands
export const otherNeed: typeof STREAMS_API_KEY = RPC_PEER_KEY;

// @ts-expect-error a platform variable is not a generated value
export const variableForGenerated: ReturnType<typeof generatedParam> = secretVariable;

// @ts-expect-error a service of config() is built with service()
config('shop', { web: { options: { install: null, build: null, start: 'node server.js' } } });
