import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveDateReference } from "./dateReference.js";

const resolve = (expression: string, now: string, tz = "UTC") =>
  resolveDateReference(expression, tz, new Date(now));

const date = (result: { status: string; date?: string }) => {
  assert.equal(result.status, "resolved", `expected a resolved date, got ${JSON.stringify(result)}`);
  return (result as { date: string }).date;
};

test("month/day references across New Year resolve to the nearest year", () => {
  assert.equal(date(resolve("3 November", "2027-01-02T12:00:00.000Z")), "2026-11-03");
  assert.equal(date(resolve("November 3", "2027-01-02T12:00:00.000Z")), "2026-11-03");
  assert.equal(date(resolve("2 January", "2026-12-31T12:00:00.000Z")), "2027-01-02");
  assert.equal(date(resolve("3 November", "2026-11-20T12:00:00.000Z")), "2026-11-03");
  assert.equal(date(resolve("3 November", "2026-10-30T12:00:00.000Z")), "2026-11-03");
});

test("leap-day references resolve in a leap year and stay ambiguous otherwise", () => {
  assert.equal(date(resolve("29 February", "2024-03-01T12:00:00.000Z")), "2024-02-29");
  const ambiguous = resolve("29 February", "2026-03-01T12:00:00.000Z");
  assert.equal(ambiguous.status, "ambiguous");
  assert.ok("candidates" in ambiguous && ambiguous.candidates.includes("2024-02-29"));
  assert.ok("candidates" in ambiguous && ambiguous.candidates.includes("2028-02-29"));
  assert.equal(resolve("2026-02-29", "2026-03-01T12:00:00.000Z").status, "invalid");
});

test("weekday wording has explicit, stable semantics", () => {
  const now = "2026-11-04T12:00:00.000Z"; // Wednesday
  // bare / "on" = most recent occurrence, including today; "last" = strictly
  // previous; "next" = the same weekday in the following week; "this" =
  // the occurrence in the Sunday-start current week.
  assert.equal(date(resolve("Monday", now)), "2026-11-02");
  assert.equal(date(resolve("on Monday", now)), "2026-11-02");
  assert.equal(date(resolve("last Monday", now)), "2026-11-02");
  assert.equal(date(resolve("next Monday", now)), "2026-11-16");
  assert.equal(date(resolve("this Monday", now)), "2026-11-02");
  assert.equal(date(resolve("this Friday", now)), "2026-11-06");

  const monday = "2026-11-09T12:00:00.000Z";
  assert.equal(date(resolve("Monday", monday)), "2026-11-09");
  assert.equal(date(resolve("this Monday", monday)), "2026-11-09");
  assert.equal(date(resolve("last Monday", monday)), "2026-11-02");
  assert.equal(date(resolve("next Monday", monday)), "2026-11-16");

  const unclear = resolve("coming Monday", now);
  assert.equal(unclear.status, "ambiguous");
  assert.deepEqual("candidates" in unclear ? unclear.candidates : [], ["2026-11-02", "2026-11-16"]);
  assert.equal(resolve("monday meeting", now).status, "ambiguous");
});

test("invalid dates are rejected instead of normalised", () => {
  for (const expression of ["30 February", "31 November", "2026-13-01", "0 January", "nonsense"]) {
    const result = resolve(expression, "2026-11-20T12:00:00.000Z");
    assert.equal(result.status, "invalid", `${expression} should be invalid: ${JSON.stringify(result)}`);
  }
});

test("relative dates use the local calendar day of the supplied timezone", () => {
  const now = "2026-03-08T23:30:00.000Z";
  assert.equal(date(resolve("today", now, "Asia/Tokyo")), "2026-03-09");
  assert.equal(date(resolve("yesterday", now, "Asia/Tokyo")), "2026-03-08");
  assert.equal(date(resolve("today", now, "America/Los_Angeles")), "2026-03-08");
  assert.equal(date(resolve("yesterday", now, "America/Los_Angeles")), "2026-03-07");

  const sunday = "2026-11-08T23:30:00.000Z";
  assert.equal(date(resolve("Monday", sunday, "Asia/Tokyo")), "2026-11-09");
  assert.equal(date(resolve("Monday", sunday, "America/Los_Angeles")), "2026-11-02");

  assert.equal(resolve("today", now, "Mars/Base").status, "invalid");
});
