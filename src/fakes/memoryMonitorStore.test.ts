import { test } from "node:test";
import assert from "node:assert/strict";
import { ConflictError } from "../core/errors.js";
import { MonitorRunSchema } from "../contracts/schemas.js";
import { createMonitor, monitorRunKey } from "../monitoring/lifecycle.js";
import { InMemoryMonitorStore } from "./memoryMonitorStore.js";
import { MemoryTransaction } from "./memoryTransaction.js";

const NOW = new Date("2026-11-01T00:10:00.000Z");
const created = () => createMonitor({
  subjects: [{ entityId: "ent:hubspot", canonicalName: "HubSpot", type: "product" }],
  attributes: ["pricing.amount"],
  dimensions: { plan: "team" },
  intent: "watch HubSpot pricing",
  schedule: {
    kind: "interval" as const, intervalMs: 60 * 60 * 1000,
    tz: "UTC", anchorAt: "2026-11-01T00:00:00.000Z",
  },
  policy: {
    version: "policy/1", freshnessWindowDays: { "pricing.amount": 30 },
    authoritativeSourceIds: ["vendor.example"],
  },
  baselineRefs: {},
}, NOW);

const runFor = (monitorId: string, windowStart: string, windowEnd: string) => MonitorRunSchema.parse({
  key: monitorRunKey(monitorId, 1, windowStart, windowEnd),
  id: `mnr:${monitorId}:1`,
  monitorId, revision: 1, windowStart, windowEnd, jobId: "job-1",
  classification: "baseline_established", verdict: null, reason: null,
  certainty: "established", uncertaintyReasons: [],
  facts: [{
    key: created().state.facts[0]!.key, subjectId: "ent:hubspot",
    attribute: "pricing.amount", dimensions: { plan: "team" },
    initialization: "baseline_established", classification: "baseline_established",
    verdict: null, reason: null, comparison: null, certainty: "established",
    uncertaintyReasons: [], baselineRefs: [], currentRefs: ["obs:1"],
    evidenceRefs: ["obs:1"], researchRunId: "run:1",
  }],
  conflicts: [],
  coverage: {
    requiredChecks: 1, attemptedChecks: 1, precheckFailedChecks: 0, executedChecks: 1,
    evidenceEstablishedChecks: 1, unattemptedChecks: 0, truncated: false, skipped: [],
  },
  overdueMs: 0, missedCadences: 0, backfillSkipped: false, failure: null,
  startedAt: windowStart, completedAt: windowEnd, createdAt: windowEnd,
});

test("monitor definitions, state, events and runs persist through the store port", async () => {
  const store = new InMemoryMonitorStore();
  const { definition, state, event } = created();
  await store.create({}, definition, state, event);
  assert.deepEqual(await store.byId(definition.id), state);
  assert.deepEqual(await store.revision(definition.id, 1), definition);
  assert.equal((await store.list("active")).length, 1);
  assert.equal((await store.due(new Date("2026-11-01T00:59:00.000Z"), 10)).length, 0);
  assert.equal((await store.due(new Date("2026-11-01T01:00:00.000Z"), 10)).length, 1);

  const run = runFor(definition.id, "2026-11-01T01:00:00.000Z", "2026-11-01T01:30:00.000Z");
  await store.insertRun({}, run);
  await store.insertRun({}, structuredClone(run));
  assert.deepEqual(await store.latestRun(definition.id), run);
  assert.equal((await store.history(definition.id, 10)).length, 1);
  assert.equal((await store.forSubject("ent:hubspot", "pricing.amount", 10)).length, 1);
});

test("store-level lifecycle transactions roll back on failure", async () => {
  const store = new InMemoryMonitorStore();
  const { definition, state, event } = created();
  await assert.rejects(store.withTransaction(async (tx) => {
    await store.create(tx, definition, state, event);
    throw new Error("abort lifecycle write");
  }), /abort lifecycle write/);
  assert.equal(await store.byId(definition.id), null);

  await store.withTransaction((tx) => store.create(tx, definition, state, event));
  assert.ok(await store.byId(definition.id));
});

test("revise and transition reject stale revisions", async () => {
  const store = new InMemoryMonitorStore();
  const first = created();
  await store.create({}, first.definition, first.state, first.event);

  await assert.rejects(store.transition({}, first.definition.id, "active", {
    ...first.state, revision: 2,
  }, first.event), ConflictError);

  const second = {
    definition: { ...first.definition, revision: 2, supersedes: 1 },
    state: { ...first.state, revision: 2 },
    event: { ...first.event, id: "evt:rev2", revision: 2 },
  };
  await store.revise({}, second.definition, second.state, second.event);
  await assert.rejects(store.revise({}, second.definition, second.state, {
    ...second.event, id: "evt:rev2-stale",
  }), ConflictError);
  assert.equal((await store.byId(first.definition.id))!.revision, 2);
});

test("schedule advance is optimistic and failed fences stage nothing", async () => {
  const store = new InMemoryMonitorStore();
  const { definition, state, event } = created();
  await store.create({}, definition, state, event);

  const tx = new MemoryTransaction();
  await store.advanceSchedule(
    tx, definition.id, 1, state.nextDueAt, "2026-11-01T02:00:00.000Z",
    { ...event, id: "mne:advance", kind: "schedule_advanced", at: "2026-11-01T01:00:00.000Z" },
  );
  tx.rollback();
  assert.equal((await store.byId(definition.id))!.nextDueAt, state.nextDueAt);

  await assert.rejects(
    store.advanceSchedule(
      {}, definition.id, 1, "2026-11-01T00:59:00.000Z", "2026-11-01T02:00:00.000Z",
      { ...event, id: "mne:bad" },
    ),
    ConflictError,
  );

  const commitTx = new MemoryTransaction();
  await store.advanceSchedule(
    commitTx, definition.id, 1, state.nextDueAt, "2026-11-01T02:00:00.000Z",
    { ...event, id: "mne:advance-ok", kind: "schedule_advanced", at: "2026-11-01T01:00:00.000Z" },
  );
  commitTx.commit();
  assert.equal((await store.byId(definition.id))!.nextDueAt, "2026-11-01T02:00:00.000Z");
});

test("terminal monitor runs are immutable and cannot be silently replaced", async () => {
  const store = new InMemoryMonitorStore();
  const { definition, state, event } = created();
  await store.create({}, definition, state, event);
  const run = runFor(definition.id, "2026-11-01T01:00:00.000Z", "2026-11-01T01:30:00.000Z");
  await store.insertRun({}, run);
  await assert.rejects(store.insertRun({}, { ...run, classification: "confirmed_change" }), ConflictError);
});
