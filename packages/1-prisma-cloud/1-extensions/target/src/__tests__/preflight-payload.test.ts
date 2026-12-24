import { describe, expect, test } from 'bun:test';
import {
  decodePreflightPayload,
  preflightView,
  serializeDeployPreflightPayload,
  serializeDevPreflightPayload,
} from '../control/preflight-payload.ts';

describe('the payload of a deploy', () => {
  test('holds the names of the left-out variables by service, each once and in order', () => {
    expect(
      serializeDeployPreflightPayload({
        leftOutVariableNames: { 'shop.web': ['B_KEY', 'A_KEY', 'B_KEY'], 'shop.api': ['C_KEY'] },
      }),
    ).toBe('{"leftOutVariableNames":{"shop.api":["C_KEY"],"shop.web":["A_KEY","B_KEY"]}}');
  });

  test('is absent when no file was left out, which decodes as nothing sent', () => {
    const payload = serializeDeployPreflightPayload({ leftOutVariableNames: {} });

    expect(payload).toBeUndefined();
    expect(decodePreflightPayload(payload)).toEqual({ kind: 'none' });
  });

  test('gives each service its own names, no absent variable and no version', () => {
    const preflight = preflightView(
      serializeDeployPreflightPayload({ leftOutVariableNames: { 'shop.web': ['STRIPE_KEY'] } }),
    );

    expect(preflight.leftOutVariableNames('shop.web')).toEqual(['STRIPE_KEY']);
    expect(preflight.leftOutVariableNames('shop.api')).toEqual([]);
    expect([...preflight.absentVariables]).toEqual([]);
    expect(preflight.platformVariableVersion('STRIPE_KEY')).toBeUndefined();
  });

  test('fails the deploy when it is present but cannot be read', () => {
    expect(() => decodePreflightPayload('not json')).toThrow(/payload could not be read: /);
    expect(() => decodePreflightPayload('"a string"')).toThrow(/not a JSON object/);
    for (const names of ['', '"leftOutVariableNames":{"shop.web":[42]}']) {
      expect(() => decodePreflightPayload(`{${names}}`)).toThrow(
        /"leftOutVariableNames" does not hold lists of names by service/,
      );
    }
  });
});

describe('the payload of `prisma dev`', () => {
  test('carries the absent variables and the value versions', () => {
    const preflight = preflightView(
      serializeDevPreflightPayload({
        absentVariables: ['STRIPE_WEBHOOK_SECRET'],
        platformVariableVersions: { STRIPE_SECRET_KEY: 'hmac-of-value' },
      }),
    );

    expect([...preflight.absentVariables]).toEqual(['STRIPE_WEBHOOK_SECRET']);
    expect(preflight.platformVariableVersion('STRIPE_SECRET_KEY')).toBe('hmac-of-value');
    expect(preflight.leftOutVariableNames('shop.web')).toEqual([]);
  });

  test('fails loudly when it does not parse', () => {
    expect(() => decodePreflightPayload('dev:not json')).toThrow(/prisma dev/);
    expect(() => decodePreflightPayload('dev:{"absentVariables":[]}')).toThrow(/expected shape/);
  });
});

test('with no payload nothing is absent or left out, and every version is unknown', () => {
  const preflight = preflightView(undefined);

  expect([...preflight.absentVariables]).toEqual([]);
  expect(preflight.leftOutVariableNames('shop.web')).toEqual([]);
  expect(preflight.platformVariableVersion('STRIPE_SECRET_KEY')).toBeUndefined();
});
