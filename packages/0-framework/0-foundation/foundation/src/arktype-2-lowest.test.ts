import { mock } from 'bun:test';
import type { type as arkType2 } from 'arktype';
import * as arktype from 'arktype-2-lowest';
import { describeHelpers } from './test/arktype-suite.ts';

mock.module('arktype', () => arktype);

describeHelpers({
  type: arktype.type as unknown as typeof arkType2,
  helpers: await import('./arktype.ts'),
  major: 2,
});
