import { test } from "node:test";
import assert from "node:assert/strict";
import type { MonitorCreateInput } from "./lifecycle.js";
import {
  advanceFrom, createMonitor, factKey, monitorRunJobKey, monitorScheduleJobKey,
  nextDue, overduePlan, reviseMonitor, transitionMonitor,
} from "./lifecycle.js";

const HOUR = 60 * 60 * 1000;
const SCHEDULE = {
  kind: "interval" as const,
  intervalMs: HOUR,
  tz: "UTC",
  anchorAt: "2026-11-01T00:00:00.000Z",
};
const POLICY = {
  version: "policy/1",
  freshnessWindowDays: { "pricing.amount": 30, "software.version": 30 },
  authoritativeSourceIds: ["vendor.example"],
};
const INPUT: MonitorCreateInput = {
  subjects: [
    { entityId: "ent:hubspot", canonicalName: "HubSpot", type: "product" },
    { entityId: "ent:attio", canonicalName: "Attio", type: "product" },
  ],
  attributes: ["pricing.amount", "software.version"],
  dimensions: { plan: "team" },
  intent: "watch shortlisted CRM pricing and releases",
  schedule: SCHEDULE,
  policy: POLICY,
  baselineRefs: {},
};

test("a monitor has one fact state and baseline slot per subject × attribute × dimensions", () => {
  const now = new Date("2026-11-01T00:10:00.000Z");
  const { definition, state } = createMonitor(INPUT, now);
  assert.equal(state.facts.length, 4);
  assert.deepEqual(state.facts.map((f) => f.key).sort(), [
    factKey("ent:attio", "pricing.amount", { plan: "team" }),
    factKey("ent:attio", "software.version", { plan: "team" }),
    factKey("ent:hubspot", "pricing.amount", { plan: "team" }),
    factKey("ent:hubspot", "software.version", { plan: "team" }),
  ].sort());
  assert.ok(state.facts.every((f) => f.initialization === "not_initialized"));
  assert.ok(definition.subjects.length === 2 && definition.attributes.length === 2);
});

test("schedule keys own monitor id, revision and window; overdue never replays continuity", () => {
  const now = new Date("2026-11-01T00:10:00.000Z");
  const { definition, state } = createMonitor(INPUT, now);
  assert.equal(state.nextDueAt, "2026-11-01T01:00:00.000Z");
  assert.equal(nextDue(SCHEDULE, "2026-11-01T01:00:00.000Z"), "2026-11-01T02:00:00.000Z");

  const windowStart = "2026-11-01T01:00:00.000Z";
  const windowEnd = "2026-11-01T01:30:00.000Z";
  assert.equal(
    monitorScheduleJobKey(definition.id, 1, windowStart),
    `monitor:schedule:${definition.id}:1:${windowStart}`,
  );
  assert.equal(
    monitorRunJobKey(definition.id, 1, windowStart, windowEnd),
    `monitor:run:${definition.id}:1:${windowStart}:${windowEnd}`,
  );

  const near = overduePlan(state, SCHEDULE, new Date("2026-11-01T01:30:00.000Z"))!;
  assert.equal(near.windowStart, windowStart);
  assert.equal(near.missedCadences, 0);
  assert.equal(near.backfillSkipped, false);

  const late = overduePlan(state, SCHEDULE, new Date("2026-11-01T03:15:00.000Z"))!;
  assert.equal(late.windowStart, "2026-11-01T02:15:00.000Z");
  assert.equal(late.missedCadences, 2);
  assert.equal(late.backfillSkipped, true);
  assert.equal(advanceFrom(SCHEDULE, late), "2026-11-01T04:00:00.000Z");
});

test("revisions distinguish schedule/policy, scope and baseline lineage changes", () => {
  const now = new Date("2026-11-01T00:10:00.000Z");
  const { definition, state } = createMonitor(INPUT, now);

  const schedule = reviseMonitor(definition, state, { schedule: { ...SCHEDULE, intervalMs: 2 * HOUR } }, now);
  assert.equal(schedule.kind, "schedule_policy");
  assert.equal(schedule.definition.revision, 2);
  assert.equal(schedule.definition.supersedes, 1);
  assert.deepEqual(schedule.reinitializedKeys, []);
  assert.equal(schedule.state.facts.length, 4);

  const scope = reviseMonitor(schedule.definition, schedule.state, { attributes: ["pricing.amount"] }, now);
  assert.equal(scope.kind, "scope");
  assert.equal(scope.definition.revision, 3);
  assert.equal(scope.state.facts.length, 2);
  assert.deepEqual(scope.reinitializedKeys, []);

  const key = scope.state.facts[0]!.key;
  const baseline = reviseMonitor(scope.definition, scope.state, { baselineRefs: { [key]: ["obs:base"] } }, now);
  assert.equal(baseline.kind, "baseline_lineage");
  assert.deepEqual(baseline.reinitializedKeys, [key]);
  assert.equal(baseline.state.facts.find((f) => f.key === key)!.initialization, "initialized");
});

test("pause/resume/cancel are lifecycle events, never definition rewrites", () => {
  const now = new Date("2026-11-01T00:10:00.000Z");
  const { definition, state } = createMonitor(INPUT, now);
  const paused = transitionMonitor(state, definition.schedule, "paused", now);
  assert.equal(paused.state.status, "paused");
  assert.equal(paused.event.kind, "paused");
  assert.equal(paused.state.revision, state.revision);

  const resumed = transitionMonitor(paused.state, definition.schedule, "active", now);
  assert.equal(resumed.state.status, "active");
  assert.equal(resumed.event.kind, "resumed");

  const cancelled = transitionMonitor(resumed.state, definition.schedule, "cancelled", now);
  assert.equal(cancelled.state.status, "cancelled");
  assert.throws(() => transitionMonitor(cancelled.state, definition.schedule, "active", now));
});
