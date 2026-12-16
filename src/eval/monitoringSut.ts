import { z } from "zod";
import { fixedClock } from "../core/clock.js";
import { ProviderError } from "../core/errors.js";
import { ids } from "../core/ids.js";
import {
  ObservationValueSchema, type NormalizedValue, type Observation,
} from "../contracts/schemas.js";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { InMemoryMonitorStore } from "../fakes/memoryMonitorStore.js";
import { InMemoryObservationStore } from "../fakes/memoryObservationStore.js";
import { JobWorker } from "../jobs/worker.js";
import { valueHash } from "../research/normalize.js";
import { decideVerdict, type FreshnessPolicy } from "../research/verdict.js";
import { buildMonitoringRuntime } from "../monitoring/runtime.js";
import type { SutHandler } from "./harness.js";

const NOW = new Date("2026-11-01T01:30:00.000Z");
const Value = z.union([z.string(), z.number(), z.boolean(), z.record(z.unknown())]);
const Subject = z.object({
  entityId: z.string().min(1),
  canonicalName: z.string().min(1),
  type: z.enum(["person", "org", "product", "concept", "place", "event", "team"]).default("product"),
});
const FactScript = z.object({
  baseline: Value.nullable().optional(),
  current: Value.nullable().optional(),
  currentDimensions: z.record(z.string()).optional(),
  publishedAt: z.string().default("2026-10-25T00:00:00.000Z"),
  conflict: z.boolean().default(false),
  failFirstAttempts: z.number().int().min(0).default(0),
});
const Input = z.object({
  subjects: z.array(Subject).min(1).max(8),
  attributes: z.array(z.string().min(1)).min(1).max(8),
  dimensions: z.record(z.string()).default({}),
  policy: z.object({
    version: z.string().default("policy/1"),
    freshnessWindowDays: z.record(z.number().int().positive()).default({ "pricing.amount": 30, "software.version": 30 }),
    authoritativeSourceIds: z.array(z.string()).default(["vendor.example"]),
  }).default({}),
  intervalMs: z.number().int().positive().default(3_600_000),
  anchorAt: z.string().default("2026-11-01T00:00:00.000Z"),
  maxChecks: z.number().int().positive().default(12),
  researchByFact: z.record(FactScript).default({}),
  actions: z.array(z.enum([
    "schedule", "run", "duplicate", "retry", "fence", "restart", "pause", "resume", "cancel",
  ])).default(["schedule", "run"]),
  expectedChange: z.boolean().default(false),
  historicalAnswer: z.unknown().optional(),
});
type FactScriptInput = z.infer<typeof FactScript>;

const observation = (
  id: string, attribute: string, dimensions: Record<string, string>,
  value: unknown, sourceId: string, publishedAt: string,
): Observation => ({
  id, obsKey: `obs:${ids.sha256([id, JSON.stringify(value)].join("|"))}`,
  sourceId, attribute, dimensions,
  value: ObservationValueSchema.parse(value) as NormalizedValue,
  sourceEffectiveAt: publishedAt, sourcePublishedAt: publishedAt,
  recordedAt: publishedAt,
  source: {
    url: "https://vendor.example/pricing", title: "Scripted source",
    publisher: sourceId, accessedAt: publishedAt, publishedAt,
  },
  extractionMethod: "manual", extractionConfidence: 1, obsNormVersion: 1,
});

const callKey = (subjectId: string, attribute: string) => `${subjectId}|${attribute}`;

export const monitoringHandler: SutHandler = async (input, _usage, scores) => {
  const cfg = Input.parse(input);
  const clock = fixedClock(NOW);
  const ledger = new InMemoryJobLedger(() => NOW, 120_000, 0);
  const monitors = new InMemoryMonitorStore();
  const observations = new InMemoryObservationStore();
  let providerCalls = 0;
  let commits = 0;

  const policy: FreshnessPolicy = cfg.policy;
  const deps = {
    ledger, monitors, observations,
    clock,
    maxChecks: cfg.maxChecks,
    resolution: { resolve: async () => ({
      outcome: "matched" as const, entityId: "", resolutionId: "res:stub",
      candidates: [], rationale: "stub",
    }) },
    research: {
      prepare: async (request: {
        entity: { id?: string }; attribute: string; dimensions: Record<string, string>;
        jobId: string; baseline?: Observation | null;
      }) => {
        providerCalls += 1;
        const script: FactScriptInput = cfg.researchByFact[callKey(request.entity.id ?? "", request.attribute)]
          ?? { publishedAt: "2026-10-25T00:00:00.000Z", conflict: false, failFirstAttempts: 0 };
        if (script.failFirstAttempts > 0) {
          script.failFirstAttempts -= 1;
          throw new ProviderError("scripted retryable provider failure", true);
        }
        const subject = request.entity.id ?? "ent:unknown";
        const baseline = request.baseline !== undefined
          ? request.baseline
          : script.baseline === null || script.baseline === undefined
            ? null
            : observation(`obs:base:${subject}:${request.attribute}`, request.attribute,
              request.dimensions, script.baseline, "vendor.example", "2026-11-01T00:00:00.000Z");
        const current = script.current === null || script.current === undefined ? null
          : observation(`obs:${subject}:${request.attribute}`, request.attribute,
            script.currentDimensions ?? request.dimensions, script.current, "vendor.example", script.publishedAt);
        const attempts = current ? [{
          query: `${subject} ${request.attribute}`, url: "https://vendor.example/pricing",
          sourceId: "vendor.example", outcome: "ok" as const, relevant: true, accessible: true,
          attributeExtracted: true, dimsComparable: !script.currentDimensions,
          observationId: current.id, captureId: `cap:${current.id}`,
          valueHash: valueHash(current.value),
          sourceEffectiveAt: script.publishedAt, sourcePublishedAt: script.publishedAt,
          authoritative: true, fresh: true,
        }] : [{
          query: `${subject} ${request.attribute}`, sourceId: "vendor.example",
          outcome: "timeout" as const, relevant: true, accessible: false,
          attributeExtracted: false, authoritative: false, fresh: false,
        }];
        const decision = decideVerdict({
          entityResolved: true, baseline, current, attempts,
          now: NOW, policy, conflicts: [], currentConflict: script.conflict,
        });
        return {
          outcome: {
            run: {
              id: `run:${request.jobId}`, entity: subject, attribute: request.attribute,
              dimensions: request.dimensions, queries: [String(attempts[0]!.query ?? "")],
              startedAt: NOW.toISOString(), completedAt: NOW.toISOString(), attempts,
            },
            persisted: false,
            verdict: decision.verdict,
            ...(decision.reason ? { reason: decision.reason } : {}),
            ...(decision.comparison ? { comparison: decision.comparison } : {}),
            baseline, current,
          },
          commit: async () => { commits += 1; },
        };
      },
    },
  } as never;

  const runtime = buildMonitoringRuntime(deps as never, clock);
  const created = await runtime.create({
    subjects: cfg.subjects, attributes: cfg.attributes, dimensions: cfg.dimensions,
    intent: "scripted monitoring scenario",
    schedule: {
      kind: "interval", intervalMs: cfg.intervalMs, tz: "UTC", anchorAt: cfg.anchorAt,
    },
    policy: cfg.policy, baselineRefs: {},
  }, new Date(Date.parse(cfg.anchorAt) + 10 * 60_000));
  const worker = new JobWorker(ledger, runtime.handlers as never, {
    workerId: "monitor-eval-worker", leaseRenewMs: 0, idleDelayMs: 0,
  });

  const scheduleKey = `monitor:schedule:${created.state.id}:1:${created.state.nextDueAt}`;
  const runKey = `monitor:run:${created.state.id}:1:${new Date(new Date(created.state.nextDueAt).getTime()).toISOString()}:${NOW.toISOString()}`;
  let outcomes: string[] = [];
  for (const action of cfg.actions) {
    if (action === "restart" || action === "schedule") {
      await runtime.enqueueDue(NOW);
      outcomes.push(await worker.runOnce());
    }
    if (action === "duplicate") {
      ledger.enqueue("monitor.schedule", {
        monitorId: created.state.id, revision: 1, dueAt: created.state.nextDueAt,
      }, scheduleKey);
    }
    if (action === "retry") {
      const scriptKey = Object.keys(cfg.researchByFact)[0];
      if (scriptKey) cfg.researchByFact[scriptKey]!.failFirstAttempts = 1;
    }
    if (action === "fence") ledger.failNextFence(1);
    if (action === "pause" || action === "resume" || action === "cancel") {
      await runtime.transition(created.state.id, action === "resume" ? "active" : action === "pause" ? "paused" : "cancelled", NOW);
    }
    if (action === "run") {
      const payload = {
        monitorId: created.state.id, revision: 1,
        windowStart: created.state.nextDueAt, windowEnd: NOW.toISOString(),
        overdueMs: NOW.getTime() - Date.parse(created.state.nextDueAt),
        missedCadences: 0, backfillSkipped: false,
      };
      ledger.enqueue("monitor.run", payload, runKey, { maxAttempts: 3 });
      const first = await worker.runOnce();
      outcomes.push(first);
      if (cfg.actions.includes("retry") && first !== "completed") {
        outcomes.push(await worker.runOnce());
      }
      if (cfg.actions.includes("fence") && first === "stale") {
        // Simulate reclaim: the stale job is never retried under the same window.
        ledger.enqueue("monitor.run", payload, `${runKey}:reclaim`, { maxAttempts: 3 });
        outcomes.push(await worker.runOnce());
      }
      if (cfg.actions.includes("duplicate")) outcomes.push(await worker.runOnce());
    }
  }

  const runs = await runtime.history(created.state.id, 20);
  const latest = runs[0] ?? null;
  const facts = latest?.facts ?? [];
  const evidenceCompleteness = facts.length === 0 ? 0
    : facts.filter((fact) => fact.evidenceRefs.length > 0).length / facts.length;
  const jobs = ledger.jobs();
  const runJobs = jobs.filter((job) => job.kind === "monitor.run");
  const falseChange = !cfg.expectedChange && latest?.classification === "confirmed_change" ? 1 : 0;
  const falseVerifiedUnchanged = (cfg.expectedChange || facts.some((f) => f.certainty !== "established"))
    && latest?.classification === "verified_unchanged" ? 1 : 0;

  scores.record("false_change", falseChange);
  scores.record("false_verified_unchanged", falseVerifiedUnchanged);
  scores.record("monitor_evidence_completeness", evidenceCompleteness);
  scores.record("monitor_idempotency", runJobs.length <= 1 ? 1 : 0);
  scores.record("schedule_lateness", latest?.overdueMs ?? 0);
  scores.record("revalidation_success", latest && latest.classification !== "run_failed" ? 1 : 0);
  scores.record("monitor_cost", providerCalls);
  scores.record("coverage_truncation", latest?.coverage.unattemptedChecks ? 1 : 0);

  return {
    status: "ok",
    monitor: await runtime.get(created.state.id),
    runs,
    classifications: runs.map((run) => run.classification),
    factClassifications: facts.map((fact) => ({
      subjectId: fact.subjectId, attribute: fact.attribute,
      classification: fact.classification, certainty: fact.certainty,
      evidenceRefs: fact.evidenceRefs,
    })),
    coverage: latest?.coverage ?? null,
    outcomes,
    commits,
    providerCalls,
    scheduleJobs: jobs.filter((job) => job.kind === "monitor.schedule").length,
    runJobs: runJobs.length,
    idempotent: runJobs.length <= 1,
    historicalAnswer: cfg.historicalAnswer ?? null,
    falseChange,
    falseVerifiedUnchanged,
    evidenceCompleteness,
  };
};
