import { dayRangeUtc, zonedMidnightToUtc } from "../core/time.js";

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
const WEEKDAYS: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};
const MONTH_PATTERN = Object.keys(MONTHS).join("|");
const WEEKDAY_PATTERN = Object.keys(WEEKDAYS).join("|");
const DAY_MS = 24 * 3600 * 1000;

export type DateReferenceResult =
  | { status: "resolved"; date: string }
  | { status: "ambiguous"; candidates: string[]; reason: string }
  | { status: "invalid"; reason: string };

const resolved = (date: string): DateReferenceResult => ({ status: "resolved", date });
const ambiguous = (candidates: string[], reason: string): DateReferenceResult =>
  ({ status: "ambiguous", candidates, reason });
const invalid = (reason: string): DateReferenceResult => ({ status: "invalid", reason });

const localDate = (instant: Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);

const shift = (date: string, days: number): string => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};

/** A date only counts as valid if the local calendar day survives the round trip. */
const validLocalDate = (date: string, timeZone: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  try {
    dayRangeUtc(date, timeZone);
    const noonUtc = new Date(zonedMidnightToUtc(date, timeZone).getTime() + 12 * 3600 * 1000);
    return localDate(noonUtc, timeZone) === date;
  } catch {
    return false;
  }
};

const dayNumber = (date: string): number => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
};

const distance = (date: string, today: string): number =>
  Math.round(Math.abs(dayNumber(date) - dayNumber(today)) / DAY_MS);

const weekdayOf = (date: string): number => new Date(dayNumber(date)).getUTCDay();

const isLeapYear = (year: number): boolean =>
  year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

/**
 * Month/day references name no year. Pick the closest calendar year (previous,
 * current or next) so a question crossing New Year resolves to the near date
 * instead of silently defaulting to the current year.
 */
function monthDay(monthName: string, day: number, today: string, timeZone: string): DateReferenceResult {
  const month = MONTHS[monthName!]!;
  const year = Number(today.slice(0, 4));
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateFor = (y: number) => `${y}-${pad(month)}-${pad(day)}`;

  if (month === 2 && day === 29 && !isLeapYear(year)) {
    const leaps = [year - 4, year - 3, year - 2, year - 1, year + 1, year + 2, year + 3, year + 4]
      .filter(isLeapYear)
      .map(dateFor)
      .filter((d) => validLocalDate(d, timeZone))
      .sort((a, b) => distance(a, today) - distance(b, today) || a.localeCompare(b));
    return ambiguous(leaps.slice(0, 2), "February 29 needs a leap year; the intended year is unclear");
  }

  const candidates = [year - 1, year, year + 1]
    .map(dateFor)
    .filter((d) => validLocalDate(d, timeZone));
  if (candidates.length === 0) return invalid(`${monthName} ${day} is not a valid calendar date`);

  const ranked = candidates
    .map((date) => ({ date, days: distance(date, today) }))
    .sort((a, b) => a.days - b.days || a.date.localeCompare(b.date));
  if (ranked.length > 1 && ranked[0]!.days === ranked[1]!.days) {
    return ambiguous(ranked.slice(0, 2).map((c) => c.date), "two years are equally close to today");
  }
  return resolved(ranked[0]!.date);
}

/**
 * Resolve a user-facing date reference to a YYYY-MM-DD local calendar date.
 * Explicitly supported weekday forms: bare (most recent, including today),
 * `last` (strictly previous), `next` (the following week), `this` (the
 * Sunday-start current week), with optional `on`. Unrecognised phrasing is
 * returned as ambiguous instead of being guessed.
 */
export function resolveDateReference(
  expression: string,
  timeZone: string,
  now: Date,
): DateReferenceResult {
  const raw = expression.replace(/\s+/g, " ").trim().toLowerCase().replace(/[.,!?]+$/, "");
  try {
    // Validate the timezone first: localDate and dayRangeUtc both rely on it.
    localDate(now, timeZone);

    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      return validLocalDate(raw, timeZone) ? resolved(raw) : invalid("not a valid calendar date");
    }

    const today = localDate(now, timeZone);
    if (raw === "today") return resolved(today);
    if (raw === "yesterday") return resolved(shift(today, -1));
    if (raw === "tomorrow") return resolved(shift(today, 1));

    const dayMonth = new RegExp(`^(\\d{1,2})\\s+(${MONTH_PATTERN})$`).exec(raw)
      ?? new RegExp(`^(${MONTH_PATTERN})\\s+(\\d{1,2})$`).exec(raw);
    if (dayMonth) {
      const firstIsMonth = MONTHS[dayMonth[1]!] !== undefined;
      const monthName = (firstIsMonth ? dayMonth[1] : dayMonth[2])!;
      const day = Number(firstIsMonth ? dayMonth[2] : dayMonth[1]);
      if (!Number.isInteger(day) || day < 1 || day > 31) return invalid("day is out of range");
      return monthDay(monthName, day, today, timeZone);
    }

    const weekdayMatch = new RegExp(`\\b(${WEEKDAY_PATTERN})\\b`).exec(raw)?.[1];
    if (weekdayMatch) {
      const target = WEEKDAYS[weekdayMatch]!;
      const current = weekdayOf(today);
      const delta = (target - current + 7) % 7;
      const mostRecent = shift(today, delta === 0 ? 0 : delta - 7);
      const nextWeek = shift(today, delta === 0 ? 7 : delta + 7);
      const supported = new RegExp(`^(?:on\\s+)?(?:(last|next|this)\\s+)?${weekdayMatch}$`).exec(raw);
      if (!supported) {
        return ambiguous([mostRecent, nextWeek], "unsupported weekday phrasing");
      }
      const modifier = supported[1];
      if (modifier === "last") return resolved(shift(today, delta === 0 ? -7 : delta - 7));
      if (modifier === "next") return resolved(nextWeek);
      if (modifier === "this") return resolved(shift(shift(today, -current), target));
      return resolved(mostRecent);
    }

    return invalid("unrecognised date reference");
  } catch {
    return invalid("date reference could not be resolved in this timezone");
  }
}
