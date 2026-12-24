import { mock } from 'bun:test';
import * as arktype from 'arktype-2-lowest';
import { describeHelpers } from './arktype-suite.ts';

mock.module('arktype', () => arktype);

describeHelpers({
  type: arktype.type,
  helpers: await import('./arktype.ts'),
  major: 2,
});
