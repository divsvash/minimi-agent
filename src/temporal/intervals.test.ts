import { test } from "node:test";
import assert from "node:assert/strict";
import type { Statement } from "../contracts/schemas.js";
import { missingTemporalInfo, statementValidAt } from "./intervals.js";

const interval = (over: Partial<Pick<Statement, "validFrom" | "validTo" | "timePrecision" | "validity" | "validTimeZone">> = {}) => ({
  validFrom: null,
  validTo: null,
  timePrecision: "unknown" as const,
  validity: "open_ended" as const,
  ...over,
});

const at = (iso: string) => new Date(iso);

test("a future valid-time start is not visible before it begins", () => {
  const s = interval({ validFrom: "2026-12-01T00:00:00.000Z", validity: "open_ended" });
  assert.equal(statementValidAt(s, at("2026-11-15T00:00:00.000Z")), false);
  assert.equal(statementValidAt(s, at("2026-12-05T00:00:00.000Z")), true);
});

test("bounded intervals are half-open", () => {
  const s = interval({
    validFrom: "2026-11-01T00:00:00.000Z",
    validTo: "2026-11-10T00:00:00.000Z",
    timePrecision: "day",
    validity: "bounded",
  });
  assert.equal(statementValidAt(s, at("2026-11-01T00:00:00.000Z")), true);
  assert.equal(statementValidAt(s, at("2026-11-09T23:59:59.000Z")), true);
  assert.equal(statementValidAt(s, at("2026-11-10T00:00:00.000Z")), false);
});

test("ongoing ignores a stored upper bound while open_ended honours none", () => {
  const ongoing = interval({
    validFrom: "2026-11-01T00:00:00.000Z",
    validTo: "2026-11-10T00:00:00.000Z",
    validity: "ongoing",
  });
  assert.equal(statementValidAt(ongoing, at("2026-12-01T00:00:00.000Z")), true);
  const open = interval({ validFrom: "2026-11-01T00:00:00.000Z", validity: "open_ended" });
  assert.equal(statementValidAt(open, at("2027-01-01T00:00:00.000Z")), true);
});

test("day and month precision widen bounds to the interval they denote", () => {
  const day = interval({ validFrom: "2026-11-05T17:30:00.000Z", timePrecision: "day", validity: "open_ended" });
  assert.equal(statementValidAt(day, at("2026-11-05T01:00:00.000Z")), true);
  assert.equal(statementValidAt(day, at("2026-11-04T23:59:59.000Z")), false);

  const month = interval({ validFrom: "2026-11-18T12:00:00.000Z", timePrecision: "month", validity: "open_ended" });
  assert.equal(statementValidAt(month, at("2026-11-02T00:00:00.000Z")), true);
  assert.equal(statementValidAt(month, at("2026-10-31T23:59:59.000Z")), false);
});

test("day precision uses the statement's local calendar day, not a UTC day", () => {
  const kolkata = interval({
    validFrom: "2026-11-05T00:00:00.000Z",
    validTimeZone: "Asia/Kolkata",
    timePrecision: "day",
    validity: "open_ended",
  });
  // 2026-11-04T20:00Z is already 05:30 on 5 November in Kolkata.
  assert.equal(statementValidAt(kolkata, at("2026-11-04T20:00:00.000Z")), true);
  // A moment before Kolkata midnight is still 4 November locally.
  assert.equal(statementValidAt(kolkata, at("2026-11-04T18:29:59.000Z")), false);

  const utc = interval({ ...kolkata, validTimeZone: "UTC" });
  assert.equal(statementValidAt(utc, at("2026-11-04T20:00:00.000Z")), false, "UTC interpretation differs");
});

test("month precision starts at local midnight, not UTC midnight", () => {
  const kolkataMonth = interval({
    validFrom: "2026-11-05T12:00:00.000Z",
    validTimeZone: "Asia/Kolkata",
    timePrecision: "month",
    validity: "open_ended",
  });
  // 20:00Z on 31 October is already 1 November locally.
  assert.equal(statementValidAt(kolkataMonth, at("2026-10-31T20:00:00.000Z")), true);
  assert.equal(statementValidAt(kolkataMonth, at("2026-10-31T18:29:59.000Z")), false);
  assert.equal(
    statementValidAt(interval({ ...kolkataMonth, validTimeZone: "UTC" }), at("2026-10-31T20:00:00.000Z")),
    false,
    "UTC interpretation differs",
  );
});

test("year precision starts at local midnight, not UTC midnight", () => {
  const kolkataYear = interval({
    validFrom: "2026-06-01T00:00:00.000Z",
    validTimeZone: "Asia/Kolkata",
    timePrecision: "year",
    validity: "open_ended",
  });
  assert.equal(statementValidAt(kolkataYear, at("2025-12-31T20:00:00.000Z")), true);
  assert.equal(statementValidAt(kolkataYear, at("2025-12-31T18:29:59.000Z")), false);
  assert.equal(
    statementValidAt(interval({ ...kolkataYear, validTimeZone: "UTC" }), at("2025-12-31T20:00:00.000Z")),
    false,
  );
});

test("an invalid IANA timezone is rejected, never reinterpreted as UTC", () => {
  assert.throws(
    () => statementValidAt(
      interval({ validFrom: "2026-11-05T00:00:00.000Z", validTimeZone: "Not/AZone" }),
      at("2026-11-05T00:00:00.000Z"),
    ),
    /invalid IANA timezone/,
  );
});

test("equal bounds represent a point, not an empty interval", () => {
  const point = interval({
    validFrom: "2026-11-05T12:00:00.000Z",
    validTo: "2026-11-05T12:00:00.000Z",
    timePrecision: "second",
    validity: "bounded",
  });
  assert.equal(statementValidAt(point, at("2026-11-05T12:00:00.000Z")), true);
  assert.equal(statementValidAt(point, at("2026-11-05T12:00:01.000Z")), false);
  assert.equal(statementValidAt(point, at("2026-11-04T12:00:00.000Z")), false);
});

test("a point at day precision covers the declared day", () => {
  const dayPoint = interval({
    validFrom: "2026-11-05T00:00:00.000Z",
    validTo: "2026-11-05T00:00:00.000Z",
    timePrecision: "day",
    validity: "bounded",
  });
  assert.equal(statementValidAt(dayPoint, at("2026-11-05T08:00:00.000Z")), true);
  assert.equal(statementValidAt(dayPoint, at("2026-11-06T00:00:00.000Z")), false);
});

test("missing temporal information is never invented", () => {
  const unknown = interval({ timePrecision: "unknown", validity: "open_ended" });
  assert.equal(statementValidAt(unknown, at("2020-01-01T00:00:00.000Z")), true);
  assert.equal(statementValidAt(unknown, at("2099-01-01T00:00:00.000Z")), true);
  assert.deepEqual(missingTemporalInfo(unknown), { validFrom: null, validTo: null });
});
