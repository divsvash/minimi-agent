import type { Driver, ManagedTransaction } from "neo4j-driver";
import { int } from "neo4j-driver";
import { ConflictError } from "../core/errors.js";
import { newSession } from "../interfaces/neo4j.js";
import type { MonitorStore } from "../contracts/ports.js";
import type {
  MonitorDefinition, MonitorEvent, MonitorFactState, MonitorRun, MonitorState, MonitorStatus,
} from "../contracts/schemas.js";

const iso = (value: unknown): string => {
  if (value instanceof Date) return value.toISOString();
  if (value && typeof (value as { toStandardDate?: unknown }).toStandardDate === "function") {
    return (value as { toStandardDate: () => Date }).toStandardDate().toISOString();
  }
  if (value == null) return "";
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return s;
};
const json = (value: unknown): string => JSON.stringify(value ?? null);
const parse = <T>(value: unknown, fallback: T): T => {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
};

const definitionKey = (id: string, revision: number) => `${id}:${revision}`;

function toState(p: Record<string, unknown>): MonitorState {
  return {
    id: String(p.id), revision: Number(p.revision), status: p.status as MonitorStatus,
    nextDueAt: iso(p.nextDueAt),
    ...(p.lastScheduledAt == null ? {} : { lastScheduledAt: iso(p.lastScheduledAt) }),
    ...(p.lastExecutionAt == null ? {} : { lastExecutionAt: iso(p.lastExecutionAt) }),
    createdAt: iso(p.createdAt),
    facts: parse<MonitorFactState[]>(p.factsJson, []),
  };
}

function toDefinition(p: Record<string, unknown>): MonitorDefinition {
  return JSON.parse(String(p.json)) as MonitorDefinition;
}

function toRun(p: Record<string, unknown>): MonitorRun {
  return {
    key: String(p.key), id: String(p.id), monitorId: String(p.monitorId),
    revision: Number(p.revision), windowStart: iso(p.windowStart), windowEnd: iso(p.windowEnd),
    jobId: p.jobId == null ? null : String(p.jobId),
    classification: p.classification as MonitorRun["classification"],
    verdict: p.verdict == null ? null : String(p.verdict),
    reason: p.reason == null ? null : String(p.reason),
    certainty: p.certainty as MonitorRun["certainty"],
    uncertaintyReasons: parse<string[]>(p.uncertaintyReasonsJson, []),
    facts: parse<MonitorRun["facts"]>(p.factsJson, []),
    conflicts: parse<string[]>(p.conflictsJson, []),
    coverage: parse<MonitorRun["coverage"]>(p.coverageJson, {
      requiredChecks: 0, attemptedChecks: 0, precheckFailedChecks: 0, executedChecks: 0,
      evidenceEstablishedChecks: 0, unattemptedChecks: 0, truncated: false, skipped: [],
    }),
    overdueMs: Number(p.overdueMs ?? 0),
    missedCadences: Number(p.missedCadences ?? 0),
    backfillSkipped: Boolean(p.backfillSkipped),
    failure: parse<MonitorRun["failure"]>(p.failureJson, null),
    startedAt: iso(p.startedAt),
    completedAt: p.completedAt == null ? null : iso(p.completedAt),
    createdAt: iso(p.createdAt),
  };
}

/** Neo4j authoritative monitor definitions, state, events and immutable run outcomes. */
export class Neo4jMonitorStore implements MonitorStore<ManagedTransaction> {
  constructor(private readonly driver: Driver) {}

  private async read<T>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
    const session = newSession(this.driver, "READ");
    try {
      const { records } = await session.run(cypher, params);
      return records.map((record) => record.get(0) as T);
    } finally {
      await session.close();
    }
  }

  /** Lifecycle writes get a real Neo4j write transaction. */
  async withTransaction<T>(work: (tx: ManagedTransaction) => Promise<T>): Promise<T> {
    const session = newSession(this.driver, "WRITE");
    try {
      return await session.executeWrite((tx) => work(tx));
    } finally {
      await session.close();
    }
  }

  /**
   * Lock the Monitor node and re-check status/revision in the same conditional
   * mutation. A concurrent transition cannot commit between the check and the
   * fenced output writes because both operations serialize on this node lock.
   */
  async isRunnableInTx(tx: ManagedTransaction, id: string, revision: number): Promise<boolean> {
    const lock = `run:${id}:${revision}`;
    const { records } = await tx.run(
      `MATCH (m:Monitor {id:$id})
       WHERE m.status = 'active' AND m.revision = $revision
       SET m._monitorLock = $lock
       RETURN m.id AS id`,
      { id, revision, lock },
    );
    try {
      return records.length > 0;
    } finally {
      await tx.run(
        "MATCH (m:Monitor {id:$id}) REMOVE m._monitorLock",
        { id },
      );
    }
  }

  async byId(id: string): Promise<MonitorState | null> {
    const rows = await this.read<Record<string, unknown>>(
      "MATCH (m:Monitor {id:$id}) RETURN properties(m) AS p", { id },
    );
    return rows[0] ? toState(rows[0]) : null;
  }

  async revision(id: string, revision: number): Promise<MonitorDefinition | null> {
    const rows = await this.read<Record<string, unknown>>(
      "MATCH (r:MonitorRevision {id:$id}) RETURN properties(r) AS p",
      { id: definitionKey(id, revision) },
    );
    return rows[0] ? toDefinition(rows[0]) : null;
  }

  async list(status?: MonitorStatus): Promise<MonitorState[]> {
    const rows = await this.read<Record<string, unknown>>(
      status
        ? "MATCH (m:Monitor {status:$status}) RETURN properties(m) AS p ORDER BY m.id"
        : "MATCH (m:Monitor) RETURN properties(m) AS p ORDER BY m.id",
      status ? { status } : {},
    );
    return rows.map(toState);
  }

  async due(now: Date, limit: number): Promise<MonitorState[]> {
    const rows = await this.read<Record<string, unknown>>(
      `MATCH (m:Monitor {status:'active'})
       WHERE m.nextDueAt <= datetime($now)
       RETURN properties(m) AS p ORDER BY m.nextDueAt, m.id LIMIT $limit`,
      { now: now.toISOString(), limit: int(Math.trunc(limit)) },
    );
    return rows.map(toState);
  }

  async latestRun(monitorId: string): Promise<MonitorRun | null> {
    const rows = await this.read<Record<string, unknown>>(
      `MATCH (r:MonitorRun {monitorId:$id})
       RETURN properties(r) AS p ORDER BY r.windowEnd DESC, r.key DESC LIMIT 1`,
      { id: monitorId },
    );
    return rows[0] ? toRun(rows[0]) : null;
  }

  async history(monitorId: string, limit: number): Promise<MonitorRun[]> {
    const rows = await this.read<Record<string, unknown>>(
      `MATCH (r:MonitorRun {monitorId:$id})
       RETURN properties(r) AS p ORDER BY r.windowEnd DESC, r.key DESC LIMIT $limit`,
      { id: monitorId, limit: int(Math.trunc(limit)) },
    );
    return rows.map(toRun);
  }

  async forSubject(subjectId: string, attribute: string, limit: number): Promise<MonitorRun[]> {
    const rows = await this.read<Record<string, unknown>>(
      `MATCH (r:MonitorRun)
       WHERE ANY(f IN r.factsJson WHERE f.subjectId = $subject AND f.attribute = $attribute)
       RETURN properties(r) AS p ORDER BY r.windowEnd DESC, r.key DESC LIMIT $limit`,
      { subject: subjectId, attribute, limit: int(Math.trunc(limit)) },
    );
    return rows.map(toRun);
  }

  async create(
    tx: ManagedTransaction,
    definition: MonitorDefinition,
    state: MonitorState,
    event: MonitorEvent,
  ): Promise<void> {
    const prior = await tx.run("MATCH (m:Monitor {id:$id}) RETURN m.id AS id", { id: definition.id });
    if (prior.records.length > 0) throw new ConflictError(`monitor ${definition.id} already exists`);
    await this.writeState(tx, state);
    await this.writeRevision(tx, definition);
    await this.writeEvent(tx, event);
  }

  async revise(
    tx: ManagedTransaction,
    definition: MonitorDefinition,
    state: MonitorState,
    event: MonitorEvent,
  ): Promise<void> {
    const lock = `revise:${definition.id}:${definition.revision}`;
    try {
      await this.lockMonitor(tx, definition.id, lock);
      const current = await tx.run(
        "MATCH (m:Monitor {id:$id}) RETURN m.revision AS revision",
        { id: definition.id },
      );
      if (Number(current.records[0]?.get("revision")) !== definition.revision - 1) {
        throw new ConflictError(
          `monitor ${definition.id} current revision is not ${definition.revision - 1}`,
        );
      }
      const priorRevision = await tx.run(
        "MATCH (r:MonitorRevision {id:$id}) RETURN r.json AS json",
        { id: definitionKey(definition.id, definition.revision - 1) },
      );
      if (priorRevision.records.length === 0) {
        throw new ConflictError(`monitor ${definition.id} revision ${definition.revision - 1} does not exist`);
      }
      await this.writeRevision(tx, definition);
      await this.writeState(tx, state);
      await this.writeEvent(tx, event);
    } finally {
      await this.unlockMonitor(tx, definition.id);
    }
  }

  async transition(
    tx: ManagedTransaction,
    monitorId: string,
    expected: MonitorStatus,
    nextState: MonitorState,
    event: MonitorEvent,
  ): Promise<void> {
    if (nextState.id !== monitorId) {
      throw new ConflictError(`monitor transition id mismatch: ${monitorId} vs ${nextState.id}`);
    }
    const lock = `transition:${event.id}`;
    try {
      await this.lockMonitor(tx, monitorId, lock);
      const current = await tx.run(
        "MATCH (m:Monitor {id:$id}) RETURN m.status AS status, m.revision AS revision",
        { id: monitorId },
      );
      if (current.records[0]?.get("status") !== expected
        || Number(current.records[0]?.get("revision")) !== nextState.revision) {
        throw new ConflictError(
          `monitor ${monitorId} is not ${expected} at revision ${nextState.revision}`,
        );
      }
      await this.writeState(tx, nextState);
      await this.writeEvent(tx, event);
    } finally {
      await this.unlockMonitor(tx, monitorId);
    }
  }

  async advanceSchedule(
    tx: ManagedTransaction,
    monitorId: string,
    revision: number,
    expectedNextDueAt: string,
    nextDueAt: string,
    event: MonitorEvent,
  ): Promise<void> {
    const lock = `advance:${event.id}`;
    try {
      await this.lockMonitor(tx, monitorId, lock);
      const { records } = await tx.run(
        `MATCH (m:Monitor {id:$id})
         WHERE m.revision = $revision AND m.nextDueAt = datetime($expected)
         SET m.nextDueAt = datetime($next), m.lastScheduledAt = datetime($at)
         RETURN m.id AS id`,
        {
          id: monitorId, revision,
          expected: expectedNextDueAt, next: nextDueAt, at: event.at,
        },
      );
      if (records.length === 0) {
        throw new ConflictError(`monitor ${monitorId} schedule changed since preparation`);
      }
      await this.writeEvent(tx, event);
    } finally {
      await this.unlockMonitor(tx, monitorId);
    }
  }

  async insertRun(tx: ManagedTransaction, run: MonitorRun): Promise<void> {
    const prior = await tx.run(
      "MATCH (r:MonitorRun {key:$key}) RETURN r.json AS json", { key: run.key },
    );
    const encoded = json(run);
    if (prior.records[0] && prior.records[0].get("json") !== encoded) {
      throw new ConflictError(`monitor run ${run.key} already exists with different content`);
    }
    await tx.run(
      `MERGE (r:MonitorRun {key:$key, id:$id})
       ON CREATE SET r.monitorId=$monitorId, r.revision=$revision,
                     r.windowStart=$windowStart, r.windowEnd=$windowEnd,
                     r.jobId=$jobId, r.classification=$classification, r.verdict=$verdict,
                     r.reason=$reason, r.certainty=$certainty,
                     r.uncertaintyReasonsJson=$uncertaintyReasons, r.factsJson=$facts,
                     r.conflictsJson=$conflicts, r.coverageJson=$coverage,
                     r.overdueMs=$overdueMs, r.missedCadences=$missedCadences,
                     r.backfillSkipped=$backfillSkipped, r.failureJson=$failure,
                     r.startedAt=$startedAt, r.completedAt=$completedAt,
                     r.createdAt=$createdAt, r.json=$json`,
      {
        key: run.key, id: run.id, monitorId: run.monitorId, revision: run.revision,
        windowStart: run.windowStart, windowEnd: run.windowEnd, jobId: run.jobId,
        classification: run.classification, verdict: run.verdict, reason: run.reason,
        certainty: run.certainty,
        uncertaintyReasons: json(run.uncertaintyReasons), facts: json(run.facts),
        conflicts: json(run.conflicts), coverage: json(run.coverage),
        overdueMs: run.overdueMs, missedCadences: run.missedCadences,
        backfillSkipped: run.backfillSkipped, failure: json(run.failure),
        startedAt: run.startedAt,
        completedAt: run.completedAt,
        createdAt: run.createdAt, json: encoded,
      },
    );
    const current = await tx.run(
      "MATCH (m:Monitor {id:$id}) RETURN m.factsJson AS facts", { id: run.monitorId },
    );
    const checkedAt = run.completedAt ?? run.createdAt;
    const facts = parse<MonitorFactState[]>(current.records[0]?.get("facts"), []);
    for (const outcome of run.facts) {
      const index = facts.findIndex((fact) => fact.key === outcome.key);
      const updated: MonitorFactState = {
        key: outcome.key,
        subjectId: outcome.subjectId,
        attribute: outcome.attribute,
        dimensions: outcome.dimensions,
        initialization: outcome.initialization,
        baselineRefs: outcome.baselineRefs,
        currentRefs: outcome.currentRefs,
        lastCheckedAt: checkedAt,
      };
      if (index >= 0) facts[index] = updated;
      else facts.push(updated);
    }
    await tx.run(
      `MATCH (m:Monitor {id:$monitorId})
       SET m.lastExecutionAt=datetime($at), m.factsJson=$facts`,
      { monitorId: run.monitorId, at: checkedAt, facts: json(facts) },
    );
  }

  private async lockMonitor(tx: ManagedTransaction, id: string, lock: string): Promise<void> {
    await tx.run(
      "MATCH (m:Monitor {id:$id}) SET m._monitorLock=$lock",
      { id, lock },
    );
  }

  private async unlockMonitor(tx: ManagedTransaction, id: string): Promise<void> {
    await tx.run(
      "MATCH (m:Monitor {id:$id}) REMOVE m._monitorLock",
      { id },
    );
  }

  private async writeState(tx: ManagedTransaction, state: MonitorState): Promise<void> {
    await tx.run(
      `MERGE (m:Monitor {id:$id})
       ON CREATE SET m.revision=$revision, m.status=$status,
                     m.nextDueAt=datetime($nextDueAt), m.createdAt=datetime($createdAt),
                     m.factsJson=$facts
       ON MATCH SET m.revision=$revision, m.status=$status,
                    m.nextDueAt=datetime($nextDueAt),
                    m.lastScheduledAt=CASE WHEN $lastScheduledAt IS NULL THEN null ELSE datetime($lastScheduledAt) END,
                     m.lastExecutionAt=CASE WHEN $lastExecutionAt IS NULL THEN null ELSE datetime($lastExecutionAt) END,
                    m.factsJson=$facts`,
      {
        id: state.id, revision: state.revision, status: state.status,
        nextDueAt: state.nextDueAt, createdAt: state.createdAt,
        facts: json(state.facts),
        lastScheduledAt: state.lastScheduledAt ?? null,
        lastExecutionAt: state.lastExecutionAt ?? null,
      },
    );
  }

  private async writeRevision(tx: ManagedTransaction, definition: MonitorDefinition): Promise<void> {
    const id = definitionKey(definition.id, definition.revision);
    const prior = await tx.run("MATCH (r:MonitorRevision {id:$id}) RETURN r.json AS json", { id });
    const encoded = json(definition);
    if (prior.records[0] && prior.records[0].get("json") !== encoded) {
      throw new ConflictError(`monitor ${definition.id} revision ${definition.revision} is immutable`);
    }
    await tx.run(
      `MERGE (r:MonitorRevision {id:$id})
       ON CREATE SET r.monitorId=$monitorId, r.revision=$revision, r.kind=$kind,
                     r.createdAt=$createdAt, r.json=$json`,
      {
        id, monitorId: definition.id, revision: definition.revision, kind: definition.kind,
        createdAt: definition.createdAt, json: encoded,
      },
    );
  }

  private async writeEvent(tx: ManagedTransaction, event: MonitorEvent): Promise<void> {
    await tx.run(
      `MERGE (e:MonitorEvent {id:$id})
       ON CREATE SET e.monitorId=$monitorId, e.revision=$revision, e.kind=$kind,
                     e.at=$at, e.detail=$detail`,
      {
        id: event.id, monitorId: event.monitorId, revision: event.revision,
        kind: event.kind, at: event.at, detail: event.detail,
      },
    );
  }
}

