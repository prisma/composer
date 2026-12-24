import { expect, test } from 'bun:test';
import * as root from '@prisma/composer-prisma-cloud';
import { urlVariableName } from '@prisma/composer-prisma-cloud/control';

test('/control exports urlVariableName', () => {
  expect(urlVariableName('web')).toBe('WEB_URL');
});

test('the package root does not export urlVariable, which only config() uses', () => {
  expect(root).not.toHaveProperty('urlVariable');
});
