import { dayRangeUtc } from "../core/time.js";

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
const WEEKDAYS: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};

const localDate = (instant: Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);

const shift = (date: string, days: number): string => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};

/** Resolve a user-facing date reference to a YYYY-MM-DD local calendar date. */
export function resolveDateReference(expression: string, timeZone: string, now: Date): string | null {
  const raw = expression.replace(/\s+/g, " ").trim().toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    try { dayRangeUtc(raw, timeZone); return raw; } catch { return null; }
  }

  const today = localDate(now, timeZone);
  if (raw === "today") return today;
  if (raw === "yesterday") return shift(today, -1);
  if (raw === "tomorrow") return shift(today, 1);

  const dayMonth = /^(\d{1,2})\s+(january|february|march|april|may|june|july|august|september|october|november|december)$/.exec(raw)
    ?? /^(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})$/.exec(raw);
  if (dayMonth) {
    const day = Number(dayMonth[1]! in MONTHS ? dayMonth[2]! : dayMonth[1]!);
    const monthName = dayMonth[1]! in MONTHS ? dayMonth[1]! : dayMonth[2]!;
    const month = MONTHS[monthName!]!;
    const year = Number(today.slice(0, 4));
    const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    try { dayRangeUtc(date, timeZone); return date; } catch { return null; }
  }

  const weekday = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/.exec(raw)?.[1];
  if (weekday) {
    const target = WEEKDAYS[weekday]!;
    const [y, m, d] = today.split("-").map(Number) as [number, number, number];
    const current = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const delta = (target - current + 7) % 7;
    if (/\blast\b/.test(raw)) return shift(today, delta === 0 ? -7 : delta - 7);
    if (/\bnext\b/.test(raw)) return shift(today, delta === 0 ? 7 : delta + 7);
    return shift(today, delta === 0 ? 0 : delta - 7);
  }
  return null;
}
