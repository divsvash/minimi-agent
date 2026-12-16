import { test } from "node:test";
import assert from "node:assert/strict";
import { ValidationError } from "../core/errors.js";
import type { Observation } from "../contracts/schemas.js";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { InMemoryMonitorStore } from "../fakes/memoryMonitorStore.js";
import { MemoryTransaction } from "../fakes/memoryTransaction.js";
import { JobWorker } from "../jobs/worker.js";
import type { MonitorHandlerDeps } from "./handlers.js";
import { MonitorRunHandler, MonitorScheduleHandler } from "./handlers.js";
import { createMonitor, factKey, monitorRunJobKey, monitorScheduleJobKey } from "./lifecycle.js";
import { buildMonitoringRuntime } from "./runtime.js";

const NOW = new Date("2026-11-01T00:10:00.000Z");
const DUE = "2026-11-01T01:00:00.000Z";
const END = "2026-11-01T01:30:00.000Z";
const SUBJECT = { entityId: "ent:hubspot", canonicalName: "HubSpot", type: "product" as const };
const ATTRIBUTE = "pricing.amount";
const DIMENSIONS = { plan: "team" };

const seeded = (baselineRefs: Record<string, string[]> = {}) => {
  const created = createMonitor({
    subjects: [SUBJECT], attributes: [ATTRIBUTE], dimensions: DIMENSIONS,
    intent: "watch HubSpot pricing", baselineRefs,
    schedule: {
      kind: "interval" as const, intervalMs: 60 * 60 * 1000,
      tz: "UTC", anchorAt: "2026-11-01T00:00:00.000Z",
    },
    policy: {
      version: "policy/1", freshnessWindowDays: { "pricing.amount": 30 },
      authoritativeSourceIds: ["vendor.example"],
    },
  }, NOW);
  return created;
};

const baselineObservation = (): Observation => ({
  id: "obs:base", obsKey: "obs:base:key", sourceId: "vendor.example", attribute: ATTRIBUTE,
  dimensions: {}, value: {
    kind: "pricing.amount", amountMinor: 4900, currency: "USD", billingPeriod: "monthly", plan: "team",
  },
  sourceEffectiveAt: "2026-11-01T00:00:00.000Z", sourcePublishedAt: null,
  recordedAt: "2026-11-01T00:00:00.000Z",
  source: {
    url: "https://vendor.example/pricing", title: "Pricing", publisher: "vendor.example",
    accessedAt: "2026-11-01T00:00:00.000Z",
  },
  extractionMethod: "manual", extractionConfidence: 1, obsNormVersion: 1,
});

const currentObservation = (): Observation => ({
  ...baselineObservation(), id: "obs:current", obsKey: "obs:current:key",
  value: {
    kind: "pricing.amount", amountMinor: 4900, currency: "USD", billingPeriod: "monthly", plan: "team",
  },
});

const runPayload = (monitorId: string, revision = 1) => JSON.stringify({
  monitorId, revision, windowStart: DUE, windowEnd: END,
  overdueMs: 30 * 60 * 1000, missedCadences: 0, backfillSkipped: false,
});

const runFor = (monitorId: string, revision = 1) => ({
  key: `monitor-run:${monitorId}:${revision}:${DUE}:${END}`,
  id: `mnr:${monitorId}:${revision}`, monitorId, revision,
  windowStart: DUE, windowEnd: END, jobId: "job-1",
  classification: "baseline_established" as const,
  verdict: null, reason: null, certainty: "established" as const,
  uncertaintyReasons: [],
  facts: [{
    key: factKey(SUBJECT.entityId, ATTRIBUTE, DIMENSIONS),
    subjectId: SUBJECT.entityId, attribute: ATTRIBUTE, dimensions: DIMENSIONS,
    initialization: "baseline_established" as const,
    classification: "baseline_established" as const,
    verdict: null, reason: null, comparison: null, certainty: "established" as const,
    uncertaintyReasons: [], baselineRefs: [], currentRefs: ["obs:1"],
    evidenceRefs: ["obs:1"], researchRunId: "run:1",
  }],
  conflicts: [],
  coverage: {
    requiredChecks: 1, attemptedChecks: 1, precheckFailedChecks: 0, executedChecks: 1,
    evidenceEstablishedChecks: 1, unattemptedChecks: 0, truncated: false, skipped: [],
  },
  overdueMs: 0, missedCadences: 0, backfillSkipped: false, failure: null,
  startedAt: DUE, completedAt: END, createdAt: END,
});

function depsFor(
  ledger: InMemoryJobLedger,
  monitors: InMemoryMonitorStore,
  overrides: Partial<MonitorHandlerDeps<object>> = {},
): MonitorHandlerDeps<object> {
  return {
    ledger, monitors,
    research: {} as never,
    observations: {} as never,
    resolution: {
      resolve: async () => ({
        outcome: "matched", entityId: SUBJECT.entityId,
        resolutionId: "res:1", candidates: [], rationale: "stub",
      }),
    } as never,
    clock: { now: () => new Date(END) },
    ...overrides,
  };
}

test("a due monitor advances its schedule and enqueues its run atomically", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const { definition, state, event } = seeded();
  await monitors.create({}, definition, state, event);
  const deps = depsFor(ledger, monitors);
  const handler = new MonitorScheduleHandler(deps);

  const jobId = ledger.enqueue(
    "monitor.schedule", { monitorId: definition.id, revision: 1, dueAt: DUE },
    `monitor:schedule:${definition.id}:1:${DUE}`,
  );
  const claimed = (await ledger.claimNext("worker-1"))!;
  assert.equal(claimed.id, jobId);
  const prepared = await handler.prepare(claimed);
  await ledger.commitFencedOutput(jobId, claimed.claimGeneration, "worker-1", (tx) => prepared.commit(tx));
  await ledger.complete(jobId, claimed.claimGeneration, "worker-1");

  assert.equal((await monitors.byId(definition.id))!.nextDueAt, "2026-11-01T02:00:00.000Z");
  const jobs = ledger.jobs();
  assert.ok(jobs.some((job) => job.kind === "monitor.run" && job.idempotencyKey === monitorRunJobKey(definition.id, 1, DUE, END)));
  assert.ok(jobs.some((job) => job.kind === "monitor.schedule" && job.idempotencyKey === `monitor:schedule:${definition.id}:1:2026-11-01T02:00:00.000Z`));
});

test("a monitor run records per-fact verified-unchanged evidence", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const key = factKey(SUBJECT.entityId, ATTRIBUTE, DIMENSIONS);
  const { definition, state, event } = seeded({ [key]: ["obs:base"] });
  await monitors.create({}, definition, state, event);

  let commits = 0;
  const prepared = {
    outcome: {
      run: {
        id: "run:1", entity: SUBJECT.canonicalName, attribute: ATTRIBUTE, dimensions: DIMENSIONS,
        queries: [], startedAt: DUE, completedAt: END,
        attempts: [{
          url: "https://vendor.example/pricing", sourceId: "vendor.example", outcome: "ok",
          relevant: true, accessible: true, attributeExtracted: true, dimsComparable: true,
          observationId: "obs:current", captureId: "cap:current",
          authoritative: true, fresh: true,
        }],
      },
      persisted: false, verdict: "verified_unchanged",
      baseline: baselineObservation(), current: currentObservation(),
      comparison: { verdict: "comparable", valueEqual: true },
    },
    commit: async () => { commits += 1; },
  };
  const deps = depsFor(ledger, monitors, {
    observations: { byId: async () => baselineObservation() } as never,
    research: { prepare: async () => prepared } as never,
  });
  const handler = new MonitorRunHandler(deps);
  const jobId = ledger.enqueue("monitor.run", JSON.parse(runPayload(definition.id)), "run:1", { maxAttempts: 2 });
  const claimed = (await ledger.claimNext("worker-1"))!;
  const result = await handler.prepare(claimed);
  await ledger.commitFencedOutput(jobId, claimed.claimGeneration, "worker-1", (tx) => result.commit(tx));
  await ledger.complete(jobId, claimed.claimGeneration, "worker-1");

  const run = (await monitors.latestRun(definition.id))!;
  assert.equal(commits, 1);
  assert.equal(run.classification, "verified_unchanged");
  assert.equal(run.certainty, "established");
  assert.equal(run.facts.length, 1);
  assert.deepEqual(run.facts[0]!.currentRefs, ["obs:current"]);
  assert.ok(run.facts[0]!.evidenceRefs.includes("cap:current"));
});

test("a terminal worker failure becomes inspectable history without research output", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const { definition, state, event } = seeded();
  await monitors.create({}, definition, state, event);
  const deps = depsFor(ledger, monitors, {
    resolution: { resolve: async () => { throw new ValidationError("cannot resolve"); } } as never,
  });
  const worker = new JobWorker(ledger, [new MonitorRunHandler(deps)], { workerId: "worker-1", leaseRenewMs: 0 });
  ledger.enqueue("monitor.run", JSON.parse(runPayload(definition.id)), "run:fail", { maxAttempts: 1 });
  assert.equal(await worker.runOnce(), "dead");

  const run = (await monitors.latestRun(definition.id))!;
  assert.equal(run.classification, "run_failed");
  assert.equal(run.certainty, "unknown");
  assert.equal(run.failure?.code, "terminal_job_failure");
  assert.equal(run.facts.length, 0);
  assert.deepEqual((await monitors.byId(definition.id))!.facts, state.facts);
});

test("freshness is scoped to one monitored fact and monitor evidence is question-scoped", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const runtime = buildMonitoringRuntime(depsFor(ledger, monitors));
  const { definition } = await runtime.create({
    subjects: [SUBJECT], attributes: [ATTRIBUTE], dimensions: DIMENSIONS,
    intent: "watch HubSpot pricing", baselineRefs: {},
    schedule: {
      kind: "interval" as const, intervalMs: 60 * 60 * 1000,
      tz: "UTC", anchorAt: "2026-11-01T00:00:00.000Z",
    },
    policy: {
      version: "policy/7", freshnessWindowDays: { "pricing.amount": 30 },
      authoritativeSourceIds: ["vendor.example"],
    },
  }, NOW);
  await monitors.insertRun({}, runFor(definition.id));

  const freshness = await runtime.freshness({
    subjectId: SUBJECT.entityId, attribute: ATTRIBUTE, dimensions: DIMENSIONS,
  });
  assert.equal(freshness?.monitorId, definition.id);
  assert.equal(freshness?.policyVersion, "policy/7");
  assert.deepEqual(freshness?.evidenceRefs, ["obs:1"]);
  assert.equal(await runtime.freshness({
    subjectId: "ent:other", attribute: ATTRIBUTE, dimensions: DIMENSIONS,
  }), null);

  const evidence = await runtime.monitorEvidence("Did HubSpot pricing change?");
  assert.equal(evidence.facts.length, 1);
  assert.equal((await runtime.monitorEvidence("Did Attio pricing change?")).facts.length, 0);
});

test("lifecycle commands use the store's real transaction boundary", async () => {
  const ledger = new InMemoryJobLedger();
  const inner = new InMemoryMonitorStore();
  let txCalls = 0;
  const monitors = {
    byId: (id: string) => inner.byId(id),
    revision: (id: string, revision: number) => inner.revision(id, revision),
    list: (status?: never) => inner.list(status),
    due: (now: Date, limit: number) => inner.due(now, limit),
    latestRun: (id: string) => inner.latestRun(id),
    history: (id: string, limit: number) => inner.history(id, limit),
    forSubject: (subjectId: string, attribute: string, limit: number) => inner.forSubject(subjectId, attribute, limit),
    withTransaction: async (work: (tx: object) => Promise<unknown>) => {
      txCalls += 1;
      return inner.withTransaction(work);
    },
    isRunnableInTx: (tx: object, id: string, revision: number) => inner.isRunnableInTx(tx, id, revision),
    create: async (tx: object, def: never, state: never, event: never) => inner.create(tx, def, state, event),
    revise: async (tx: object, def: never, state: never, event: never) => inner.revise(tx, def, state, event),
    transition: async (tx: object, id: string, expected: never, nextState: never, event: never) =>
      inner.transition(tx, id, expected, nextState, event),
    advanceSchedule: async (tx: object, id: string, revision: number, expected: string, next: string, event: never) =>
      inner.advanceSchedule(tx, id, revision, expected, next, event),
    insertRun: async (tx: object, run: never) => inner.insertRun(tx, run),
  } as unknown as InMemoryMonitorStore;
  const runtime = buildMonitoringRuntime(depsFor(ledger, monitors));
  const { definition, state } = await runtime.create({
    subjects: [SUBJECT], attributes: [ATTRIBUTE], dimensions: DIMENSIONS,
    intent: "watch HubSpot pricing", baselineRefs: {},
    schedule: {
      kind: "interval" as const, intervalMs: 60 * 60 * 1000,
      tz: "UTC", anchorAt: "2026-11-01T00:00:00.000Z",
    },
    policy: {
      version: "policy/1", freshnessWindowDays: { "pricing.amount": 30 },
      authoritativeSourceIds: ["vendor.example"],
    },
  }, NOW);
  assert.ok(ledger.jobs().some((job) =>
    job.idempotencyKey === monitorScheduleJobKey(definition.id, 1, state.nextDueAt)),
    "creation enqueues the first schedule job without a restart");
  await monitors.insertRun({}, runFor(definition.id));
  const revised = await runtime.revise(definition.id, { intent: "watch pricing closely" }, new Date(END));
  assert.equal(revised.state.revision, 2);
  assert.deepEqual(await monitors.revision(definition.id, 1), definition);
  assert.equal((await runtime.history(definition.id)).length, 1);
  assert.ok(ledger.jobs().some((job) =>
    job.idempotencyKey === monitorScheduleJobKey(definition.id, 2, revised.state.nextDueAt)),
    "a new revision gets its own wake-up");

  assert.equal((await runtime.transition(definition.id, "paused", new Date(END))).status, "paused");
  const resumed = await runtime.transition(definition.id, "active", new Date(END));
  assert.equal((await monitors.byId(definition.id))!.nextDueAt, resumed.nextDueAt,
    "resume persists the recalculated due time");
  assert.ok(ledger.jobs().some((job) =>
    job.idempotencyKey === monitorScheduleJobKey(definition.id, 2, resumed.nextDueAt)),
    "resume re-enqueues a wake-up");
  assert.equal((await runtime.transition(definition.id, "cancelled", new Date(END))).status, "cancelled");
  assert.equal(txCalls, 5, "create, revise and three transitions use the store transaction");
});

test("a paused monitor does not perform research for an already queued run", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const { definition, state } = seeded();
  await monitors.create({}, definition, state, { ...state, id: "evt:create" } as never);
  const active = (await monitors.byId(definition.id))!;
  await monitors.transition({}, definition.id, "active", { ...active, status: "paused" }, {
    id: "evt:pause", monitorId: definition.id, revision: 1, kind: "paused", at: END, detail: null,
  });

  let prepareCalls = 0;
  const deps = depsFor(ledger, monitors, {
    research: { prepare: async () => { prepareCalls += 1; throw new Error("must not prepare"); } } as never,
  });
  const handler = new MonitorRunHandler(deps);
  const jobId = ledger.enqueue("monitor.run", JSON.parse(runPayload(definition.id)), "run:paused");
  const claimed = (await ledger.claimNext("worker-1"))!;
  const prepared = await handler.prepare(claimed);
  await ledger.commitFencedOutput(jobId, claimed.claimGeneration, "worker-1", (tx) => prepared.commit(tx));
  assert.equal(prepareCalls, 0);
  assert.equal(await monitors.latestRun(definition.id), null);
});

test("a pause between prepare and commit prevents durable research output", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const { definition, state } = seeded();
  await monitors.create({}, definition, state, { ...state, id: "evt:create" } as never);
  let commits = 0;
  const deps = depsFor(ledger, monitors, {
    research: {
      prepare: async () => ({
        outcome: {
          run: {
            id: "run:1", entity: SUBJECT.canonicalName, attribute: ATTRIBUTE,
            dimensions: DIMENSIONS, queries: [], startedAt: DUE, completedAt: END,
            attempts: [],
          },
          persisted: false, verdict: "no_change_found", reason: "no_successful_attempt",
          baseline: null, current: null,
        },
        commit: async () => { commits += 1; },
      }),
    } as never,
  });
  const handler = new MonitorRunHandler(deps);
  const jobId = ledger.enqueue("monitor.run", JSON.parse(runPayload(definition.id)), "run:pause-mid");
  const claimed = (await ledger.claimNext("worker-1"))!;
  const prepared = await handler.prepare(claimed);
  const active = (await monitors.byId(definition.id))!;
  await monitors.transition({}, definition.id, "active", { ...active, status: "paused" }, {
    id: "evt:pause", monitorId: definition.id, revision: 1, kind: "paused", at: END, detail: null,
  });
  await ledger.commitFencedOutput(jobId, claimed.claimGeneration, "worker-1", (tx) => prepared.commit(tx));
  assert.equal(commits, 0);
  assert.equal(await monitors.latestRun(definition.id), null);
});

test("a pause transaction that wins between prepare and commit blocks stale outputs", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const { definition, state } = seeded();
  await monitors.create({}, definition, state, { ...state, id: "evt:create" } as never);

  let researchCommits = 0;
  const deps = depsFor(ledger, monitors, {
    research: {
      prepare: async () => ({
        outcome: {
          run: {
            id: "run:1", entity: SUBJECT.canonicalName, attribute: ATTRIBUTE,
            dimensions: DIMENSIONS, queries: [], startedAt: DUE, completedAt: END,
            attempts: [{
              url: "https://vendor.example/pricing", sourceId: "vendor.example",
              outcome: "ok" as const, relevant: true, accessible: true,
              attributeExtracted: true, dimsComparable: true,
              observationId: "obs:1", captureId: "cap:1",
              authoritative: true, fresh: true,
            }],
          },
          persisted: false, verdict: "verified_unchanged",
          baseline: baselineObservation(), current: currentObservation(),
          comparison: { verdict: "comparable", valueEqual: true },
        },
        commit: async () => { researchCommits += 1; },
      }),
    } as never,
  });
  const handler = new MonitorRunHandler(deps);
  const jobId = ledger.enqueue("monitor.run", JSON.parse(runPayload(definition.id)), "run:race");
  const claimed = (await ledger.claimNext("worker-1"))!;
  const prepared = await handler.prepare(claimed);

  // Pause in a separate transaction that is staged while the run holds its
  // prepared output, then commit it before the run's fenced commit.
  const pauseTx = new MemoryTransaction();
  const active = (await monitors.byId(definition.id))!;
  await monitors.transition(pauseTx, definition.id, "active", { ...active, status: "paused" }, {
    id: "evt:pause-race", monitorId: definition.id, revision: 1,
    kind: "paused", at: END, detail: null,
  });
  assert.equal((await monitors.byId(definition.id))!.status, "active", "pause is staged, not visible yet");
  pauseTx.commit();

  await ledger.commitFencedOutput(jobId, claimed.claimGeneration, "worker-1", (tx) => prepared.commit(tx));

  assert.equal(researchCommits, 0, "stale research output must not commit");
  assert.equal(await monitors.latestRun(definition.id), null, "no MonitorRun is committed");
  assert.equal((await monitors.byId(definition.id))!.status, "paused");
});

test("failed extraction is an attempted check, not an unattempted one", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const created = createMonitor({
    subjects: [SUBJECT], attributes: [ATTRIBUTE, "software.version"],
    dimensions: DIMENSIONS, intent: "watch pricing and releases", baselineRefs: {},
    schedule: {
      kind: "interval" as const, intervalMs: 60 * 60 * 1000,
      tz: "UTC", anchorAt: "2026-11-01T00:00:00.000Z",
    },
    policy: {
      version: "policy/1", freshnessWindowDays: { "pricing.amount": 30, "software.version": 30 },
      authoritativeSourceIds: ["vendor.example"],
    },
  }, NOW);
  await monitors.create({}, created.definition, created.state, created.event);
  const deps = depsFor(ledger, monitors, {
    maxChecks: 1,
    research: { prepare: async () => { throw new ValidationError("attribute not extracted"); } } as never,
  });
  const handler = new MonitorRunHandler(deps);
  const jobId = ledger.enqueue("monitor.run", JSON.parse(runPayload(created.definition.id)), "run:failed-extraction");
  const claimed = (await ledger.claimNext("worker-1"))!;
  const prepared = await handler.prepare(claimed);
  await ledger.commitFencedOutput(jobId, claimed.claimGeneration, "worker-1", (tx) => prepared.commit(tx));

  const coverage = (await monitors.latestRun(created.definition.id))!.coverage;
  assert.equal(coverage.requiredChecks, 2);
  assert.equal(coverage.attemptedChecks, 1);
  assert.equal(coverage.executedChecks, 0);
  assert.equal(coverage.evidenceEstablishedChecks, 0);
  assert.equal(coverage.unattemptedChecks, 1);
  assert.equal(coverage.skipped.length, 1);
});

test("entity resolution failure is a precheck failure, not attempted research", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const created = seeded();
  await monitors.create({}, created.definition, created.state, created.event);
  let prepareCalls = 0;
  const deps = depsFor(ledger, monitors, {
    resolution: { resolve: async () => ({
      outcome: "ambiguous", resolutionId: "res:ambiguous",
      candidates: [], rationale: "no authoritative identity",
    }) } as never,
    research: { prepare: async () => { prepareCalls += 1; throw new Error("must not research"); } } as never,
  });
  const handler = new MonitorRunHandler(deps);
  const jobId = ledger.enqueue("monitor.run", JSON.parse(runPayload(created.definition.id)), "run:precheck");
  const claimed = (await ledger.claimNext("worker-1"))!;
  const prepared = await handler.prepare(claimed);
  await ledger.commitFencedOutput(jobId, claimed.claimGeneration, "worker-1", (tx) => prepared.commit(tx));

  const coverage = (await monitors.latestRun(created.definition.id))!.coverage;
  assert.equal(prepareCalls, 0);
  assert.equal(coverage.attemptedChecks, 0);
  assert.equal(coverage.precheckFailedChecks, 1);
  assert.equal(coverage.unattemptedChecks, 0);
  assert.equal(coverage.skipped.length, 0);
});

test("a successful research check with no evidence is executed but not evidence-established", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const created = seeded();
  await monitors.create({}, created.definition, created.state, created.event);
  const deps = depsFor(ledger, monitors, {
    research: {
      prepare: async () => ({
        outcome: {
          run: {
            id: "run:1", entity: SUBJECT.canonicalName, attribute: ATTRIBUTE,
            dimensions: DIMENSIONS, queries: [], startedAt: DUE, completedAt: END,
            attempts: [{ sourceId: "vendor.example", outcome: "timeout" as const }],
          },
          persisted: false, verdict: "insufficient_evidence", reason: "no_successful_attempt",
          baseline: null, current: null,
        },
        commit: async () => {},
      }),
    } as never,
  });
  const handler = new MonitorRunHandler(deps);
  const jobId = ledger.enqueue("monitor.run", JSON.parse(runPayload(created.definition.id)), "run:no-evidence");
  const claimed = (await ledger.claimNext("worker-1"))!;
  const prepared = await handler.prepare(claimed);
  await ledger.commitFencedOutput(jobId, claimed.claimGeneration, "worker-1", (tx) => prepared.commit(tx));

  const coverage = (await monitors.latestRun(created.definition.id))!.coverage;
  assert.equal(coverage.attemptedChecks, 1);
  assert.equal(coverage.executedChecks, 1);
  assert.equal(coverage.evidenceEstablishedChecks, 0);
  assert.equal(coverage.unattemptedChecks, 0);
});

test("a monitor is not durably created unless its first wake-up is enqueued", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const failingLedger = Object.create(ledger) as InMemoryJobLedger;
  failingLedger.enqueueInTx = (async () => { throw new Error("enqueue failed"); }) as never;
  const runtime = buildMonitoringRuntime(depsFor(failingLedger, monitors));
  await assert.rejects(runtime.create({
    subjects: [SUBJECT], attributes: [ATTRIBUTE], dimensions: DIMENSIONS,
    intent: "watch HubSpot pricing", baselineRefs: {},
    schedule: {
      kind: "interval" as const, intervalMs: 60 * 60 * 1000,
      tz: "UTC", anchorAt: "2026-11-01T00:00:00.000Z",
    },
    policy: {
      version: "policy/1", freshnessWindowDays: { "pricing.amount": 30 },
      authoritativeSourceIds: ["vendor.example"],
    },
  }, NOW), /enqueue failed/);
  assert.equal((await runtime.list()).length, 0);
  assert.equal(ledger.jobs().length, 0);
});

test("the durable due scan is idempotent", async () => {
  const ledger = new InMemoryJobLedger();
  const monitors = new InMemoryMonitorStore();
  const { definition, state, event } = seeded();
  await monitors.create({}, definition, state, event);
  const runtime = buildMonitoringRuntime(depsFor(ledger, monitors));
  assert.equal(await runtime.enqueueDue(new Date("2026-11-01T01:00:00.000Z")), 1);
  assert.equal(await runtime.enqueueDue(new Date("2026-11-01T01:00:00.000Z")), 1);
  assert.equal(ledger.jobs().filter((job) => job.kind === "monitor.schedule").length, 1);
});
