export interface CronExpression {
  /** Every time of day it allows, in milliseconds after 00:00. */
  readonly timesOfDay: readonly number[];
  /** Whether it allows every hour, so that it repeats through the day. */
  readonly everyHour: boolean;
  /** `date` is 00:00 of a calendar day, encoded as that instant in UTC. */
  readonly includesDate: (date: number) => boolean;
}

interface Field {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly names?: readonly string[];
}

const MONTHS = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
const WEEKDAYS = 'SUN MON TUE WED THU FRI SAT'.split(' ');

const MINUTE: Field = { name: 'minute', min: 0, max: 59 };
const HOUR: Field = { name: 'hour', min: 0, max: 23 };
const DAY: Field = { name: 'day-of-month', min: 1, max: 31 };
const MONTH: Field = { name: 'month', min: 1, max: 12, names: MONTHS };
const WEEKDAY: Field = { name: 'day-of-week', min: 0, max: 7, names: WEEKDAYS };

const LONGEST_MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Parses standard five-field cron. Throws on anything else, saying what to write. */
export function parseCronExpression(expression: string): CronExpression {
  try {
    return parse(String(expression));
  } catch (err) {
    throw new Error(
      `${JSON.stringify(expression)} is not a valid cron expression: ${err instanceof Error ? err.message : String(err)}. Use five fields, minute hour day-of-month month day-of-week, such as "0 2 * * *" for 02:00 every day.`,
    );
  }
}

function parse(expression: string): CronExpression {
  const texts = expression.trim().split(/\s+/);
  if (texts[0]?.startsWith('@')) {
    throw new Error(`names such as ${texts[0]} are not supported, so write the fields out`);
  }
  if (/^(CRON_)?TZ=/i.test(expression.trim())) {
    throw new Error('the time zone goes in "timeZone", not in the expression');
  }
  const [minuteText, hourText, dayText, monthText, weekdayText, ...rest] = texts;
  if (
    minuteText === undefined ||
    hourText === undefined ||
    dayText === undefined ||
    monthText === undefined ||
    weekdayText === undefined ||
    rest.length > 0
  ) {
    throw new Error(
      `it has ${texts.length} field${texts.length === 1 ? '' : 's'}${texts.length === 6 ? ', and seconds are not supported (use an interval such as "30s")' : ''}`,
    );
  }

  const minutes = parseField(minuteText, MINUTE);
  const hours = parseField(hourText, HOUR);
  const days = parseField(dayText, DAY);
  const months = parseField(monthText, MONTH);
  const weekdays = new Set([...parseField(weekdayText, WEEKDAY)].map((weekday) => weekday % 7));

  const anyDay = isUnrestricted(dayText);
  const anyWeekday = isUnrestricted(weekdayText);
  // For "*/2" crontab requires both fields to match and Kubernetes either one; for "5,*" it is the reverse.
  if (!anyDay && !anyWeekday && (dayText.includes('*') || weekdayText.includes('*'))) {
    throw new Error(
      'cron implementations disagree about "*" with a step or in a list in one day field when the other is restricted too, so list the days, such as "1,11,21"',
    );
  }
  if (
    anyWeekday &&
    ![...months].some((month) =>
      [...days].some((day) => day <= (LONGEST_MONTH_DAYS[month - 1] ?? 0)),
    )
  ) {
    throw new Error('no month it names has the day it names, so it would never run');
  }

  return {
    timesOfDay: [...hours].flatMap((hour) =>
      [...minutes].map((minute) => hour * 3_600_000 + minute * 60_000),
    ),
    everyHour: hours.size === 24,
    includesDate: (date) => {
      const day = new Date(date);
      if (!months.has(day.getUTCMonth() + 1)) return false;
      const dayMatches = days.has(day.getUTCDate());
      const weekdayMatches = weekdays.has(day.getUTCDay());
      return anyDay || anyWeekday ? dayMatches && weekdayMatches : dayMatches || weekdayMatches;
    },
  };
}

function isUnrestricted(text: string): boolean {
  return /^\*(\/0?1)?$/.test(text);
}

function parseField(text: string, field: Field): Set<number> {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const [, range, low, high, stepText] =
      /^(\*|([a-z0-9]+)(?:-([a-z0-9]+))?)(?:\/(\d+))?$/i.exec(part) ?? [];
    if (range === undefined) throw notSupported(part, field);

    const first = low === undefined ? field.min : parseValue(low, part, field);
    const last =
      low === undefined ? field.max : high === undefined ? first : parseValue(high, part, field);
    if (first > last) {
      throw new Error(
        `the ${field.name} range "${low}-${high}" runs backwards, so write "${splitRange(first, last, field, low)}"`,
      );
    }
    if (stepText !== undefined && low !== undefined && high === undefined) {
      throw new Error(
        `a step needs a range, so write "${low}-${field.max}/${stepText}" for the ${field.name} "${part}"`,
      );
    }
    const step = Number(stepText ?? 1);
    if (low === undefined && (field === MINUTE || field === HOUR) && step === field.max + 1) {
      throw new Error(`"${part}" allows only 0 in the ${field.name} field, so write "0"`);
    }
    if (step < 1 || step > field.max) {
      throw new Error(
        `the step in the ${field.name} field "${part}" must be from 1 to ${field.max}`,
      );
    }
    for (let value = first; value <= last; value += step) values.add(value);
  }
  return values;
}

/** The values from `first` round to `last`, written as the author wrote `low`. */
function splitRange(first: number, last: number, field: Field, low = ''): string {
  if (field.names === undefined) return `${first}-${field.max},${field.min}-${last}`;
  const { names, min } = field;
  const count = ((last - first + names.length) % names.length) + 1;
  return Array.from({ length: count }, (_, i) => (first - min + i) % names.length)
    .map((index) => (/\d/.test(low) ? index + min : names[index]))
    .join(',');
}

function parseValue(text: string, part: string, field: Field): number {
  const named = field.names?.indexOf(text.toUpperCase()) ?? -1;
  const value = named >= 0 ? named + field.min : /^\d{1,2}$/.test(text) ? Number(text) : Number.NaN;
  if (Number.isNaN(value)) throw notSupported(part, field);
  if (value < field.min || value > field.max) {
    throw new Error(
      `${text} is outside the ${field.name} field, which goes from ${field.min} to ${field.max}`,
    );
  }
  return value;
}

function notSupported(part: string, field: Field): Error {
  return new Error(
    `"${part}" is not supported in the ${field.name} field, which takes numbers${field.names ? ', names' : ''}, "*", lists, ranges and steps`,
  );
}
