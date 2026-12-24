import { describe, expect, test } from 'bun:test';
import { defineSchedule, parseEvery } from '../schedule.ts';

describe('defineSchedule()', () => {
  test('lists the jobs as plain data, in the order they are written', () => {
    const schedule = defineSchedule({
      tick: '60s',
      sendReminders: { cron: '0 2 * * *', timeZone: 'America/Chicago' },
      mrr: '24h',
    });

    expect(schedule.jobs).toEqual([
      { jobId: 'tick', every: '60s' },
      { jobId: 'sendReminders', cron: '0 2 * * *', timeZone: 'America/Chicago' },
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

  const FORM = 'Use five fields, minute hour day-of-month month day-of-week, such as "0 2 * * *"';

  test.each([
    [
      '0 0 2 * * *',
      'it has 6 fields, and seconds are not supported (use an interval such as "30s")',
    ],
    ['0 2 * *', 'it has 4 fields'],
    ['', 'it has 1 field'],
    ['02:00', 'it has 1 field'],
    ['@daily', 'names such as @daily are not supported, so write the fields out'],
    [
      '0 0 L * *',
      '"L" is not supported in the day-of-month field, which takes numbers, "*", lists',
    ],
    ['0 0 15W * *', '"15W" is not supported in the day-of-month field'],
    ['0 0 * * 5#2', '"5#2" is not supported in the day-of-week field, which takes numbers, names'],
    ['0 0 ? * *', '"?" is not supported'],
    ['0 0 * * MONDAY', '"MONDAY" is not supported'],
    ['0 MON * * *', '"MON" is not supported in the hour field'],
    ['0,,5 * * * *', '"" is not supported in the minute field'],
    ['60 * * * *', '60 is outside the minute field, which goes from 0 to 59'],
    ['0 24 * * *', '24 is outside the hour field'],
    ['0 0 0 * *', '0 is outside the day-of-month field, which goes from 1 to 31'],
    ['0 0 * 13 *', '13 is outside the month field'],
    ['0 0 * * 8', '8 is outside the day-of-week field, which goes from 0 to 7'],
    ['0 22-2 * * *', 'the hour range "22-2" runs backwards, so write "22-23,0-2"'],
    ['0 0 * * FRI-SUN', 'the day-of-week range "FRI-SUN" runs backwards, so write "FRI,SAT,SUN"'],
    ['0 0 * * 5-1', 'so write "5,6,0,1"'],
    ['0 0 1 NOV-FEB *', 'so write "NOV,DEC,JAN,FEB"'],
    ['0 */24 * * *', '"*/24" allows only 0 in the hour field, so write "0"'],
    ['*/60 * * * *', '"*/60" allows only 0 in the minute field, so write "0"'],
    [
      'CRON_TZ=America/Chicago 0 2 * * *',
      'the time zone goes in "timeZone", not in the expression',
    ],
    ['5/15 * * * *', 'a step needs a range, so write "5-59/15"'],
    ['*/0 * * * *', 'the step in the minute field "*/0" must be from 1 to 59'],
    ['*/90 * * * *', 'must be from 1 to 59'],
    ['0 0 30 2 *', 'no month it names has the day it names, so it would never run'],
    ['0 0 31 FEB,APR,JUN *', 'so it would never run'],
    [
      '0 0 */10 * MON',
      'cron implementations disagree about "*" with a step or in a list in one day field',
    ],
    [
      '0 0 1 * */2',
      'cron implementations disagree about "*" with a step or in a list in one day field',
    ],
    [
      '0 0 5,* * MON',
      'cron implementations disagree about "*" with a step or in a list in one day field',
    ],
    [
      '0 0 1 * *,5',
      'cron implementations disagree about "*" with a step or in a list in one day field',
    ],
  ])('rejects the expression %p, naming the job, the value and what to write', (cron, reason) => {
    const define = () => defineSchedule({ report: { cron, timeZone: 'UTC' } });
    expect(define).toThrow(
      `defineSchedule(): job "report": ${JSON.stringify(cron)} is not a valid cron expression: `,
    );
    expect(define).toThrow(reason);
    expect(define).toThrow(FORM);
  });

  test('an interval that looks like an expression is told how to write one', () => {
    expect(() => defineSchedule({ report: '0 2 * * *' })).toThrow(
      'For a time of day, use { cron: "0 2 * * *", timeZone: "America/Chicago" }.',
    );
  });

  // Node accepts 'PST' and both runtimes accept '+05:30' and 'EST', which has no summer time.
  test.each(['Mars/Base', 'PST', 'EST', 'GMT', 'Japan', '+05:30', ''])(
    'rejects the time zone %p, naming the job, the value and what is accepted',
    (timeZone) => {
      expect(() => defineSchedule({ report: { cron: '0 2 * * *', timeZone } })).toThrow(
        `defineSchedule(): job "report": ${JSON.stringify(timeZone)} is not a valid "timeZone". Use an "Area/City" name such as "America/Chicago"`,
      );
    },
  );

  test('rejects an expression without a time zone, which would otherwise get the zone of the machine', () => {
    expect(() => defineSchedule({ report: { cron: '0 2 * * *' } as never })).toThrow(
      'undefined is not a valid "timeZone"',
    );
  });

  test.each(['UTC', 'America/Chicago', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5'])(
    'accepts the time zone %p',
    (timeZone) => {
      expect(() => defineSchedule({ report: { cron: '59 23 * * *', timeZone } })).not.toThrow();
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
