import { ConflictError } from "../core/errors.js";
import type { MonitorStore } from "../contracts/ports.js";
import type {
  MonitorDefinition, MonitorEvent, MonitorRun, MonitorState, MonitorStatus,
} from "../contracts/schemas.js";
import { isMemoryTransaction, MemoryTransaction, type Snapshottable } from "./memoryTransaction.js";

interface MonitorData {
  definitions: Map<string, MonitorDefinition>;
  states: Map<string, MonitorState>;
  events: Map<string, MonitorEvent>;
  runs: Map<string, MonitorRun>;
}

const definitionKey = (id: string, revision: number) => `${id}:${revision}`;
const clone = <T>(value: T): T => structuredClone(value);

/** Offline twin of the append-only monitor store with fence staging. */
export class InMemoryMonitorStore implements MonitorStore<object>, Snapshottable {
  private readonly data: MonitorData = {
    definitions: new Map(),
    states: new Map(),
    events: new Map(),
    runs: new Map(),
  };

  private state(tx: object): MonitorData {
    return isMemoryTransaction(tx) ? tx.workingCopy<MonitorData>(this) : this.data;
  }

  snapshot(): MonitorData {
    return {
      definitions: new Map([...this.data.definitions].map(([k, v]) => [k, clone(v)])),
      states: new Map([...this.data.states].map(([k, v]) => [k, clone(v)])),
      events: new Map([...this.data.events].map(([k, v]) => [k, clone(v)])),
      runs: new Map([...this.data.runs].map(([k, v]) => [k, clone(v)])),
    };
  }

  restore(snapshot: unknown): void {
    const next = snapshot as MonitorData;
    this.data.definitions.clear();
    this.data.states.clear();
    this.data.events.clear();
    this.data.runs.clear();
    for (const [k, v] of next.definitions) this.data.definitions.set(k, clone(v));
    for (const [k, v] of next.states) this.data.states.set(k, clone(v));
    for (const [k, v] of next.events) this.data.events.set(k, clone(v));
    for (const [k, v] of next.runs) this.data.runs.set(k, clone(v));
  }

  async withTransaction<T>(work: (tx: object) => Promise<T>): Promise<T> {
    const tx = new MemoryTransaction();
    try {
      const result = await work(tx);
      tx.commit();
      return result;
    } catch (err) {
      tx.rollback();
      throw err;
    }
  }

  async isRunnableInTx(tx: object, id: string, revision: number): Promise<boolean> {
    const state = this.state(tx).states.get(id);
    return Boolean(state && state.status === "active" && state.revision === revision);
  }

  async byId(id: string): Promise<MonitorState | null> {
    const found = this.data.states.get(id);
    return found ? clone(found) : null;
  }

  async revision(id: string, revision: number): Promise<MonitorDefinition | null> {
    const found = this.data.definitions.get(definitionKey(id, revision));
    return found ? clone(found) : null;
  }

  async list(status?: MonitorStatus): Promise<MonitorState[]> {
    return [...this.data.states.values()]
      .filter((state) => !status || state.status === status)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(clone);
  }

  async due(now: Date, limit: number): Promise<MonitorState[]> {
    return [...this.data.states.values()]
      .filter((state) => state.status === "active")
      .filter((state) => Date.parse(state.nextDueAt) <= now.getTime())
      .sort((a, b) => a.nextDueAt.localeCompare(b.nextDueAt) || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map(clone);
  }

  async latestRun(monitorId: string): Promise<MonitorRun | null> {
    const found = [...this.data.runs.values()]
      .filter((run) => run.monitorId === monitorId)
      .sort((a, b) => b.windowEnd.localeCompare(a.windowEnd) || b.key.localeCompare(a.key))[0];
    return found ? clone(found) : null;
  }

  async history(monitorId: string, limit: number): Promise<MonitorRun[]> {
    return [...this.data.runs.values()]
      .filter((run) => run.monitorId === monitorId)
      .sort((a, b) => b.windowEnd.localeCompare(a.windowEnd) || b.key.localeCompare(a.key))
      .slice(0, limit)
      .map(clone);
  }

  async forSubject(subjectId: string, attribute: string, limit: number): Promise<MonitorRun[]> {
    return [...this.data.runs.values()]
      .filter((run) => run.facts.some((fact) => fact.subjectId === subjectId && fact.attribute === attribute))
      .sort((a, b) => b.windowEnd.localeCompare(a.windowEnd) || b.key.localeCompare(a.key))
      .slice(0, limit)
      .map(clone);
  }

  async create(tx: object, definition: MonitorDefinition, state: MonitorState, event: MonitorEvent): Promise<void> {
    const db = this.state(tx);
    if (db.states.has(definition.id)) throw new ConflictError(`monitor ${definition.id} already exists`);
    db.definitions.set(definitionKey(definition.id, definition.revision), clone(definition));
    db.states.set(definition.id, clone(state));
    db.events.set(event.id, clone(event));
  }

  async revise(tx: object, definition: MonitorDefinition, state: MonitorState, event: MonitorEvent): Promise<void> {
    const db = this.state(tx);
    const key = definitionKey(definition.id, definition.revision);
    const current = db.states.get(definition.id);
    if (!current || current.revision !== definition.revision - 1) {
      throw new ConflictError(
        `monitor ${definition.id} current revision is not ${definition.revision - 1}`,
      );
    }
    if (!db.definitions.has(definitionKey(definition.id, definition.revision - 1))) {
      throw new ConflictError(`monitor ${definition.id} revision ${definition.revision - 1} does not exist`);
    }
    if (db.definitions.has(key)) throw new ConflictError(`monitor ${definition.id} revision ${definition.revision} already exists`);
    db.definitions.set(key, clone(definition));
    db.states.set(definition.id, clone(state));
    db.events.set(event.id, clone(event));
  }

  async transition(
    tx: object,
    monitorId: string,
    expected: MonitorStatus,
    nextState: MonitorState,
    event: MonitorEvent,
  ): Promise<void> {
    const db = this.state(tx);
    const current = db.states.get(monitorId);
    if (!current || current.id !== nextState.id || current.status !== expected
      || current.revision !== nextState.revision) {
      throw new ConflictError(
        `monitor ${monitorId} is not ${expected} at revision ${nextState.revision}`,
      );
    }
    db.states.set(monitorId, clone(nextState));
    db.events.set(event.id, clone(event));
  }

  async advanceSchedule(
    tx: object,
    monitorId: string,
    revision: number,
    expectedNextDueAt: string,
    nextDueAt: string,
    event: MonitorEvent,
  ): Promise<void> {
    const db = this.state(tx);
    const current = db.states.get(monitorId);
    if (!current || current.revision !== revision || current.nextDueAt !== expectedNextDueAt) {
      throw new ConflictError(`monitor ${monitorId} schedule changed since preparation`);
    }
    db.states.set(monitorId, {
      ...clone(current),
      nextDueAt,
      lastScheduledAt: event.at,
    });
    db.events.set(event.id, clone(event));
  }

  async insertRun(tx: object, run: MonitorRun): Promise<void> {
    const db = this.state(tx);
    const prior = db.runs.get(run.key);
    if (prior && JSON.stringify(prior) !== JSON.stringify(run)) {
      throw new ConflictError(`monitor run ${run.key} already exists with different content`);
    }
    if (!prior) {
      db.runs.set(run.key, clone(run));
      const monitor = db.states.get(run.monitorId);
      if (monitor) {
        db.states.set(run.monitorId, {
          ...clone(monitor),
          lastExecutionAt: run.completedAt ?? run.createdAt,
          facts: monitor.facts.map((fact) => {
            const outcome = run.facts.find((f) => f.key === fact.key);
            return outcome
              ? {
                ...fact,
                initialization: outcome.initialization,
                baselineRefs: outcome.baselineRefs,
                currentRefs: outcome.currentRefs,
                lastCheckedAt: run.completedAt ?? run.createdAt,
              }
              : fact;
          }),
        });
      }
    }
  }
}
