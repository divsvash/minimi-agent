import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { ConflictError } from "../../src/core/errors.js";
import { fixedClock } from "../../src/core/clock.js";
import type { Observation } from "../../src/contracts/schemas.js";
import { JobLedger } from "../../src/jobs/ledger.js";
import { newSession } from "../../src/interfaces/neo4j.js";
import { Neo4jMonitorStore } from "../../src/memory/monitorStore.js";
import type { MonitorHandlerDeps } from "../../src/monitoring/handlers.js";
import { MonitorRunHandler } from "../../src/monitoring/handlers.js";
import { buildMonitoringRuntime } from "../../src/monitoring/runtime.js";
import { createMonitor, reviseMonitor } from "../../src/monitoring/lifecycle.js";
import { freshDatabase, closeDatabase, wipeData, type TestContext } from "./helpers.js";

let ctx: TestContext;

before(async () => {
  ctx = await freshDatabase();
});
beforeEach(async () => { await wipeData(ctx); });

after(async () => {
  await closeDatabase(ctx);
});

const NOW = new Date("2026-11-01T00:10:00.000Z");
const END = "2026-11-01T01:30:00.000Z";

const currentObservation = (): Observation => ({
  id: "obs:integration", obsKey: "obs:integration:key", sourceId: "vendor.example",
  attribute: "pricing.amount", dimensions: {},
  value: {
    kind: "pricing.amount", amountMinor: 4900, currency: "USD",
    billingPeriod: "monthly", plan: "team",
  },
  sourceEffectiveAt: "2026-10-25T00:00:00.000Z", sourcePublishedAt: null,
  recordedAt: "2026-10-25T00:00:00.000Z",
  source: {
    url: "https://vendor.example/pricing", title: "Pricing", publisher: "vendor.example",
    accessedAt: "2026-10-25T00:00:00.000Z",
  },
  extractionMethod: "manual", extractionConfidence: 1, obsNormVersion: 1,
});

async function count(label: string): Promise<number> {
  const session = newSession(ctx.driver, "READ");
  try {
    const { records } = await session.run(`MATCH (n:${label}) RETURN count(n) AS n`);
    return Number(records[0]!.get("n"));
  } finally {
    await session.close();
  }
}

test("a pause transaction that wins before a fenced run commit blocks all outputs", async () => {
  const ledger = new JobLedger(ctx.driver, { leaseSeconds: 120, sweepIntervalMs: 30_000 });
  const monitors = new Neo4jMonitorStore(ctx.driver);
  const now = fixedClock(NOW);
  let researchPrepares = 0;
  let researchCommits = 0;

  const deps = {
    monitors,
    ledger,
    clock: now,
    research: {
      prepare: async () => {
        researchPrepares += 1;
        return {
          outcome: {
            run: {
              id: "run:integration", entity: "HubSpot", attribute: "pricing.amount",
              dimensions: {}, queries: [], startedAt: NOW.toISOString(), completedAt: END,
              attempts: [{
                url: "https://vendor.example/pricing", sourceId: "vendor.example",
                outcome: "ok" as const, relevant: true, accessible: true,
                attributeExtracted: true, dimsComparable: true,
                observationId: "obs:integration", captureId: "cap:integration",
                authoritative: true, fresh: true,
              }],
            },
            persisted: false, verdict: "verified_unchanged",
            baseline: null, current: currentObservation(),
          },
          commit: async (tx: import("neo4j-driver").ManagedTransaction) => {
            researchCommits += 1;
            await tx.run(
              "CREATE (o:TestObservation {id: $id, jobId: $jobId})",
              { id: "testobs:integration", jobId: "job:integration" },
            );
          },
        };
      },
    },
    observations: { byId: async () => null },
    resolution: {
      resolve: async () => ({
        outcome: "matched" as const, entityId: "ent:hubspot",
        resolutionId: "res:integration", candidates: [], rationale: "stub",
      }),
    },
  } as unknown as MonitorHandlerDeps<import("neo4j-driver").ManagedTransaction>;

  const runtime = buildMonitoringRuntime(deps, now);
  const { definition, state } = await runtime.create({
    subjects: [{ entityId: "ent:hubspot", canonicalName: "HubSpot", type: "product" }],
    attributes: ["pricing.amount"],
    dimensions: {},
    intent: "watch HubSpot pricing",
    schedule: {
      kind: "interval", intervalMs: 3_600_000, tz: "UTC",
      anchorAt: "2026-11-01T00:00:00.000Z",
    },
    policy: {
      version: "policy/1",
      freshnessWindowDays: { "pricing.amount": 30 },
      authoritativeSourceIds: ["vendor.example"],
    },
    baselineRefs: {},
  }, NOW);

  const runJobId = await ledger.enqueue("monitor.run", {
    monitorId: definition.id, revision: 1,
    windowStart: state.nextDueAt, windowEnd: END,
    overdueMs: 30 * 60 * 1000, missedCadences: 0, backfillSkipped: false,
  }, `monitor:run:${definition.id}:1:${state.nextDueAt}:${END}`);
  // claimNext may return the monitor.schedule job created by runtime.create(); drain it to reach the run job.
  let job = await ledger.claimNext("worker-run");
  while (job && job.id !== runJobId) {
    await ledger.complete(job.id, job.claimGeneration!, "worker-run");
    job = await ledger.claimNext("worker-run");
  }
  assert.ok(job, "the monitor run job must be claimable");
  assert.equal(job!.id, runJobId);

  const handler = new MonitorRunHandler(deps);
  const prepared = await handler.prepare(job!);
  assert.equal(researchPrepares, 1);

  let releasePause!: () => void;
  const pauseReleased = new Promise<void>((resolve) => { releasePause = resolve; });
  let pauseEntered!: () => void;
  const pauseStarted = new Promise<void>((resolve) => { pauseEntered = resolve; });

  const pauseState = { ...state, status: "paused" as const };
  const pause = monitors.withTransaction(async (tx) => {
    await monitors.transition(tx, definition.id, "active", pauseState, {
      id: "evt:pause:integration", monitorId: definition.id, revision: 1,
      kind: "paused", at: END, detail: "race test",
    });
    pauseEntered();
    await pauseReleased;
  });

  await pauseStarted;

  // The run's fenced commit blocks on the Monitor-node lock held by the open
  // pause transaction. Once pause commits, the recheck must fail.
  const run = ledger.commitFencedOutput(
    job!.id, job!.claimGeneration, "worker-run",
    (tx) => prepared.commit(tx),
  );
  releasePause();
  await Promise.all([pause, run]);

  assert.equal(researchCommits, 0, "stale research output must not commit");
  assert.equal(await count("TestObservation"), 0);
  assert.equal(await count("MonitorRun"), 0);
  assert.equal((await monitors.byId(definition.id))!.status, "paused");
});

const monitorInput = () => ({
  subjects: [{ entityId: "ent:hubspot", canonicalName: "HubSpot", type: "product" as const }],
  attributes: ["pricing.amount"],
  dimensions: {},
  intent: "watch HubSpot pricing",
  schedule: {
    kind: "interval" as const, intervalMs: 3_600_000, tz: "UTC",
    anchorAt: "2026-11-01T00:00:00.000Z",
  },
  policy: {
    version: "policy/1",
    freshnessWindowDays: { "pricing.amount": 30 },
    authoritativeSourceIds: ["vendor.example"],
  },
  baselineRefs: {},
});

test("a revision that commits first invalidates a stale transition under real Neo4j locks", async () => {
  const store = new Neo4jMonitorStore(ctx.driver);
  const created = createMonitor(monitorInput(), NOW);
  await store.withTransaction((tx) =>
    store.create(tx, created.definition, created.state, created.event));
  const revised = reviseMonitor(created.definition, created.state, { intent: "revised" }, new Date(END));

  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });

  const revision = store.withTransaction(async (tx) => {
    await store.revise(tx, revised.definition, revised.state, revised.event);
    entered();
    await gate;
  });
  await started;

  // Built from the pre-revision state read: revision 1, still active.
  const stalePaused = { ...created.state, status: "paused" as const };
  const staleTransition = store.withTransaction((tx) => store.transition(
    tx, created.definition.id, "active", stalePaused,
    {
      id: "evt:stale-transition", monitorId: created.definition.id, revision: 1,
      kind: "paused", at: END, detail: null,
    },
  ));
  const rejected = assert.rejects(staleTransition, ConflictError);
  release();
  await Promise.all([revision, rejected]);

  const stored = (await store.byId(created.definition.id))!;
  assert.equal(stored.revision, 2, "the committed revision wins");
  assert.equal(stored.status, "active", "the stale transition cannot overwrite it");
  assert.equal((await store.revision(created.definition.id, 2))!.intent, "revised");
});

test("two concurrent revisions from the same base revision: only the lock winner commits", async () => {
  const store = new Neo4jMonitorStore(ctx.driver);
  const created = createMonitor(monitorInput(), NOW);
  await store.withTransaction((tx) =>
    store.create(tx, created.definition, created.state, created.event));
  const first = reviseMonitor(created.definition, created.state, { intent: "first" }, new Date(END));
  const second = reviseMonitor(created.definition, created.state, { intent: "second" }, new Date(END));

  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });

  const winner = store.withTransaction(async (tx) => {
    await store.revise(tx, first.definition, first.state, first.event);
    entered();
    await gate;
  });
  await started;

  const loser = store.withTransaction((tx) => store.revise(tx, second.definition, second.state, second.event));
  const rejected = assert.rejects(loser, ConflictError);
  release();
  await Promise.all([winner, rejected]);

  assert.equal((await store.byId(created.definition.id))!.revision, 2);
  assert.equal((await store.revision(created.definition.id, 2))!.intent, "first");
  assert.equal((await store.revision(created.definition.id, 3)), null);
});

test("revision-versus-schedule race: a committed revision invalidates stale advancement", async () => {
  const store = new Neo4jMonitorStore(ctx.driver);
  const created = createMonitor(monitorInput(), NOW);
  await store.withTransaction((tx) =>
    store.create(tx, created.definition, created.state, created.event));
  const revised = reviseMonitor(created.definition, created.state, { intent: "revised" }, new Date(END));

  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });

  const winner = store.withTransaction(async (tx) => {
    await store.revise(tx, revised.definition, revised.state, revised.event);
    entered();
    await gate;
  });
  await started;

  const staleAdvance = store.withTransaction((tx) => store.advanceSchedule(
    tx, created.definition.id, 1, created.state.nextDueAt, "2026-11-01T04:00:00.000Z",
    {
      id: "evt:stale-advance", monitorId: created.definition.id, revision: 1,
      kind: "schedule_advanced", at: END, detail: null,
    },
  ));
  const rejected = assert.rejects(staleAdvance, ConflictError);
  release();
  await Promise.all([winner, rejected]);

  const stored = (await store.byId(created.definition.id))!;
  assert.equal(stored.revision, 2);
  assert.equal(stored.nextDueAt, revised.state.nextDueAt);
});

test("due selection reads the stored temporal nextDueAt", async () => {
  const store = new Neo4jMonitorStore(ctx.driver);
  const created = createMonitor(monitorInput(), NOW);
  await store.withTransaction((tx) =>
    store.create(tx, created.definition, created.state, created.event));

  const session = newSession(ctx.driver, "READ");
  let storedDue: unknown;
  try {
    const { records } = await session.run(
      "MATCH (m:Monitor {id:$id}) RETURN m.nextDueAt AS due",
      { id: created.definition.id },
    );
    storedDue = records[0]!.get("due");
  } finally {
    await session.close();
  }
  assert.ok(storedDue && typeof storedDue === "object" && "year" in storedDue,
    "nextDueAt must be stored as a Neo4j datetime, not an ISO string");

  assert.equal((await store.byId(created.definition.id))!.nextDueAt, created.state.nextDueAt);
  assert.equal((await store.due(new Date("2026-11-01T00:59:59.000Z"), 10)).length, 0);
  assert.equal((await store.due(new Date("2026-11-01T01:00:00.000Z"), 10)).length, 1);
  assert.equal((await store.due(new Date("2026-11-01T02:00:00.000Z"), 10)).length, 1);
});

test("successful schedule advancement updates the stored temporal nextDueAt", async () => {
  const store = new Neo4jMonitorStore(ctx.driver);
  const created = createMonitor(monitorInput(), NOW);
  await store.withTransaction((tx) =>
    store.create(tx, created.definition, created.state, created.event));

  await store.withTransaction((tx) => store.advanceSchedule(
    tx, created.definition.id, 1, created.state.nextDueAt, "2026-11-01T02:00:00.000Z",
    {
      id: "evt:temporal-advance", monitorId: created.definition.id, revision: 1,
      kind: "schedule_advanced", at: "2026-11-01T01:00:00.000Z", detail: null,
    },
  ));
  assert.equal((await store.byId(created.definition.id))!.nextDueAt, "2026-11-01T02:00:00.000Z");
  assert.equal((await store.due(new Date("2026-11-01T01:30:00.000Z"), 10)).length, 0);
  assert.equal((await store.due(new Date("2026-11-01T02:00:00.000Z"), 10)).length, 1);
});

test("stale schedule advancement is rejected by compare-and-set", async () => {
  const store = new Neo4jMonitorStore(ctx.driver);
  const created = createMonitor(monitorInput(), NOW);
  await store.withTransaction((tx) =>
    store.create(tx, created.definition, created.state, created.event));
  await store.withTransaction((tx) => store.advanceSchedule(
    tx, created.definition.id, 1, created.state.nextDueAt, "2026-11-01T02:00:00.000Z",
    {
      id: "evt:advance-ok", monitorId: created.definition.id, revision: 1,
      kind: "schedule_advanced", at: "2026-11-01T01:00:00.000Z", detail: null,
    },
  ));

  await assert.rejects(store.withTransaction((tx) => store.advanceSchedule(
    tx, created.definition.id, 1, created.state.nextDueAt, "2026-11-01T03:00:00.000Z",
    {
      id: "evt:advance-stale", monitorId: created.definition.id, revision: 1,
      kind: "schedule_advanced", at: "2026-11-01T01:30:00.000Z", detail: null,
    },
  )), ConflictError);
  assert.equal((await store.byId(created.definition.id))!.nextDueAt, "2026-11-01T02:00:00.000Z");
});

