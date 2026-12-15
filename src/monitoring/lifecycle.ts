import { ids } from "../core/ids.js";
import { canonicalJson } from "../research/normalize.js";
import type {
  MonitorDefinition, MonitorEvent, MonitorEventKind, MonitorFactState, MonitorRevisionKind,
  MonitorSchedule, MonitorState, MonitorStatus,
} from "../contracts/schemas.js";

export type MonitorCreateInput = Omit<
  MonitorDefinition, "id" | "revision" | "kind" | "supersedes" | "createdAt"
> & { id?: string };

export type MonitorRevisePatch = Partial<Pick<
  MonitorDefinition, "subjects" | "attributes" | "dimensions" | "intent" | "schedule" | "policy" | "baselineRefs"
>>;

export interface OverduePlan {
  windowStart: string;
  windowEnd: string;
  overdueMs: number;
  missedCadences: number;
  backfillSkipped: boolean;
}

/** Deterministic per-fact key: subject × attribute × dimensions. */
export function factKey(subjectId: string, attribute: string, dimensions: Record<string, string> = {}): string {
  return `fk:${ids.sha256([subjectId, attribute, canonicalJson(dimensions)].join("|"))}`;
}

/** Idempotency keys always include monitor id, revision and execution window. */
export function monitorScheduleJobKey(monitorId: string, revision: number, windowStart: string): string {
  return `monitor:schedule:${monitorId}:${revision}:${windowStart}`;
}

export function monitorRunJobKey(monitorId: string, revision: number, windowStart: string, windowEnd: string): string {
  return `monitor:run:${monitorId}:${revision}:${windowStart}:${windowEnd}`;
}

export function monitorRunKey(monitorId: string, revision: number, windowStart: string, windowEnd: string): string {
  return `monitor-run:${monitorId}:${revision}:${windowStart}:${windowEnd}`;
}

/** Smallest scheduled instant strictly after `after`. Intervals are absolute ms. */
export function nextDue(schedule: MonitorSchedule, after: string): string {
  const anchor = Date.parse(schedule.anchorAt);
  const instant = Date.parse(after);
  if (!Number.isFinite(instant) || instant <= anchor) return schedule.anchorAt;
  const steps = Math.floor((instant - anchor) / schedule.intervalMs) + 1;
  return new Date(anchor + steps * schedule.intervalMs).toISOString();
}

/**
 * One recent overdue window only. Missed intermediate cadences are recorded;
 * they are never replayed as if continuity had been checked.
 */
export function overduePlan(state: MonitorState, schedule: MonitorSchedule, now: Date): OverduePlan | null {
  const due = Date.parse(state.nextDueAt);
  const instant = now.getTime();
  if (!Number.isFinite(due) || due > instant) return null;
  const overdueMs = Math.max(0, instant - due);
  const missedCadences = Math.floor(overdueMs / schedule.intervalMs);
  const backfillSkipped = missedCadences > 0;
  const windowStart = backfillSkipped
    ? new Date(instant - schedule.intervalMs).toISOString()
    : new Date(due).toISOString();
  return { windowStart, windowEnd: now.toISOString(), overdueMs, missedCadences, backfillSkipped };
}

/** Advance from the executed window end, not from the old due instant. */
export function advanceFrom(schedule: MonitorSchedule, plan: OverduePlan): string {
  return nextDue(schedule, plan.windowEnd);
}

export function initialFacts(definition: MonitorDefinition): MonitorFactState[] {
  const facts: MonitorFactState[] = [];
  for (const subject of definition.subjects) {
    for (const attribute of definition.attributes) {
      const key = factKey(subject.entityId, attribute, definition.dimensions);
      const refs = definition.baselineRefs[key] ?? [];
      facts.push({
        key,
        subjectId: subject.entityId,
        attribute,
        dimensions: { ...definition.dimensions },
        initialization: refs.length > 0 ? "initialized" : "not_initialized",
        baselineRefs: [...refs],
        currentRefs: [],
      });
    }
  }
  return facts;
}

export function monitorEvent(
  monitorId: string,
  revision: number,
  kind: MonitorEventKind,
  at: string,
  detail: string | null = null,
): MonitorEvent {
  return { id: `mne:${ids.uuid()}`, monitorId, revision, kind, at, detail };
}

export function createMonitor(input: MonitorCreateInput, now: Date): {
  definition: MonitorDefinition;
  state: MonitorState;
  event: MonitorEvent;
} {
  const at = now.toISOString();
  const definition: MonitorDefinition = {
    ...input,
    id: input.id ?? `mon:${ids.uuid()}`,
    revision: 1,
    kind: "created",
    supersedes: null,
    createdAt: at,
  };
  const state: MonitorState = {
    id: definition.id,
    revision: definition.revision,
    status: "active",
    nextDueAt: nextDue(definition.schedule, at),
    lastScheduledAt: null,
    lastExecutionAt: null,
    createdAt: at,
    facts: initialFacts(definition),
  };
  return { definition, state, event: monitorEvent(definition.id, 1, "created", at, "monitor created") };
}

export interface RevisionResult {
  definition: MonitorDefinition;
  state: MonitorState;
  event: MonitorEvent;
  kind: MonitorRevisionKind;
  reinitializedKeys: string[];
}

/** Append-only revision: prior definitions and run history are never rewritten. */
export function reviseMonitor(
  current: MonitorDefinition,
  state: MonitorState,
  patch: MonitorRevisePatch,
  now: Date,
): RevisionResult {
  const at = now.toISOString();
  const next: MonitorDefinition = {
    ...current,
    ...patch,
    id: current.id,
    revision: current.revision + 1,
    supersedes: current.revision,
    createdAt: at,
  };
  const scopeChanged = canonicalJson([current.subjects, current.attributes, current.dimensions])
    !== canonicalJson([next.subjects, next.attributes, next.dimensions]);
  const baselineChanged = canonicalJson(current.baselineRefs) !== canonicalJson(next.baselineRefs);
  const otherChanged = canonicalJson([current.intent, current.schedule, current.policy])
    !== canonicalJson([next.intent, next.schedule, next.policy]);
  const kind: MonitorRevisionKind = scopeChanged ? "scope"
    : baselineChanged ? "baseline_lineage"
      : otherChanged ? "schedule_policy" : "schedule_policy";

  const fresh = initialFacts(next);
  const freshByKey = new Map(fresh.map((fact) => [fact.key, fact]));
  const oldByKey = new Map(state.facts.map((fact) => [fact.key, fact]));
  const reinitializedKeys: string[] = [];
  const facts = fresh.map((fact) => {
    const old = oldByKey.get(fact.key);
    if (!old) {
      reinitializedKeys.push(fact.key);
      return fact;
    }
    const lineageChanged = canonicalJson(current.baselineRefs[fact.key] ?? [])
      !== canonicalJson(next.baselineRefs[fact.key] ?? []);
    const canInherit = kind === "baseline_lineage"
      ? !lineageChanged
      : kind === "schedule_policy"
        || (kind === "scope" && !lineageChanged
          && canonicalJson(current.policy) === canonicalJson(next.policy));
    if (!canInherit) {
      reinitializedKeys.push(fact.key);
      return freshByKey.get(fact.key)!;
    }
    return { ...old, dimensions: { ...fact.dimensions } };
  });

  const nextState: MonitorState = {
    ...state,
    revision: next.revision,
    facts,
    nextDueAt: state.status === "active" ? nextDue(next.schedule, at) : state.nextDueAt,
  };
  return {
    definition: next,
    state: nextState,
    event: monitorEvent(next.id, next.revision, "revised", at, `${kind} revision`),
    kind,
    reinitializedKeys,
  };
}

const EVENT_FOR_STATUS: Record<Exclude<MonitorStatus, "active">, MonitorEventKind> = {
  paused: "paused",
  cancelled: "cancelled",
};

/** Lifecycle transitions never rewrite a definition or its history. */
export function transitionMonitor(
  state: MonitorState,
  schedule: MonitorSchedule,
  next: MonitorStatus,
  now: Date,
): { state: MonitorState; event: MonitorEvent } {
  const allowed = (state.status === "active" && (next === "paused" || next === "cancelled"))
    || (state.status === "paused" && (next === "active" || next === "cancelled"));
  if (!allowed) throw new Error(`invalid monitor transition ${state.status} → ${next}`);
  const at = now.toISOString();
  const kind = next === "active" ? "resumed" : EVENT_FOR_STATUS[next];
  return {
    state: {
      ...state,
      status: next,
      nextDueAt: next === "active" ? nextDue(schedule, at) : state.nextDueAt,
    },
    event: monitorEvent(state.id, state.revision, kind, at, `${state.status} → ${next}`),
  };
}
