import { dayRangeUtc, isValidTimeZone, zonedMidnightToUtc } from "../core/time.js";
import type { Statement } from "../contracts/schemas.js";

/**
 * One interval implementation shared by the Neo4j store and the offline twin.
 * Valid-time bounds are half-open [start, end). `null` means unknown / unbounded
 * — never epoch and never "now". Precision widens a stored instant to the
 * interval it actually denotes (a `day` bound covers the whole UTC day).
 *
 * Point-like facts (ADR-004) are represented by EQUAL bounds (`bounded` with
 * validFrom === validTo) and match the precision-sized point containing them;
 * they are not an empty interval.
 */

type Interval = Pick<Statement, "validFrom" | "validTo" | "timePrecision" | "validity" | "validTimeZone">;

/** Calendar parts as observed in the timezone the bound was resolved against. */
function localParts(value: string, timeZone: string | undefined): { year: number; month: number; day: number } {
  const zone = timeZone && timeZone.length > 0 ? timeZone : "UTC";
  // An invalid zone is rejected outright — never silently reinterpreted as UTC.
  if (!isValidTimeZone(zone)) throw new RangeError(`invalid IANA timezone: ${zone}`);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(value));
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: part("year"), month: part("month"), day: part("day") };
}

function bound(
  value: string,
  precision: Statement["timePrecision"],
  timeZone: string | undefined,
): { start: number; end: number } {
  const exact = new Date(value).getTime();
  const zone = timeZone && timeZone.length > 0 ? timeZone : "UTC";
  const local = localParts(value, timeZone);
  if (precision === "day") {
    const date = `${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`;
    const { from, to } = dayRangeUtc(date, zone);
    return { start: from.getTime(), end: to.getTime() };
  }
  if (precision === "month" || precision === "year") {
    const { year, month } = local;
    const pad = (n: number) => String(n).padStart(2, "0");
    if (precision === "month") {
      const start = zonedMidnightToUtc(`${year}-${pad(month)}-01`, zone);
      const next = month === 12
        ? zonedMidnightToUtc(`${year + 1}-01-01`, zone)
        : zonedMidnightToUtc(`${year}-${pad(month + 1)}-01`, zone);
      return { start: start.getTime(), end: next.getTime() };
    }
    const start = zonedMidnightToUtc(`${year}-01-01`, zone);
    const next = zonedMidnightToUtc(`${year + 1}-01-01`, zone);
    return { start: start.getTime(), end: next.getTime() };
  }
  if (precision === "minute") {
    const start = Math.floor(exact / 60_000) * 60_000;
    return { start, end: start + 60_000 };
  }
  // second / unknown: no widening. An unknown instant is never invented.
  return { start: exact, end: exact };
}

export function statementValidAt(statement: Interval, at: Date): boolean {
  const t = at.getTime();
  const from = statement.validFrom
    ? bound(statement.validFrom, statement.timePrecision, statement.validTimeZone)
    : null;
  const hasUpper = statement.validity === "bounded";
  const to = hasUpper && statement.validTo
    ? bound(statement.validTo, statement.timePrecision, statement.validTimeZone)
    : null;

  // Equal bounds denote a point, not an empty interval. The point spans the
  // declared precision: a `second` point is one millisecond, a `day` point is
  // that whole UTC day.
  if (from && to && from.start === to.start) {
    const pointEnd = from.end > from.start ? from.end : from.start + 1;
    return t >= from.start && t < pointEnd;
  }

  const lower = from ? from.start : null;
  const upper = to ? to.start : null;
  return (lower === null || lower <= t) && (upper === null || t < upper);
}

/** Deterministic fallback when a query omits a temporal axis: no filtering. */
export function missingTemporalInfo(statement: Interval): { validFrom: string | null; validTo: string | null } {
  return { validFrom: statement.validFrom ?? null, validTo: statement.validTo ?? null };
}
