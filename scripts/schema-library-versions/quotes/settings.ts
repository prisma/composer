import type { SecretString } from '@prisma/composer';
import { field, secretString } from '@prisma/composer/arktype';
import node from '@prisma/composer/node';
import { compute } from '@prisma/composer-prisma-cloud';
import { type } from 'arktype';

const settings = compute({
  name: 'settings',
  deps: {},
  input: type({
    apiKey: secretString(),
    retries: 'string.integer.parse',
    port: field(type('number')),
  }),
  build: node({ module: import.meta.url, entry: './dist/server.mjs' }),
});

// TypeScript has to write this type into a declaration file, secret included.
export const readSettings = () => settings.input();

export const retries: number = readSettings().retries;
export const port: number = readSettings().port;

// @ts-expect-error a copy of a secret has lost what the secret holds
export const copied: SecretString = { ...readSettings().apiKey };
