import { describe, expect, test } from 'bun:test';
import type { ScheduledJob } from '../schedule.ts';
import { latestSlot, nextSlot } from '../slots.ts';

const every = (interval: string): ScheduledJob => ({ jobId: 'job', every: interval });
const cron = (expression: string, timeZone: string): ScheduledJob => ({
  jobId: 'job',
  cron: expression,
  timeZone,
});
/** 'HH:MM' every day. */
const daily = (time: string, timeZone: string) =>
  cron(`${Number(time.slice(3))} ${Number(time.slice(0, 2))} * * *`, timeZone);

const at = (iso: string) => Date.parse(iso);
const iso = (instant: number) => new Date(instant).toISOString().replace('.000Z', 'Z');

/** The first `count` slots after `from`. */
function slots(job: ScheduledJob, from: string, count: number): string[] {
  const found: string[] = [];
  let instant = at(from);
  for (let i = 0; i < count; i += 1) {
    instant = nextSlot(job, instant);
    found.push(iso(instant));
  }
  return found;
}

describe('intervals', () => {
  test('fall on whole multiples since the Unix epoch', () => {
    expect(slots(every('5m'), '2026-12-23T10:03:20Z', 2)).toEqual([
      '2026-12-23T10:05:00Z',
      '2026-12-23T10:10:00Z',
    ]);
    expect(slots(every('24h'), '2026-12-23T10:03:20Z', 2)).toEqual([
      '2026-12-24T00:00:00Z',
      '2026-12-25T00:00:00Z',
    ]);
    expect(nextSlot(every('30d'), at('2026-12-23T10:00:00Z')) % (30 * 86_400_000)).toBe(0);
  });

  test('at the exact time of a slot, the latest slot is that one and the next is the one after', () => {
    const slot = at('2026-12-23T10:05:00Z');
    expect(nextSlot(every('5m'), slot)).toBe(slot + 300_000);
    expect(latestSlot(every('5m'), slot)).toBe(slot);
    expect(latestSlot(every('5m'), slot - 1)).toBe(slot - 300_000);
  });
});

describe('a fixed time every day', () => {
  test('run at the local time, in winter and in summer', () => {
    expect(slots(daily('02:00', 'America/Chicago'), '2026-01-10T12:00:00Z', 1)).toEqual([
      '2026-01-11T08:00:00Z',
    ]);
    expect(slots(daily('02:00', 'America/Chicago'), '2026-07-10T12:00:00Z', 1)).toEqual([
      '2026-07-11T07:00:00Z',
    ]);
  });

  test('a zone with a half-hour offset', () => {
    expect(slots(daily('09:00', 'Asia/Kolkata'), '2026-12-23T03:30:00Z', 2)).toEqual([
      '2026-12-24T03:30:00Z',
      '2026-12-25T03:30:00Z',
    ]);
  });

  test('a time the clock skips runs once, later by the length of the gap', () => {
    // Chicago goes from 02:00 to 03:00 on 2026-03-08.
    expect(slots(daily('02:30', 'America/Chicago'), '2026-03-07T00:00:00Z', 3)).toEqual([
      '2026-03-07T08:30:00Z',
      '2026-03-08T08:30:00Z', // 03:30 CDT
      '2026-03-09T07:30:00Z',
    ]);
  });

  test('a time that happens twice runs at the first one only', () => {
    // Chicago goes from 02:00 back to 01:00 on 2026-11-01.
    expect(slots(daily('01:30', 'America/Chicago'), '2026-10-31T00:00:00Z', 3)).toEqual([
      '2026-10-31T06:30:00Z',
      '2026-11-01T06:30:00Z', // 01:30 CDT; 01:30 CST is 07:30Z
      '2026-11-02T07:30:00Z',
    ]);
  });

  test('a zone whose clock change skips midnight', () => {
    // Cairo goes from 00:00 to 01:00 on 2026-04-24.
    expect(slots(daily('00:00', 'Africa/Cairo'), '2026-04-22T12:00:00Z', 3)).toEqual([
      '2026-04-22T22:00:00Z',
      '2026-04-23T22:00:00Z', // 01:00 on the 24th
      '2026-04-24T21:00:00Z',
    ]);
  });

  test('a skipped time that moves past midnight still runs', () => {
    // Nuuk goes from 23:00 on 2026-03-28 to 00:00 on 2026-03-29, so 23:30 becomes 00:30.
    const job = daily('23:30', 'America/Nuuk');
    expect(slots(job, '2026-03-27T12:00:00Z', 3)).toEqual([
      '2026-03-28T01:30:00Z',
      '2026-03-29T01:30:00Z',
      '2026-03-30T00:30:00Z',
    ]);
    expect(iso(latestSlot(job, at('2026-03-29T01:15:00Z')))).toBe('2026-03-28T01:30:00Z');
  });

  test('a slot that a clock change moved to the next or previous date is found from there', () => {
    // 00:10 on Sunday in Nuuk: Saturday's 23:30 is still to come, at 00:30.
    expect(iso(nextSlot(daily('23:30', 'America/Nuuk'), at('2026-03-29T01:10:00Z')))).toBe(
      '2026-03-29T01:30:00Z',
    );
    // St. John's went from 00:01 on Sunday back to 23:01 on Saturday: at 23:15, Sunday's 00:00 is past.
    expect(iso(latestSlot(daily('00:00', 'America/St_Johns'), at('2010-11-07T02:45:00Z')))).toBe(
      '2010-11-07T02:30:00Z',
    );
  });

  test('the first slot of the next date can come before the rest of this one', () => {
    // 23:45 on Saturday in St. John's, first pass: Sunday's 00:00 comes next, then 23:15 again.
    expect(slots(cron('*/15 * * * *', 'America/St_Johns'), '2010-11-07T02:15:00Z', 3)).toEqual([
      '2010-11-07T02:30:00Z',
      '2010-11-07T02:45:00Z',
      '2010-11-07T03:00:00Z',
    ]);
  });

  test('a calendar day that does not exist gets no run of its own', () => {
    // Samoa skipped 2011-12-30.
    expect(slots(daily('02:00', 'Pacific/Apia'), '2011-12-29T00:00:00Z', 3)).toEqual([
      '2011-12-29T12:00:00Z',
      '2011-12-30T12:00:00Z',
      '2011-12-31T12:00:00Z',
    ]);
  });

  test.each(['America/Chicago', 'Africa/Cairo', 'Australia/Lord_Howe', 'Asia/Kolkata'])(
    'a year in %s has one slot per local date, and latestSlot() agrees with nextSlot()',
    (timeZone) => {
      const localDate = new Intl.DateTimeFormat('en-CA', { timeZone });
      for (const time of ['00:00', '01:30', '02:15', '23:59']) {
        const job = daily(time, timeZone);
        const dates: string[] = [];
        let instant = at('2026-01-01T12:00:00Z');
        for (let i = 0; i < 365; i += 1) {
          const previous = instant;
          instant = nextSlot(job, instant);
          dates.push(localDate.format(instant));
          expect(latestSlot(job, instant)).toBe(instant);
          if (i > 0) expect(latestSlot(job, instant - 1)).toBe(previous);
        }
        const start = at(`${dates[0]}T00:00:00Z`);
        expect(dates).toEqual(
          dates.map((_, i) => new Date(start + i * 86_400_000).toISOString().slice(0, 10)),
        );
      }
    },
    60_000,
  );
});

describe('which days and times an expression names', () => {
  // 2026-12-23 is a Wednesday.
  test.each([
    ['30 9 * * 1-5', ['12-23T09:30', '12-24T09:30', '12-25T09:30', '12-28T09:30']],
    ['30 9 * * MON-FRI', ['12-23T09:30', '12-24T09:30', '12-25T09:30', '12-28T09:30']],
    ['0 0 * * 0', ['12-27T00:00', '01-03T00:00']],
    ['0 0 * * 7', ['12-27T00:00', '01-03T00:00']],
    ['0 0 * * fri-7', ['12-25T00:00', '12-26T00:00', '12-27T00:00', '01-01T00:00']],
    ['0 8 1 * *', ['01-01T08:00', '02-01T08:00']],
    ['0 8 31 * *', ['12-31T08:00', '01-31T08:00', '03-31T08:00']],
    ['0 0 1 jan,Jul *', ['01-01T00:00', '07-01T00:00', '01-01T00:00']],
    ['0 0 */10 * *', ['12-31T00:00', '01-01T00:00', '01-11T00:00', '01-21T00:00']],
    ['5-59/25 3,1 * * *', ['12-23T01:05', '12-23T01:30', '12-23T01:55', '12-23T03:05']],
    // Both day fields restricted: a day that matches either one counts.
    ['0 0 1 * MON', ['12-28T00:00', '01-01T00:00', '01-04T00:00']],
    ['0 0 */1 * MON', ['12-28T00:00', '01-04T00:00']],
    ['0 0 30 2 MON', ['02-01T00:00', '02-08T00:00']],
    ['  0   0 * * *  ', ['12-24T00:00']],
  ])('%p', (expression, expected) => {
    const found = slots(cron(expression, 'UTC'), '2026-12-23T00:00:00Z', expected.length);
    expect(found.map((slot) => slot.slice(5, 16))).toEqual(expected);
  });

  test('29 February is found up to eight years away, in both directions', () => {
    const job = cron('0 0 29 2 *', 'UTC');
    expect(slots(job, '2096-03-01T00:00:00Z', 1)).toEqual(['2104-02-29T00:00:00Z']);
    expect(iso(latestSlot(job, at('2104-02-28T00:00:00Z')))).toBe('2096-02-29T00:00:00Z');
  });
});

describe('clock changes', () => {
  // Chicago goes from 02:00 to 03:00 at 08:00Z on 2026-03-08, and from 02:00 back to 01:00 at 07:00Z on 2026-11-01.
  const FORWARD = '2026-03-08T07:59:00Z';
  const BACK = '2026-11-01T06:29:00Z';
  const times = (expression: string, from: string, count: number) =>
    slots(cron(expression, 'America/Chicago'), from, count).map((slot) => slot.slice(11, 16));

  test('an expression that allows every hour has no extra run for skipped times', () => {
    expect(times('*/15 * * * *', '2026-03-08T07:40:00Z', 4)).toEqual([
      '07:45',
      '08:00',
      '08:15',
      '08:30',
    ]);
    expect(times('30 * * * *', '2026-03-08T07:00:00Z', 3)).toEqual(['07:30', '08:30', '09:30']);
  });

  test('an expression that allows every hour keeps running through the repeated hour', () => {
    expect(times('*/15 * * * *', BACK, 6)).toEqual([
      '06:30',
      '06:45',
      '07:00',
      '07:15',
      '07:30',
      '07:45',
    ]);
    expect(times('0 0-23 * * *', '2026-11-01T05:30:00Z', 3)).toEqual(['06:00', '07:00', '08:00']);
  });

  test('any other expression names fixed times: a skipped one runs later by the gap', () => {
    expect(times('*/20 2 * * *', FORWARD, 4)).toEqual(['08:00', '08:20', '08:40', '07:00']);
    // 02:00 moves onto 03:00, which makes one run.
    expect(times('0 1-4 * * *', '2026-03-08T06:59:00Z', 3)).toEqual(['07:00', '08:00', '09:00']);
    expect(times('0 */2 * * *', '2026-03-08T06:00:00Z', 3)).toEqual(['08:00', '09:00', '11:00']);
  });

  test('any other expression runs a repeated time once, at the first pass', () => {
    expect(times('*/30 1,2 * * *', '2026-11-01T05:59:00Z', 5)).toEqual([
      '06:00',
      '06:30',
      '08:00',
      '08:30',
      '07:00',
    ]);
  });

  test('a day the expression leaves out gets nothing from its neighbour', () => {
    // 2026-03-08 and 2026-11-01 are Sundays.
    expect(slots(cron('0 * * * 6', 'America/Chicago'), '2026-11-01T04:30:00Z', 1)).toEqual([
      '2026-11-07T06:00:00Z',
    ]);
  });

  test.each(['America/Chicago', 'Australia/Lord_Howe', 'America/Nuuk', 'Africa/Cairo'])(
    'in %s, an expression that allows every hour runs at exactly the minutes that match',
    (timeZone) => {
      const format = new Intl.DateTimeFormat('en-US', { timeZone, minute: 'numeric' });
      for (const month of ['2026-03', '2026-04', '2026-10', '2026-11']) {
        const from = at(`${month}-01T00:00:00Z`);
        const until = from + 31 * 86_400_000;
        const matching: number[] = [];
        for (let minute = from + 60_000; minute <= until; minute += 60_000) {
          if (minute % 900_000 === 0 && Number(format.format(minute)) === 30) matching.push(minute);
        }
        const found: number[] = [];
        for (
          let slot = nextSlot(cron('30 * * * *', timeZone), from);
          slot <= until;
          slot = nextSlot(cron('30 * * * *', timeZone), slot)
        ) {
          expect(latestSlot(cron('30 * * * *', timeZone), slot + 1)).toBe(slot);
          found.push(slot);
        }
        expect(found).toEqual(matching);
      }
    },
    60_000,
  );
});
