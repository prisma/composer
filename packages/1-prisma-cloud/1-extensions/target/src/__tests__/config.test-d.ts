import { test } from 'vitest';
import { service } from '../control/config.ts';

test('service() takes a start command or a static folder, never both or neither', () => {
  service({ install: 'npm ci', build: 'npm run build', start: 'node server.js' });
  service({ install: 'npm ci', build: 'npm run build', static: 'dist' });
  // @ts-expect-error a Service starts one way: with start or with static
  service({ install: 'npm ci', build: 'npm run build', start: 'node server.js', static: 'dist' });
  // @ts-expect-error a Service needs start or static
  service({ install: 'npm ci', build: 'npm run build' });
});

test('service() takes build: null for a Service with no build step, but never leaves build out', () => {
  service({ install: 'npm ci', build: null, static: '.' });
  // @ts-expect-error build is always written, as a command or null
  service({ install: 'npm ci', start: 'node server.js' });
});

test('service() takes install: null for a Service with nothing to install, but never leaves install out', () => {
  service({ install: null, build: null, static: '.' });
  // @ts-expect-error install is always written, as a command or null
  service({ build: null, start: 'node server.js' });
});
