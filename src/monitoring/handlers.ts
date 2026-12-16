import { z } from "zod";
import { systemClock, type Clock } from "../core/clock.js";
import { ValidationError } from "../core/errors.js";
import type { JobHandler, PreparedJob, WorkerJob } from "../jobs/worker.js";
import type { MonitorStore, ObservationStore } from "../contracts/ports.js";
import type {
  MonitorDefinition, MonitorFactOutcome, MonitorFactState, MonitorRun,
} from "../contracts/schemas.js";
import { MonitorRunSchema } from "../contracts/schemas.js";
import { freshEnough, type FreshnessPolicy } from "../research/verdict.js";
import type { PreparedResearch, ResearchService } from "../research/service.js";
import type { EntityResolutionService } from "../resolution/service.js";
import {
  advanceFrom, monitorEvent, monitorRunJobKey, monitorRunKey, monitorScheduleJobKey,
  overduePlan,
} from "./lifecycle.js";

export interface MonitorLedger<TX extends object> {
  enqueue(
    kind: string, payload: unknown, idempotencyKey: string,
    opts?: { maxAttempts?: number; nextRunAt?: Date },
  ): string | Promise<string>;
  enqueueInTx(
    tx: TX, kind: string, payload: unknown, idempotencyKey: string,
    opts?: { maxAttempts?: number; nextRunAt?: Date },
  ): Promise<string>;
}

export interface MonitorHandlerDeps<TX extends object> {
  monitors: MonitorStore<TX>;
  research: ResearchService<TX>;
  observations: ObservationStore<TX>;
  resolution: EntityResolutionService<TX>;
  ledger: MonitorLedger<TX>;
  clock?: Clock;
  maxChecks?: number;
}

const SchedulePayload = z.object({
  monitorId: z.string().min(1),
  revision: z.number().int().positive(),
  dueAt: z.string().datetime({ offset: false }),
});
const RunPayload = z.object({
  monitorId: z.string().min(1),
  revision: z.number().int().positive(),
  windowStart: z.string().datetime({ offset: false }),
  windowEnd: z.string().datetime({ offset: false }),
  overdueMs: z.number().int().nonnegative(),
  missedCadences: z.number().int().nonnegative(),
  backfillSkipped: z.boolean(),
});

function parse<T extends z.ZodTypeAny>(schema: T, job: WorkerJob): z.infer<T> {
  let raw: unknown;
  try { raw = JSON.parse(job.payloadJson); } catch { throw new ValidationError("monitor job payload is not valid JSON"); }
  const result = schema.safeParse(raw);
  if (!result.success) throw new ValidationError("monitor job payload is invalid", result.error.issues);
  return result.data;
}

const asPolicy = (definition: MonitorDefinition): FreshnessPolicy => ({
  version: definition.policy.version,
  freshnessWindowDays: definition.policy.freshnessWindowDays,
  authoritativeSourceIds: definition.policy.authoritativeSourceIds,
});

/** kind="monitor.schedule": scan one due monitor and enqueue its run in the same fence. */
export class MonitorScheduleHandler<TX extends object> implements JobHandler<TX> {
  readonly kind = "monitor.schedule";

  constructor(private readonly deps: MonitorHandlerDeps<TX>) {}

  async prepare(job: WorkerJob): Promise<PreparedJob<TX>> {
    const payload = parse(SchedulePayload, job);
    const now = this.deps.clock ?? systemClock;
    const state = await this.deps.monitors.byId(payload.monitorId);
    if (!state || state.status !== "active" || state.revision !== payload.revision
      || state.nextDueAt !== payload.dueAt) {
      return { summary: "monitor is no longer due at this revision", commit: async () => {} };
    }
    const definition = await this.deps.monitors.revision(state.id, state.revision);
    if (!definition) throw new ValidationError(`monitor revision ${state.id}:${state.revision} is missing`);
    const plan = overduePlan(state, definition.schedule, now.now());
    if (!plan) return { summary: "monitor is not due", commit: async () => {} };
    const nextDueAt = advanceFrom(definition.schedule, plan);
    const runPayload = {
      monitorId: state.id, revision: state.revision, ...plan,
    };
    return {
      summary: `monitor ${state.id} scheduled for ${plan.windowEnd}`,
      commit: async (tx) => {
        await this.deps.monitors.advanceSchedule(
          tx, state.id, state.revision, state.nextDueAt, nextDueAt,
          monitorEvent(state.id, state.revision, "schedule_advanced", plan.windowEnd, `window ${plan.windowEnd}`),
        );
        const immediate = new Date(now.now().getTime() - 5_000);
        await this.deps.ledger.enqueueInTx(
          tx, "monitor.run", runPayload,
          monitorRunJobKey(state.id, state.revision, plan.windowStart, plan.windowEnd),
          { nextRunAt: immediate },
        );
        await this.deps.ledger.enqueueInTx(
          tx, "monitor.schedule",
          { monitorId: state.id, revision: state.revision, dueAt: nextDueAt },
          monitorScheduleJobKey(state.id, state.revision, nextDueAt),
          { nextRunAt: new Date(nextDueAt) },
        );
      },
    };
  }
}

interface FactPreparation<TX extends object> {
  fact: MonitorFactState;
  prepared?: PreparedResearch<TX>;
  outcome: MonitorFactOutcome;
}

type FactFields = Omit<MonitorFactOutcome, "key" | "subjectId" | "attribute" | "dimensions">;

/** kind="monitor.run": revalidate one bounded window using the existing research service. */
export class MonitorRunHandler<TX extends object> implements JobHandler<TX> {
  readonly kind = "monitor.run";

  constructor(private readonly deps: MonitorHandlerDeps<TX>) {}

  async prepare(job: WorkerJob): Promise<PreparedJob<TX>> {
    const payload = parse(RunPayload, job);
    const now = this.deps.clock ?? systemClock;
    const state = await this.deps.monitors.byId(payload.monitorId);
    if (!state || !(await this.runnable(state.id, state.revision, payload.revision))) {
      return { summary: "monitor is paused, cancelled or revised", commit: async () => {} };
    }
    const definition = await this.deps.monitors.revision(state.id, state.revision);
    if (!definition) throw new ValidationError(`monitor revision ${state.id}:${state.revision} is missing`);
    // Re-read immediately before any provider work: a queued run can become
    // paused between the first read and the start of research.
    if (!(await this.runnable(state.id, state.revision, payload.revision))) {
      return { summary: "monitor paused before research", commit: async () => {} };
    }

    const envelope = MonitorRunSchema.parse({
      key: monitorRunKey(state.id, state.revision, payload.windowStart, payload.windowEnd),
      id: `mnr:${idsShort(state.id, state.revision, payload.windowEnd)}`,
      monitorId: state.id, revision: state.revision,
      windowStart: payload.windowStart, windowEnd: payload.windowEnd, jobId: job.id,
      classification: "no_change_found", verdict: null, reason: null,
      certainty: "established", uncertaintyReasons: [], facts: [], conflicts: [],
      coverage: {
        requiredChecks: state.facts.length,
        attemptedChecks: 0, precheckFailedChecks: 0, executedChecks: 0,
        evidenceEstablishedChecks: 0, unattemptedChecks: state.facts.length,
        truncated: false, skipped: state.facts.map((fact) => ({
          key: fact.key, subjectId: fact.subjectId,
          attribute: fact.attribute, dimensions: fact.dimensions,
        })),
      },
      overdueMs: payload.overdueMs, missedCadences: payload.missedCadences,
      backfillSkipped: payload.backfillSkipped, failure: null,
      startedAt: payload.windowStart, completedAt: now.now().toISOString(),
      createdAt: now.now().toISOString(),
    });

    const maxChecks = this.deps.maxChecks ?? 12;
    const preparations: FactPreparation<TX>[] = [];
    const attemptedKeys = new Set<string>();
    const precheckKeys = new Set<string>();
    let executedChecks = 0;
    for (const fact of state.facts) {
      if (attemptedKeys.size >= maxChecks) break;
      if (!(await this.runnable(state.id, state.revision, payload.revision))) {
        return { summary: "monitor paused during research", commit: async () => {} };
      }
      const subject = definition.subjects.find((s) => s.entityId === fact.subjectId);
      const decision = subject
        ? await this.deps.resolution.resolve({ mention: { name: subject.canonicalName } })
        : null;
      if (!subject || decision?.outcome !== "matched") {
        precheckKeys.add(fact.key);
        preparations.push({
          fact,
          outcome: this.outcome(fact, {
            classification: "no_change_found", verdict: "insufficient_evidence",
            reason: "entity_resolution_failed", certainty: "uncertain",
            uncertaintyReasons: ["entity_resolution_failed"],
            baselineRefs: fact.baselineRefs, currentRefs: [], evidenceRefs: fact.baselineRefs,
          }),
        });
        continue;
      }

      const baseline = await this.resolveBaseline(fact);
      if (fact.baselineRefs.length > 0 && !baseline) {
        precheckKeys.add(fact.key);
        preparations.push({
          fact,
          outcome: this.outcome(fact, {
            classification: "not_initialized", verdict: "insufficient_evidence",
            reason: "no_baseline", certainty: "uncertain",
            uncertaintyReasons: ["baseline_refs_missing"],
            baselineRefs: [], currentRefs: [], evidenceRefs: [],
          }),
        });
        continue;
      }
      attemptedKeys.add(fact.key);
      try {
        const prepared = await this.deps.research.prepare({
          entity: { id: subject.entityId, name: subject.canonicalName, type: subject.type },
          attribute: fact.attribute,
          dimensions: fact.dimensions,
          ...(baseline ? { baseline } : {}),
          jobId: `${job.id}:${fact.key}`,
        });
        executedChecks += 1;
        preparations.push({
          fact, prepared,
          outcome: this.outcome(fact, this.classify(prepared, definition, fact)),
        });
      } catch (err) {
        if (err instanceof ValidationError) {
          preparations.push({
            fact,
            outcome: this.outcome(fact, {
              classification: "no_change_found", verdict: "insufficient_evidence",
              reason: "attribute_not_extracted", certainty: "uncertain",
              uncertaintyReasons: [err.message],
              baselineRefs: fact.baselineRefs, currentRefs: [], evidenceRefs: fact.baselineRefs,
            }),
          });
          continue;
        }
        throw err; // retryable failures stay in the job ledger
      }
    }

    for (const fact of state.facts) {
      if (attemptedKeys.has(fact.key) || precheckKeys.has(fact.key)
        || preparations.some((p) => p.fact.key === fact.key)) continue;
      preparations.push({
        fact,
        outcome: this.outcome(fact, {
          classification: "no_change_found", verdict: "insufficient_evidence",
          reason: "coverage_truncated", certainty: "uncertain",
          uncertaintyReasons: ["coverage_truncated"],
          baselineRefs: fact.baselineRefs, currentRefs: [], evidenceRefs: fact.baselineRefs,
        }),
      });
    }

    envelope.facts = preparations.map((entry) => entry.outcome);
    const unattempted = state.facts.filter((fact) =>
      !attemptedKeys.has(fact.key) && !precheckKeys.has(fact.key));
    envelope.coverage = {
      requiredChecks: state.facts.length,
      attemptedChecks: attemptedKeys.size,
      precheckFailedChecks: precheckKeys.size,
      executedChecks,
      evidenceEstablishedChecks: envelope.facts.filter((fact) =>
        fact.classification === "baseline_established" || fact.currentRefs.length > 0).length,
      unattemptedChecks: unattempted.length,
      truncated: unattempted.length > 0,
      skipped: unattempted.map((fact) => ({
        key: fact.key, subjectId: fact.subjectId,
        attribute: fact.attribute, dimensions: fact.dimensions,
      })),
    };
    envelope.verdict = envelope.facts.some((f) => f.classification === "confirmed_change") ? "changed"
      : envelope.facts.every((f) => f.classification === "verified_unchanged") ? "verified_unchanged"
        : null;
    envelope.classification = envelope.coverage.truncated ? "no_change_found"
      : envelope.facts.some((f) => f.classification === "confirmed_change") ? "confirmed_change"
        : envelope.facts.every((f) => f.classification === "verified_unchanged") ? "verified_unchanged"
          : envelope.facts.every((f) => f.classification === "baseline_established") ? "baseline_established"
            : "no_change_found";
    envelope.certainty = envelope.facts.every((f) => f.certainty === "established")
      ? "established" : "uncertain";
    envelope.uncertaintyReasons = [...new Set(envelope.facts.flatMap((f) => f.uncertaintyReasons))];
    envelope.conflicts = [
      ...new Set(preparations.flatMap((entry) =>
        entry.prepared?.outcome.run.attempts
          .map((attempt) => attempt.conflictWith)
          .filter((id): id is string => Boolean(id)) ?? [])),
    ];

    return {
      summary: `monitor ${state.id} revalidated ${executedChecks}/${state.facts.length} facts`,
      commit: async (tx) => {
        if (!(await this.deps.monitors.isRunnableInTx(tx, state.id, state.revision))) return;
        for (const entry of preparations) {
          await entry.prepared?.commit(tx);
        }
        await this.deps.monitors.insertRun(tx, envelope);
      },
    };
  }

  async onTerminalFailure(job: WorkerJob, error: string, tx: TX): Promise<void> {
    const payload = parse(RunPayload, job);
    const state = await this.deps.monitors.byId(payload.monitorId);
    const at = (this.deps.clock ?? systemClock).now().toISOString();
    const run: MonitorRun = MonitorRunSchema.parse({
      key: monitorRunKey(payload.monitorId, payload.revision, payload.windowStart, payload.windowEnd),
      id: `mnr:${idsShort(payload.monitorId, payload.revision, payload.windowEnd)}`,
      monitorId: payload.monitorId, revision: payload.revision,
      windowStart: payload.windowStart, windowEnd: payload.windowEnd, jobId: job.id,
      classification: "run_failed", verdict: null, reason: null,
      certainty: "unknown", uncertaintyReasons: ["terminal_job_failure"],
      facts: [], conflicts: [],
      coverage: {
        requiredChecks: state?.facts.length ?? 0, attemptedChecks: 0, precheckFailedChecks: 0,
        executedChecks: 0, evidenceEstablishedChecks: 0, unattemptedChecks: state?.facts.length ?? 0,
        truncated: false,
        skipped: (state?.facts ?? []).map((fact) => ({
          key: fact.key, subjectId: fact.subjectId,
          attribute: fact.attribute, dimensions: fact.dimensions,
        })),
      },
      overdueMs: payload.overdueMs, missedCadences: payload.missedCadences,
      backfillSkipped: payload.backfillSkipped,
      failure: { code: "terminal_job_failure", message: error, failedAt: at },
      startedAt: payload.windowStart, completedAt: at, createdAt: at,
    });
    await this.deps.monitors.insertRun(tx, run);
  }

  private async runnable(monitorId: string, revision: number, expectedRevision: number): Promise<boolean> {
    if (revision !== expectedRevision) return false;
    const current = await this.deps.monitors.byId(monitorId);
    return Boolean(current && current.status === "active" && current.revision === revision);
  }

  private async resolveBaseline(fact: MonitorFactState) {
    for (const ref of fact.baselineRefs) {
      const observation = await this.deps.observations.byId(ref);
      if (observation) return observation;
    }
    return null;
  }

  private classify(
    prepared: PreparedResearch<TX>,
    definition: MonitorDefinition,
    fact: MonitorFactState,
  ): FactFields {
    const { outcome } = prepared;
    const current = outcome.current;
    const baseline = outcome.baseline;
    const policy = asPolicy(definition);
    const okAttempts = outcome.run.attempts.filter((a) => a.outcome === "ok");
    const authoritative = Boolean(current && okAttempts.some((a) =>
      a.observationId === current.id && a.attributeExtracted === true
      && a.dimsComparable !== false
      && policy.authoritativeSourceIds.includes(a.sourceId ?? "")));
    const fresh = Boolean(current
      && freshEnough(current, fact.attribute, policy, new Date(outcome.run.completedAt ?? outcome.run.startedAt)));
    const conflicted = outcome.run.attempts.some((a) => Boolean(a.conflictWith));
    const evidenceRefs = [
      ...fact.baselineRefs,
      ...okAttempts.flatMap((a) => [a.observationId, a.captureId].filter((v): v is string => Boolean(v))),
      ...(baseline ? [baseline.id] : []),
      ...(current ? [current.id] : []),
    ];
    const refs = [...new Set(evidenceRefs)];
    const base = {
      verdict: outcome.verdict, reason: outcome.reason ?? null,
      comparison: outcome.comparison ?? null,
      baselineRefs: baseline ? [...new Set([...fact.baselineRefs, baseline.id])] : fact.baselineRefs,
      currentRefs: current ? [current.id] : [],
      evidenceRefs: refs, researchRunId: outcome.run.id,
    };

    if (!baseline && current) {
      return {
        ...base,
        initialization: "baseline_established",
        classification: authoritative && fresh && !conflicted
          ? "baseline_established" : "not_initialized",
        certainty: authoritative && fresh && !conflicted ? "established" : "uncertain",
        uncertaintyReasons: authoritative && fresh && !conflicted ? [] : ["baseline_not_eligible"],
      };
    }
    if (outcome.verdict === "changed" && authoritative && fresh && !conflicted) {
      return { ...base, initialization: "initialized", classification: "confirmed_change", certainty: "established", uncertaintyReasons: [] };
    }
    if (outcome.verdict === "verified_unchanged" && authoritative && fresh && !conflicted) {
      const sourceChanged = Boolean(baseline && current && baseline.sourceId !== current.sourceId);
      return {
        ...base,
        initialization: "initialized",
        classification: sourceChanged ? "formatting_or_source_change" : "verified_unchanged",
        certainty: sourceChanged ? "uncertain" : "established",
        uncertaintyReasons: sourceChanged ? ["source_change_without_fact_change"] : [],
      };
    }
    return {
      ...base,
      initialization: fact.initialization === "not_initialized" ? "not_initialized" : "initialized",
      classification: outcome.verdict === "insufficient_evidence" ? "not_initialized" : "no_change_found",
      certainty: "uncertain",
      uncertaintyReasons: [outcome.reason ?? "research_not_established"],
    };
  }

  private outcome(
    fact: MonitorFactState,
    fields: Partial<FactFields> & Pick<FactFields, "classification" | "certainty">,
  ): MonitorFactOutcome {
    return {
      key: fact.key, subjectId: fact.subjectId, attribute: fact.attribute,
      dimensions: fact.dimensions,
      verdict: null, reason: null, comparison: null,
      initialization: fact.initialization,
      baselineRefs: fact.baselineRefs, currentRefs: [], evidenceRefs: fact.baselineRefs,
      researchRunId: null, uncertaintyReasons: [],
      ...fields,
    };
  }
}

const idsShort = (monitorId: string, revision: number, windowEnd: string): string =>
  `${monitorId}:${revision}:${windowEnd}`.replace(/[^a-zA-Z0-9:_-]/g, "_");
