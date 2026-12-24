import { describe, expect, test } from 'bun:test';
import type { ScheduledJob } from '../schedule.ts';
import { latestSlot, nextSlot } from '../slots.ts';

const every = (interval: string): ScheduledJob => ({ jobId: 'job', every: interval });
const daily = (time: string, timeZone: string): ScheduledJob => ({
  jobId: 'job',
  daily: time,
  timeZone,
});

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

describe('daily jobs', () => {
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
