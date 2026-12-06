import { ConflictError, NotFoundError, ValidationError } from "../core/errors.js";
import type { ObservationStore, ResearchOutcome } from "../contracts/ports.js";
import type { Capture, Observation } from "../contracts/schemas.js";
import { canSupersede } from "../research/lineage.js";
import { isMemoryTransaction, type Snapshottable } from "./memoryTransaction.js";

interface ObservationState {
  byId: Map<string, Observation>;
  byKey: Map<string, Observation>;
  subjectByObservation: Map<string, string>;
  captures: Map<string, Capture>;
  captureToObservation: Map<string, string>;
  superseded: { from: string; to: string; detectedAt: string; researchRunId: string; reason: string }[];
  conflicts: { from: string; to: string }[];
  runs: Map<string, ResearchOutcome>;
}

/** Offline twin of the append-only research store, with fence staging. */
export class InMemoryObservationStore implements ObservationStore<object>, Snapshottable {
  private readonly stateValue: ObservationState = {
    byId: new Map(), byKey: new Map(), subjectByObservation: new Map(),
    captures: new Map(), captureToObservation: new Map(),
    superseded: [], conflicts: [], runs: new Map(),
  };

  private state(tx: object): ObservationState {
    return isMemoryTransaction(tx) ? tx.workingCopy<ObservationState>(this) : this.stateValue;
  }

  snapshot(): ObservationState {
    const cloneMap = <K, V>(map: Map<K, V>): Map<K, V> =>
      new Map([...map].map(([k, v]) => [k, structuredClone(v)] as [K, V]));
    return {
      byId: cloneMap(this.stateValue.byId),
      byKey: cloneMap(this.stateValue.byKey),
      subjectByObservation: cloneMap(this.stateValue.subjectByObservation),
      captures: cloneMap(this.stateValue.captures),
      captureToObservation: cloneMap(this.stateValue.captureToObservation),
      superseded: this.stateValue.superseded.map((e) => ({ ...e })),
      conflicts: this.stateValue.conflicts.map((e) => ({ ...e })),
      runs: cloneMap(this.stateValue.runs),
    };
  }

  restore(snapshot: unknown): void {
    const next = snapshot as ObservationState;
    const replace = <K, V>(target: Map<K, V>, source: Map<K, V>): void => {
      target.clear();
      for (const [k, v] of source) target.set(k, v);
    };
    replace(this.stateValue.byId, next.byId);
    replace(this.stateValue.byKey, next.byKey);
    replace(this.stateValue.subjectByObservation, next.subjectByObservation);
    replace(this.stateValue.captures, next.captures);
    replace(this.stateValue.captureToObservation, next.captureToObservation);
    this.stateValue.superseded.length = 0;
    this.stateValue.superseded.push(...next.superseded.map((e) => ({ ...e })));
    this.stateValue.conflicts.length = 0;
    this.stateValue.conflicts.push(...next.conflicts.map((e) => ({ ...e })));
    replace(this.stateValue.runs, next.runs);
  }

  async byId(id: string): Promise<Observation | null> {
    const found = this.stateValue.byId.get(id);
    return found ? structuredClone(found) : null;
  }

  async byObsKey(obsKey: string): Promise<Observation | null> {
    const found = this.stateValue.byKey.get(obsKey);
    return found ? structuredClone(found) : null;
  }

  async latestFor(subjectId: string, attribute: string, dimensions?: Record<string, string>): Promise<Observation | null> {
    const rows = [...this.stateValue.byId.values()]
      .filter((o) => this.stateValue.subjectByObservation.get(o.id) === subjectId)
      .filter((o) => o.attribute === attribute)
      .filter((o) => !dimensions || Object.entries(dimensions).every(([k, v]) => o.dimensions[k] === v))
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt) || b.id.localeCompare(a.id));
    return rows[0] ? structuredClone(rows[0]) : null;
  }

  async history(subjectId: string, attribute: string): Promise<Observation[]> {
    return [...this.stateValue.byId.values()]
      .filter((o) => this.stateValue.subjectByObservation.get(o.id) === subjectId)
      .filter((o) => o.attribute === attribute)
      .sort((a, b) => (a.sourceEffectiveAt ?? a.recordedAt).localeCompare(b.sourceEffectiveAt ?? b.recordedAt))
      .map((o) => structuredClone(o));
  }

  async capturesFor(observationId: string): Promise<Capture[]> {
    return [...this.stateValue.captureToObservation.entries()]
      .filter(([, id]) => id === observationId)
      .map(([captureId]) => this.stateValue.captures.get(captureId)!)
      .filter(Boolean)
      .map((c) => structuredClone(c));
  }

  async insertObservation(
    tx: object,
    observation: Observation,
    subjectId: string,
    options: {
      supersededBy?: { previousId: string; detectedAt: Date; researchRunId: string; reason: string };
      conflictsWith?: string[];
      captureId?: string;
    } = {},
  ): Promise<Observation> {
    const state = this.state(tx);
    const existing = state.byKey.get(observation.obsKey);
    if (existing) {
      state.subjectByObservation.set(existing.id, subjectId);
      if (options.captureId) state.captureToObservation.set(options.captureId, existing.id);
      return structuredClone(existing);
    }
    if (options.supersededBy) {
      const previous = state.byId.get(options.supersededBy.previousId);
      if (!previous) throw new NotFoundError("superseded observation does not exist");
      if (!canSupersede({ previous, successor: observation })) {
        throw new ValidationError("supersession requires same lineage, a genuine replacement and a non-older source date");
      }
      state.superseded.push({
        from: previous.id, to: observation.id,
        detectedAt: options.supersededBy.detectedAt.toISOString(),
        researchRunId: options.supersededBy.researchRunId,
        reason: options.supersededBy.reason,
      });
    }
    if (options.captureId) state.captureToObservation.set(options.captureId, observation.id);
    for (const otherId of options.conflictsWith ?? []) {
      if (!state.byId.has(otherId)) throw new NotFoundError(`conflicting observation ${otherId} does not exist`);
      state.conflicts.push({ from: observation.id, to: otherId });
    }
    state.byId.set(observation.id, structuredClone(observation));
    state.subjectByObservation.set(observation.id, subjectId);
    state.byKey.set(observation.obsKey, structuredClone(observation));
    return structuredClone(observation);
  }

  async recordCapture(tx: object, capture: Capture, observedObservationId?: string): Promise<void> {
    const state = this.state(tx);
    const prior = state.captures.get(capture.id);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(capture)) {
        throw new ConflictError(`capture ${capture.id} already exists with different content`);
      }
      return;
    }
    if (capture.outcome !== "ok" && observedObservationId) {
      throw new ValidationError("a failed fetch cannot observe an observation");
    }
    if (observedObservationId && !state.byId.has(observedObservationId)) {
      throw new NotFoundError(`observed observation ${observedObservationId} does not exist`);
    }
    state.captures.set(capture.id, structuredClone(capture));
    if (observedObservationId) state.captureToObservation.set(capture.id, observedObservationId);
  }

  async recordRun(tx: object, outcome: ResearchOutcome): Promise<void> {
    const state = this.state(tx);
    const prior = state.runs.get(outcome.run.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(outcome)) {
      throw new ConflictError(`research run ${outcome.run.id} already exists with different content`);
    }
    state.runs.set(outcome.run.id, structuredClone(outcome));
  }

  supersessionEdges(): readonly { from: string; to: string; reason: string }[] {
    return this.stateValue.superseded.map((e) => ({ ...e }));
  }

  conflictEdges(): readonly { from: string; to: string }[] {
    return this.stateValue.conflicts.map((e) => ({ ...e }));
  }

  run(id: string): ResearchOutcome | null {
    const found = this.stateValue.runs.get(id);
    return found ? structuredClone(found) : null;
  }
}
