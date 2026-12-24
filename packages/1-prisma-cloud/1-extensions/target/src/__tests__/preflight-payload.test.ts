import { expect, test } from 'bun:test';
import {
  decodePreflightPayload,
  preflightView,
  serializeDevPreflightPayload,
} from '../control/preflight-payload.ts';

test('the payload of `prisma dev` carries the absent variables and the value versions', () => {
  const preflight = preflightView(
    serializeDevPreflightPayload({
      absentVariables: ['STRIPE_WEBHOOK_SECRET'],
      platformVariableVersions: { STRIPE_SECRET_KEY: 'hmac-of-value' },
    }),
  );

  expect([...preflight.absentVariables]).toEqual(['STRIPE_WEBHOOK_SECRET']);
  expect(preflight.platformVariableVersion('STRIPE_SECRET_KEY')).toBe('hmac-of-value');
});

test('a payload that cannot be read fails', () => {
  expect(() => decodePreflightPayload('dev:not json')).toThrow(/prisma dev/);
  expect(() => decodePreflightPayload('dev:{"absentVariables":[]}')).toThrow(/expected shape/);
  expect(() => decodePreflightPayload('{}')).toThrow(/does not start with "dev:"/);
});

test('with no payload, as in a deploy, nothing is absent and every version is unknown', () => {
  const preflight = preflightView(undefined);

  expect(decodePreflightPayload(undefined)).toEqual({ kind: 'none' });
  expect([...preflight.absentVariables]).toEqual([]);
  expect(preflight.platformVariableVersion('STRIPE_SECRET_KEY')).toBeUndefined();
});
