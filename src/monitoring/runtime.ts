import { systemClock, type Clock } from "../core/clock.js";
import { NotFoundError } from "../core/errors.js";
import { canonicalJson } from "../research/normalize.js";
import type { JobHandler } from "../jobs/worker.js";
import type { MonitorEvidenceInput, MonitorStore } from "../contracts/ports.js";
import type {
  MonitorDefinition, MonitorFreshness, MonitorRun, MonitorState, MonitorStatus,
} from "../contracts/schemas.js";
import {
  MonitorFreshnessSchema,
} from "../contracts/schemas.js";
import type { MonitorScheduleHandler, MonitorHandlerDeps, MonitorRunHandler } from "./handlers.js";
import { MonitorRunHandler as RunHandler, MonitorScheduleHandler as ScheduleHandler } from "./handlers.js";
import {
  createMonitor, monitorScheduleJobKey, reviseMonitor, transitionMonitor,
  type MonitorCreateInput, type MonitorRevisePatch,
} from "./lifecycle.js";

export interface MonitorFreshnessQuery {
  monitorId?: string;
  subjectId: string;
  attribute: string;
  dimensions?: Record<string, string>;
}

export interface MonitoringRuntime<TX extends object> {
  monitors: MonitorStore<TX>;
  handlers: JobHandler<TX>[];
  /** Idempotent durable due scan: enqueue a wake-up per due monitor revision/window. */
  enqueueDue(now?: Date, limit?: number): Promise<number>;
  create(input: MonitorCreateInput, now?: Date): Promise<{ definition: MonitorDefinition; state: MonitorState }>;
  get(id: string): Promise<MonitorState | null>;
  list(status?: MonitorStatus): Promise<MonitorState[]>;
  revise(id: string, patch: MonitorRevisePatch, now?: Date): Promise<{ definition: MonitorDefinition; state: MonitorState }>;
  transition(id: string, next: MonitorStatus, now?: Date): Promise<MonitorState>;
  latest(id: string): Promise<MonitorRun | null>;
  history(id: string, limit?: number): Promise<MonitorRun[]>;
  changes(id: string, limit?: number): Promise<MonitorRun[]>;
  freshness(query: MonitorFreshnessQuery): Promise<MonitorFreshness | null>;
  /** Question-scoped monitor evidence only; never every monitor. */
  monitorEvidence(question: string, limit?: number): Promise<MonitorEvidenceInput>;
}

const ATTRIBUTE_TOKENS: Record<string, string[]> = {
  "pricing.amount": ["pricing", "price", "prices", "cost", "costs"],
  "software.version": ["version", "versions", "release", "releases", "shipped"],
  "hosting.cost": ["hosting", "host", "cost", "costs"],
  "feature.availability": ["feature", "features", "available", "availability"],
};

const questionMentions = (question: string, name: string, attribute: string): boolean => {
  const q = question.toLowerCase();
  const subjectHit = q.includes(name.toLowerCase()) || q.includes(name.toLowerCase().split(" ")[0] ?? "");
  const tokens = ATTRIBUTE_TOKENS[attribute] ?? [attribute];
  return subjectHit && tokens.some((token) => q.includes(token));
};

/** Wiring and lifecycle queries — no timer and no scheduler state outside ledger/store. */
export function buildMonitoringRuntime<TX extends object>(
  deps: MonitorHandlerDeps<TX>,
  clock: Clock = systemClock,
): MonitoringRuntime<TX> {
  const scheduleHandler: MonitorScheduleHandler<TX> = new ScheduleHandler(deps);
  const runHandler: MonitorRunHandler<TX> = new RunHandler(deps);
  const monitors = deps.monitors;

  const stateOrThrow = async (id: string): Promise<MonitorState> => {
    const state = await monitors.byId(id);
    if (!state) throw new NotFoundError(`monitor ${id} not found`);
    return state;
  };
  const definitionOrThrow = async (id: string, revision: number): Promise<MonitorDefinition> => {
    const definition = await monitors.revision(id, revision);
    if (!definition) throw new NotFoundError(`monitor revision ${id}:${revision} not found`);
    return definition;
  };
  /** The first wake-up is a durable output of the lifecycle write, not a timer. */
  const enqueueInitialSchedule = (tx: TX, state: MonitorState) =>
    deps.ledger.enqueueInTx(
      tx,
      "monitor.schedule",
      { monitorId: state.id, revision: state.revision, dueAt: state.nextDueAt },
      monitorScheduleJobKey(state.id, state.revision, state.nextDueAt),
      { nextRunAt: new Date(state.nextDueAt) },
    );

  return {
    monitors,
    handlers: [scheduleHandler, runHandler],
    async enqueueDue(now = clock.now(), limit = 100) {
      const due = await monitors.due(now, limit);
      for (const state of due) {
        await deps.ledger.enqueue(
          "monitor.schedule",
          { monitorId: state.id, revision: state.revision, dueAt: state.nextDueAt },
          monitorScheduleJobKey(state.id, state.revision, state.nextDueAt),
          { nextRunAt: new Date(now.getTime() - 5_000) },
        );
      }
      return due.length;
    },
    async create(input, now = clock.now()) {
      const created = createMonitor(input, now);
      await monitors.withTransaction(async (tx) => {
        await monitors.create(tx, created.definition, created.state, created.event);
        await enqueueInitialSchedule(tx, created.state);
      });
      return { definition: created.definition, state: created.state };
    },
    get: (id) => monitors.byId(id),
    list: (status) => monitors.list(status),
    async revise(id, patch, now = clock.now()) {
      const state = await stateOrThrow(id);
      const definition = await definitionOrThrow(id, state.revision);
      const revised = reviseMonitor(definition, state, patch, now);
      await monitors.withTransaction(async (tx) => {
        await monitors.revise(tx, revised.definition, revised.state, revised.event);
        if (revised.state.status === "active") await enqueueInitialSchedule(tx, revised.state);
      });
      return { definition: revised.definition, state: revised.state };
    },
    async transition(id, next, now = clock.now()) {
      const state = await stateOrThrow(id);
      const definition = await definitionOrThrow(id, state.revision);
      const result = transitionMonitor(state, definition.schedule, next, now);
      await monitors.withTransaction(async (tx) => {
        await monitors.transition(tx, id, state.status, result.state, result.event);
        if (next === "active") await enqueueInitialSchedule(tx, result.state);
      });
      return result.state;
    },
    latest: (id) => monitors.latestRun(id),
    history: (id, limit = 50) => monitors.history(id, limit),
    async changes(id, limit = 50) {
      return (await monitors.history(id, limit)).filter((run) => run.classification === "confirmed_change");
    },
    async freshness(query) {
      const states = query.monitorId
        ? [await stateOrThrow(query.monitorId)]
        : await monitors.list();
      for (const state of states) {
        if (state.status === "cancelled") continue;
        const definition = await monitors.revision(state.id, state.revision);
        if (!definition) continue;
        const matchingFact = state.facts.find((fact) =>
          fact.subjectId === query.subjectId && fact.attribute === query.attribute
          && canonicalJson(fact.dimensions) === canonicalJson(query.dimensions ?? {}));
        if (!matchingFact) continue;
        const run = await monitors.latestRun(state.id);
        if (!run) continue;
        const outcome = run.facts.find((fact) => fact.key === matchingFact.key);
        if (!outcome) continue;
        return MonitorFreshnessSchema.parse({
          monitorId: state.id, subjectId: matchingFact.subjectId, attribute: matchingFact.attribute,
          dimensions: matchingFact.dimensions, policyVersion: definition.policy.version,
          lastCheckedAt: run.completedAt, classification: outcome.classification,
          certainty: outcome.certainty, evidenceRefs: outcome.evidenceRefs,
          priorRefs: outcome.baselineRefs, reasons: outcome.uncertaintyReasons,
        });
      }
      return null;
    },
    async monitorEvidence(question, limit = 8) {
      const facts: MonitorEvidenceInput["facts"] = [];
      for (const state of await monitors.list()) {
        if (facts.length >= limit) break;
        const definition = await monitors.revision(state.id, state.revision);
        if (!definition) continue;
        const relevant = definition.subjects.some((subject) =>
          state.facts.some((fact) => fact.subjectId === subject.entityId
            && questionMentions(question, subject.canonicalName, fact.attribute)));
        if (!relevant) continue;
        const run = await monitors.latestRun(state.id);
        if (!run) continue;
        for (const outcome of run.facts) {
          if (facts.length >= limit) break;
          if (!definition.subjects.some((subject) =>
            subject.entityId === outcome.subjectId
            && questionMentions(question, subject.canonicalName, outcome.attribute))) continue;
          facts.push({
            monitorId: state.id, subjectId: outcome.subjectId, attribute: outcome.attribute,
            dimensions: outcome.dimensions, classification: outcome.classification,
            verdict: outcome.verdict, reason: outcome.reason, certainty: outcome.certainty,
            uncertaintyReasons: outcome.uncertaintyReasons, evidenceRefs: outcome.evidenceRefs,
            priorRefs: outcome.baselineRefs, policyVersion: definition.policy.version,
            checkedAt: run.completedAt,
          });
        }
      }
      return { facts };
    },
  };
}
