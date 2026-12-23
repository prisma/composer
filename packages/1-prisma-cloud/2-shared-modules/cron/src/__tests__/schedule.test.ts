import { describe, expect, test } from 'bun:test';
import { defineSchedule, parseEvery, parseTimeOfDay } from '../schedule.ts';

describe('defineSchedule()', () => {
  test('lists the jobs as plain data, in the order they are written', () => {
    const schedule = defineSchedule({
      tick: '60s',
      sendReminders: { daily: '02:00', timeZone: 'America/Chicago' },
      mrr: '24h',
    });

    expect(schedule.jobs).toEqual([
      { jobId: 'tick', every: '60s' },
      { jobId: 'sendReminders', daily: '02:00', timeZone: 'America/Chicago' },
      { jobId: 'mrr', every: '24h' },
    ]);
  });

  test('an empty spec yields an empty jobs list', () => {
    expect(defineSchedule({}).jobs).toEqual([]);
  });

  test.each([
    '24 hours',
    '',
    '60',
    '10x',
    'abc',
    '0s',
    '-5s',
    '1.5h',
    '36501d',
    `${'9'.repeat(400)}s`,
  ])('rejects the interval %p, naming the job, the value and what is accepted', (every) => {
    expect(() => defineSchedule({ fine: '5m', sendReminders: every })).toThrow(
      `defineSchedule(): job "sendReminders": ${JSON.stringify(every)} is not a valid interval. Use a whole number above 0 followed by s, m, h or d, such as "30s", "5m" or "24h"`,
    );
  });

  test.each(['2:00', '24:00', '02:60', '02:00:00', '2am', '', ' 02:00', '02:00\n'])(
    'rejects the time %p, naming the job, the value and what is accepted',
    (daily) => {
      expect(() => defineSchedule({ report: { daily, timeZone: 'UTC' } })).toThrow(
        `defineSchedule(): job "report": ${JSON.stringify(daily)} is not a valid time for "daily". Use a 24-hour time written as HH:MM`,
      );
    },
  );

  // Node accepts 'PST' and both runtimes accept '+05:30' and 'EST', which has no summer time.
  test.each(['Mars/Base', 'PST', 'EST', '+05:30', ''])(
    'rejects the time zone %p, naming the job, the value and what is accepted',
    (timeZone) => {
      expect(() => defineSchedule({ report: { daily: '02:00', timeZone } })).toThrow(
        `defineSchedule(): job "report": ${JSON.stringify(timeZone)} is not a valid "timeZone". Use an IANA name such as "America/Chicago"`,
      );
    },
  );

  test('rejects a daily job without a time zone, which would otherwise get the zone of the machine', () => {
    expect(() => defineSchedule({ report: { daily: '02:00' } as never })).toThrow(
      'undefined is not a valid "timeZone"',
    );
  });

  test.each(['UTC', 'America/Chicago', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5'])(
    'accepts the time zone %p',
    (timeZone) => {
      expect(() => defineSchedule({ report: { daily: '23:59', timeZone } })).not.toThrow();
    },
  );
});

test.each([
  ['30s', 30_000],
  ['5m', 300_000],
  ['24h', 86_400_000],
  ['2d', 172_800_000],
])('parseEvery(%p) is %p ms', (every, ms) => {
  expect(parseEvery(every)).toBe(ms);
});

test('parseTimeOfDay() returns milliseconds after 00:00', () => {
  expect(parseTimeOfDay('00:00')).toBe(0);
  expect(parseTimeOfDay('23:59')).toBe(86_340_000);
});
