import { dayRangeUtc } from "../core/time.js";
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
  const instant = new Date(value);
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(instant);
    const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    return { year: part("year"), month: part("month"), day: part("day") };
  } catch {
    // An unrecognised zone is not silently accepted: fall back to the UTC
    // instant rather than inventing a local calendar day.
    return { year: instant.getUTCFullYear(), month: instant.getUTCMonth() + 1, day: instant.getUTCDate() };
  }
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
    if (precision === "month") {
      return { start: Date.UTC(year, month - 1, 1), end: Date.UTC(year, month, 1) };
    }
    return { start: Date.UTC(year, 0, 1), end: Date.UTC(year + 1, 0, 1) };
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
