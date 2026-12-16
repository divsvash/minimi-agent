import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fixedClock } from "../../src/core/clock.js";
import type { Observation } from "../../src/contracts/schemas.js";
import { JobLedger } from "../../src/jobs/ledger.js";
import { newSession } from "../../src/interfaces/neo4j.js";
import { Neo4jMonitorStore } from "../../src/memory/monitorStore.js";
import type { MonitorHandlerDeps } from "../../src/monitoring/handlers.js";
import { MonitorRunHandler } from "../../src/monitoring/handlers.js";
import { buildMonitoringRuntime } from "../../src/monitoring/runtime.js";
import { freshDatabase, closeDatabase, type TestContext } from "./helpers.js";

let ctx: TestContext;

before(async () => {
  ctx = await freshDatabase();
});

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
  const job = await ledger.claimNext("worker-run");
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
