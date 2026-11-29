import { describe, it, expect } from "vitest";
import {
  CronSchedule,
  InvalidCronExpressionError,
  parseCronExpression,
  previewCronOccurrences,
} from "../src/server/cron.js";

/** Local-time date helper so expectations are timezone-independent. */
function at(year: number, month: number, day: number, hour = 0, minute = 0): Date {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

describe("cron — parsing", () => {
  it("accepts the supported five-field syntax", () => {
    for (const expression of [
      "* * * * *",
      "0 8 * * 1-5",
      "*/15 * * * *",
      "0-30/10 9,17 * * *",
      "30 6 1,15 * 7",
      "5/20 * * * *",
    ]) {
      expect(() => parseCronExpression(expression)).not.toThrow();
    }
    expect(parseCronExpression("  0 8 * * 1-5  ").expression).toBe("0 8 * * 1-5");
  });

  it("rejects malformed expressions with InvalidCronExpressionError", () => {
    for (const expression of [
      "* * * *",
      "* * * * * *",
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * * 13 *",
      "* * * * 8",
      "*/0 * * * *",
      "5-1 * * * *",
      "a * * * *",
      "1,,2 * * * *",
      "1/2/3 * * * *",
      "",
    ]) {
      expect(() => parseCronExpression(expression), expression).toThrow(InvalidCronExpressionError);
    }
  });
});

describe("cron — matching and next occurrence", () => {
  it("matches stepped and listed minute/hour combinations", () => {
    const everyFifteen = new CronSchedule("*/15 9,17 * * *");
    expect(everyFifteen.matches(at(2026, 5, 4, 9, 0))).toBe(true);
    expect(everyFifteen.matches(at(2026, 5, 4, 9, 45))).toBe(true);
    expect(everyFifteen.matches(at(2026, 5, 4, 17, 30))).toBe(true);
    expect(everyFifteen.matches(at(2026, 5, 4, 9, 20))).toBe(false);
    expect(everyFifteen.matches(at(2026, 5, 4, 10, 0))).toBe(false);

    expect(everyFifteen.nextAfter(at(2026, 5, 4, 9, 20))).toEqual(at(2026, 5, 4, 9, 30));
    // Rolls past the last matching hour into the next day.
    expect(everyFifteen.nextAfter(at(2026, 5, 4, 17, 50))).toEqual(at(2026, 5, 5, 9, 0));
  });

  it("is strictly after the given instant", () => {
    const hourly = new CronSchedule("0 * * * *");
    expect(hourly.nextAfter(at(2026, 3, 1, 9, 0))).toEqual(at(2026, 3, 1, 10, 0));
  });

  it("handles weekday ranges across a weekend", () => {
    const workday = new CronSchedule("0 8 * * 1-5");
    // Saturday 2026-05-09 → Monday 2026-05-11.
    expect(workday.nextAfter(at(2026, 5, 9, 9, 0))).toEqual(at(2026, 5, 11, 8, 0));
    expect(workday.matches(at(2026, 5, 10, 8, 0))).toBe(false);
    expect(workday.matches(at(2026, 5, 11, 8, 0))).toBe(true);
  });

  it("treats 7 and 0 as Sunday", () => {
    const sunday = new CronSchedule("0 12 * * 7");
    // Sunday 2026-05-10.
    expect(sunday.matches(at(2026, 5, 10, 12, 0))).toBe(true);
    expect(sunday.matches(at(2026, 5, 11, 12, 0))).toBe(false);
  });

  it("uses OR semantics when both day fields are restricted", () => {
    const firstOrMonday = new CronSchedule("0 0 1 * 1");
    expect(firstOrMonday.matches(at(2026, 6, 1, 0, 0))).toBe(true); // 1st (a Monday)
    expect(firstOrMonday.matches(at(2026, 6, 8, 0, 0))).toBe(true); // a Monday
    expect(firstOrMonday.matches(at(2026, 6, 9, 0, 0))).toBe(false);
    expect(firstOrMonday.nextAfter(at(2026, 6, 2, 0, 0))).toEqual(at(2026, 6, 8, 0, 0));
  });

  it("finds February 29 and skips months that cannot match", () => {
    const leapDay = new CronSchedule("30 4 29 2 *");
    expect(leapDay.nextAfter(at(2026, 1, 1))).toEqual(at(2028, 2, 29, 4, 30));
  });

  it("returns null when the expression can never fire", () => {
    expect(new CronSchedule("0 0 30 2 *").nextAfter(at(2026, 1, 1))).toBeNull();
  });
});

describe("cron — occurrence preview", () => {
  it("returns the requested number of occurrences in ascending order", () => {
    const occurrences = previewCronOccurrences("0 8 * * 1-5", 3, at(2026, 5, 8, 12, 0));
    expect(occurrences).toEqual([
      at(2026, 5, 11, 8, 0),
      at(2026, 5, 12, 8, 0),
      at(2026, 5, 13, 8, 0),
    ]);
  });

  it("starts strictly after the given instant and defaults to five occurrences", () => {
    const from = at(2026, 3, 1, 9, 0);
    const occurrences = previewCronOccurrences("0 * * * *", undefined, from);
    expect(occurrences).toHaveLength(5);
    expect(occurrences[0]).toEqual(at(2026, 3, 1, 10, 0));
    expect(occurrences[4]).toEqual(at(2026, 3, 1, 14, 0));
  });

  it("throws when the expression can never fire", () => {
    expect(() => previewCronOccurrences("0 0 30 2 *", 3, at(2026, 1, 1))).toThrow(
      InvalidCronExpressionError,
    );
  });

  it("rejects a non-positive or fractional count", () => {
    expect(() => previewCronOccurrences("* * * * *", 0)).toThrow(RangeError);
    expect(() => previewCronOccurrences("* * * * *", 1.5)).toThrow(RangeError);
  });
});
