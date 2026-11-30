/**
 * Minimal zero-dependency parser for standard five-field cron expressions.
 *
 * Fields: `minute hour day-of-month month day-of-week` (no seconds, no
 * `@daily`-style macros). Supported syntax per field: `*`, single values,
 * `a-b` ranges, `,` lists, and `/step` on `*`, a range, or a bare value
 * (`5/10` means 5,15,25,...). Day-of-week accepts 0–7 where both 0 and 7 are
 * Sunday.
 *
 * Day-of-month/day-of-week semantics follow Vixie cron: when *both* fields are
 * restricted, a day matches if either field matches; when one is `*`, only the
 * other constrains the day.
 *
 * Times are evaluated in the server's local timezone, and occurrences are
 * whole minutes.
 */

const FIELD_RANGES = {
  minute: [0, 59],
  hour: [0, 23],
  dayOfMonth: [1, 31],
  month: [1, 12],
  dayOfWeek: [0, 7],
} as const;

type FieldName = keyof typeof FIELD_RANGES;

/** Thrown by {@link parseCronExpression} for anything it cannot interpret. */
export class InvalidCronExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidCronExpressionError";
  }
}

interface ParsedField {
  values: Set<number>;
  /** True when the field was a bare `*` (no range, list, or step). */
  star: boolean;
}

function parseField(text: string, name: FieldName, expression: string): ParsedField {
  const [min, max] = FIELD_RANGES[name];
  const values = new Set<number>();

  const fail = (detail: string): never => {
    throw new InvalidCronExpressionError(
      `Invalid cron expression "${expression}": ${name} field ${detail}`,
    );
  };

  if (text.length === 0) fail("is empty");

  for (const part of text.split(",")) {
    if (part.length === 0) fail(`has an empty list item in "${text}"`);

    const pieces = part.split("/");
    if (pieces.length > 2) fail(`has more than one "/" in "${part}"`);
    const [rangeText, stepText] = pieces as [string, string | undefined];

    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText)) fail(`has a non-numeric step in "${part}"`);
      step = Number(stepText);
      if (step < 1) fail(`has a step below 1 in "${part}"`);
    }

    let start: number;
    let end: number;
    if (rangeText === "*") {
      start = min;
      end = max;
    } else if (rangeText.includes("-")) {
      const bounds = rangeText.split("-");
      if (bounds.length !== 2) fail(`has a malformed range in "${part}"`);
      const [rawStart, rawEnd] = bounds as [string, string];
      if (!/^\d+$/.test(rawStart) || !/^\d+$/.test(rawEnd)) {
        fail(`has a non-numeric range bound in "${part}"`);
      }
      start = Number(rawStart);
      end = Number(rawEnd);
      if (start > end) fail(`has a reversed range in "${part}"`);
    } else {
      if (!/^\d+$/.test(rangeText)) fail(`has a non-numeric value "${rangeText}"`);
      start = Number(rangeText);
      // A bare value with a step runs from that value to the field maximum.
      end = stepText === undefined ? start : max;
    }

    if (start < min || end > max) {
      fail(`is out of range ${min}-${max} in "${part}"`);
    }

    for (let value = start; value <= end; value += step) {
      values.add(name === "dayOfWeek" ? value % 7 : value);
    }
  }

  return { values, star: text === "*" };
}

/** A parsed five-field cron expression. */
export class CronSchedule {
  readonly expression: string;
  private readonly minutes: number[];
  private readonly hours: number[];
  private readonly daysOfMonth: ParsedField;
  private readonly months: Set<number>;
  private readonly daysOfWeek: ParsedField;

  constructor(expression: string) {
    const fields = expression.trim().split(/\s+/);
    if (fields.length !== 5) {
      throw new InvalidCronExpressionError(
        `Invalid cron expression "${expression}": expected 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
      );
    }
    const [minuteText, hourText, domText, monthText, dowText] = fields as [
      string,
      string,
      string,
      string,
      string,
    ];

    this.expression = expression.trim();
    this.minutes = [...parseField(minuteText, "minute", this.expression).values].sort(
      (a, b) => a - b,
    );
    this.hours = [...parseField(hourText, "hour", this.expression).values].sort((a, b) => a - b);
    this.daysOfMonth = parseField(domText, "dayOfMonth", this.expression);
    this.months = parseField(monthText, "month", this.expression).values;
    this.daysOfWeek = parseField(dowText, "dayOfWeek", this.expression);
  }

  /** True when `date` falls on a matching minute. */
  matches(date: Date): boolean {
    return (
      this.minutes.includes(date.getMinutes()) &&
      this.hours.includes(date.getHours()) &&
      this.matchesMonth(date.getMonth() + 1) &&
      this.matchesDay(date)
    );
  }

  /**
   * First matching minute strictly after `after`, in local time, or `null` when
   * the expression cannot fire again within five years (e.g. `0 0 30 2 *`).
   */
  nextAfter(after: Date): Date | null {
    const start = new Date(after.getTime());
    start.setSeconds(0, 0);
    start.setMinutes(start.getMinutes() + 1);

    const limit = new Date(after.getTime());
    limit.setFullYear(limit.getFullYear() + 5);

    const day = new Date(start.getTime());
    let first = true;

    while (day <= limit) {
      const month = day.getMonth() + 1;
      if (!this.matchesMonth(month)) {
        // Nothing that day can match; jump to the first minute of next month.
        day.setMonth(day.getMonth() + 1, 1);
        day.setHours(0, 0, 0, 0);
        first = false;
        continue;
      }

      if (!this.matchesDay(day)) {
        day.setDate(day.getDate() + 1);
        day.setHours(0, 0, 0, 0);
        first = false;
        continue;
      }

      const minHour = first ? day.getHours() : 0;
      const minMinute = first ? day.getMinutes() : 0;
      for (const hour of this.hours) {
        if (hour < minHour) continue;
        for (const minute of this.minutes) {
          if (hour === minHour && minute < minMinute) continue;
          const candidate = new Date(day.getTime());
          candidate.setHours(hour, minute, 0, 0);
          return candidate;
        }
      }

      day.setDate(day.getDate() + 1);
      day.setHours(0, 0, 0, 0);
      first = false;
    }

    return null;
  }

  private matchesMonth(month: number): boolean {
    return this.months.has(month);
  }

  /** Vixie semantics: restricted DOM *and* DOW means "either" matches. */
  private matchesDay(date: Date): boolean {
    const domHit = this.daysOfMonth.values.has(date.getDate());
    const dowHit = this.daysOfWeek.values.has(date.getDay());
    if (this.daysOfMonth.star) return dowHit;
    if (this.daysOfWeek.star) return domHit;
    return domHit || dowHit;
  }
}

/** Parses a five-field cron expression, throwing {@link InvalidCronExpressionError}. */
export function parseCronExpression(expression: string): CronSchedule {
  return new CronSchedule(expression);
}

/**
 * Upcoming occurrences of a five-field cron expression, in local time.
 *
 * Starting strictly after `from`, walks the same five-year horizon as
 * {@link CronSchedule.nextAfter}, so the result is shortest when the horizon
 * cuts the series off. Throws {@link InvalidCronExpressionError} for a
 * malformed expression or one that can never fire at all, and `RangeError`
 * when `count` is not a positive integer.
 */
export function previewCronOccurrences(
  expression: string,
  count = 5,
  from: Date = new Date(),
): Date[] {
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError(`count must be a positive integer, got ${count}`);
  }

  const schedule = parseCronExpression(expression);
  const occurrences: Date[] = [];
  let cursor = new Date(from.getTime());
  while (occurrences.length < count) {
    const next = schedule.nextAfter(cursor);
    if (!next) break;
    occurrences.push(next);
    cursor = next;
  }

  if (occurrences.length === 0) {
    throw new InvalidCronExpressionError(
      `Invalid cron expression "${schedule.expression}": it can never fire`,
    );
  }
  return occurrences;
}
