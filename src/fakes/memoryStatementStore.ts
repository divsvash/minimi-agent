import { ConflictError, NotFoundError, ValidationError } from "../core/errors.js";
import type { EmbeddingStatus, Entity, Evidence, LifecycleEvent, Statement } from "../contracts/schemas.js";
import type { ActiveAtFilter, LifecycleStore, StatementStore, StatementWrite } from "../contracts/ports.js";
import { validateStatementWrite } from "../memory/validateStatementWrite.js";
import { immutableEntityContent, immutableStatementContent } from "../memory/statementContent.js";
import { statementValidAt } from "../temporal/intervals.js";
import { projectStatus, visibleAt } from "../temporal/projection.js";
import { isMemoryTransaction, type Snapshottable } from "./memoryTransaction.js";
import { isCompatibleAvailableEmbedding, type EmbeddingWorkTarget } from "../jobs/embeddingWork.js";

interface StoreState {
  statements: Map<string, Statement>;
  evidence: Map<string, Evidence>;
  entities: Map<string, Entity>;
  evidenceByStatement: Map<string, string[]>;
  /** Mirrors Neo4j's `(s)-[:SUBJECT]->(e)` edge, which resolution may re-point. */
  subjectByStatement: Map<string, string>;
}

/** Offline StatementStore with the same observable semantics as Neo4j. */
export class InMemoryStatementStore implements StatementStore<object>, Snapshottable {
  private readonly statements = new Map<string, Statement>();
  private readonly evidence = new Map<string, Evidence>();
  private readonly entities = new Map<string, Entity>();
  /** Mirrors Neo4j's `(s)-[:SUPPORTED_BY]->(e)` edge so provenance is queryable offline. */
  private readonly evidenceByStatement = new Map<string, string[]>();
  private readonly subjectByStatement = new Map<string, string>();

  constructor(private readonly lifecycle: LifecycleStore<object>) {}

  /** Live (committed) state, read by every query method. */
  private liveState(): StoreState {
    return {
      statements: this.statements,
      evidence: this.evidence,
      entities: this.entities,
      evidenceByStatement: this.evidenceByStatement,
      subjectByStatement: this.subjectByStatement,
    };
  }

  /** Private copy for a fenced transaction: writes stay invisible until commit. */
  snapshot(): StoreState {
    const copy = <K, V>(map: Map<K, V>): Map<K, V> =>
      new Map([...map].map(([key, value]) => [key, structuredClone(value)] as [K, V]));
    return {
      statements: copy(this.statements),
      evidence: copy(this.evidence),
      entities: copy(this.entities),
      evidenceByStatement: copy(this.evidenceByStatement),
      subjectByStatement: copy(this.subjectByStatement),
    };
  }

  restore(snapshot: unknown): void {
    const state = snapshot as StoreState;
    const replace = <K, V>(target: Map<K, V>, source: Map<K, V>): void => {
      target.clear();
      for (const [key, value] of source) target.set(key, value);
    };
    replace(this.statements, state.statements);
    replace(this.evidence, state.evidence);
    replace(this.entities, state.entities);
    replace(this.evidenceByStatement, state.evidenceByStatement);
    replace(this.subjectByStatement, state.subjectByStatement);
  }

  private projected(statement: Statement, events: readonly LifecycleEvent[]): Statement {
    return { ...structuredClone(statement), status: projectStatus(statement.id, events) };
  }

  private async events(): Promise<LifecycleEvent[]> {
    return this.lifecycle.events();
  }

  async byId(id: string): Promise<Statement | null> {
    const s = this.statements.get(id);
    return s ? this.projected(s, await this.events()) : null;
  }

  /** Transaction-aware read for other stores committing in the same fence. */
  byIdIn(tx: object, id: string): Statement | null {
    const state = isMemoryTransaction(tx) ? tx.workingCopy<StoreState>(this) : this.liveState();
    const s = state.statements.get(id);
    return s ? structuredClone(s) : null;
  }

  async forSubject(subjectId: string): Promise<Statement[]> {
    const events = await this.events();
    return this.sortedStatements()
      .filter((s) => this.subjectFor(s.id, s) === subjectId)
      .map((s) => this.projected(s, events));
  }

  /** Relationship-based subject id; the immutable `subjectId` property is never edited. */
  private subjectFor(statementId: string, statement: Statement): string {
    return this.subjectByStatement.get(statementId) ?? statement.subjectId;
  }

  /** Inspection hook: the current SUBJECT edges (statement id → entity id). */
  subjectEdges(): ReadonlyMap<string, string> {
    return new Map(this.subjectByStatement);
  }

  /** Used by resolution/split inside the caller's fence to re-point SUBJECT. */
  setSubjectEdgeIn(tx: object, statementId: string, entityId: string): void {
    const state = isMemoryTransaction(tx) ? tx.workingCopy<StoreState>(this) : this.liveState();
    if (state.statements.has(statementId)) state.subjectByStatement.set(statementId, entityId);
  }

  async activeAt(filter: ActiveAtFilter): Promise<Statement[]> {
    const events = await this.events();
    const txCutoff = filter.asOfTx ? filter.asOfTx.getTime() : null;
    const ids = filter.ids ? new Set(filter.ids) : null;
    const episodeIds = filter.episodeIds ? new Set(filter.episodeIds) : null;
    const paged = typeof filter.limit === "number" || filter.afterId !== undefined;
    const base = paged
      ? [...this.statements.values()].sort((a, b) => a.id.localeCompare(b.id))
      : this.sortedStatements();
    let out = base
      .filter((s) => !filter.afterId || s.id > filter.afterId)
      .filter((s) => !ids || ids.has(s.id))
      .filter((s) => !episodeIds || this.evidenceFor(s.id).some((e) => e.episodeId && episodeIds.has(e.episodeId)))
      .filter((s) => !filter.asOfValid || statementValidAt(s, filter.asOfValid))
      .filter((s) => txCutoff === null || new Date(s.recordedAt).getTime() <= txCutoff)
      .filter((s) => !filter.subjectId || this.subjectFor(s.id, s) === filter.subjectId)
      .filter((s) => !filter.predicate || s.predicate === filter.predicate)
      .filter((s) => !filter.modality || s.modality === filter.modality)
      .filter((s) => visibleAt(s.id, events, filter.asOfTx))
      .map((s) => this.projected(s, events));
    if (typeof filter.limit === "number") out = out.slice(0, Math.max(0, Math.trunc(filter.limit)));
    return out;
  }

  async insert(tx: object, write: StatementWrite): Promise<Statement> {
    // Inside a fenced offline transaction, inserts accumulate in a private
    // working copy and become visible only when the ledger commits it. This is
    // the in-memory equivalent of Neo4j's executeWrite: a later failure rolls
    // back every earlier insert in the same transaction.
    const state = isMemoryTransaction(tx) ? tx.workingCopy<StoreState>(this) : this.liveState();

    // Same write validation as Neo4j: a statement without evidence, with
    // mixed-episode evidence, or without its subject/object entity is rejected
    // here too, so the offline store cannot accept what the real one would not.
    const { statement: validated, evidence, entities } = validateStatementWrite(write);
    const incoming: Statement = { ...validated, status: "active" };

    const existing = state.statements.get(incoming.id);
    if (existing) {
      // Same rule as Neo4j's `WHERE s.contentHash = $hash`: recordedAt and the
      // status projection are first-write/mutable metadata, not immutable content.
      if (JSON.stringify(immutableStatementContent(existing)) !== JSON.stringify(immutableStatementContent(incoming))) {
        throw new ConflictError(`statement ${incoming.id} already exists with different immutable content`);
      }
      // Deliberately NOT a return: Neo4j keeps processing a repeated write — it
      // still MERGEs entities/evidence and (re)creates SUPPORTED_BY and ASSERTS
      // relationships. The rest of this method mirrors that for the offline store.
    }

    for (const e of entities) {
      const prior = state.entities.get(e.id);
      if (prior) {
        // createdAt/updatedAt are first-write metadata, like Neo4j's
        // MERGE ... ON CREATE SET; a matching retry keeps the original values.
        if (JSON.stringify(immutableEntityContent(prior)) !== JSON.stringify(immutableEntityContent(e))) {
          throw new ConflictError(`entity ${e.id} already exists with different content`);
        }
        continue;
      }
      state.entities.set(e.id, structuredClone(e));
    }
    for (const e of evidence) {
      const prior = state.evidence.get(e.id);
      if (prior) {
        // Deliberate parity decision: Neo4j's `MERGE (e:Evidence {id: ev.id})
        // ON CREATE SET ...` keeps the first write's properties and does NOT
        // conflict when an id is reused. Evidence ids are content-addressed, so
        // differing content under one id cannot arise from the extraction path;
        // matching the real store keeps offline eval on the same contract.
        continue;
      }
      state.evidence.set(e.id, structuredClone(e));
    }

    // `MERGE (s)-[:SUPPORTED_BY]->(e)` accumulates across repeated writes. Keep
    // first-seen link order and never duplicate a relationship.
    const links = state.evidenceByStatement.get(incoming.id) ?? [];
    for (const e of evidence) {
      if (!links.includes(e.id)) links.push(e.id);
    }
    state.evidenceByStatement.set(incoming.id, links);

    if (!existing) {
      state.statements.set(incoming.id, incoming);
      // First write only: a retry must not reset a SUBJECT edge re-pointed by resolution.
      state.subjectByStatement.set(incoming.id, incoming.subjectId);
    }
    return this.projected(existing ?? incoming, await this.events());
  }

  async updateEmbedding(
    tx: object,
    id: string,
    update: {
      status: EmbeddingStatus;
      model?: string;
      dimensions?: number;
      embedding?: number[];
      provider?: string | null;
      modelRevision?: string | null;
      normalization?: string | null;
      inputConstructionVersion?: string | null;
    },
    options?: { onlyIfNotCompatibleAvailableWith?: EmbeddingWorkTarget },
  ): Promise<Statement> {
    const state = isMemoryTransaction(tx) ? tx.workingCopy<StoreState>(this) : this.liveState();
    const current = state.statements.get(id);
    if (!current) throw new NotFoundError(`statement ${id} does not exist`);
    if (update.status === "available") {
      if (!update.model || !update.dimensions || !update.embedding
        || update.dimensions !== update.embedding.length) {
        throw new ValidationError("an available embedding requires model, dimensions and vector");
      }
    }
    const target = options?.onlyIfNotCompatibleAvailableWith;
    if (target) {
      // Never downgrade/overwrite an already-compatible-available embedding.
      if (isCompatibleAvailableEmbedding(current, target)) return structuredClone(current);
      // Never overwrite an existing available embedding with a different config (stale/older result).
      if (update.status === "available" && current.embeddingStatus === "available") {
        return structuredClone(current);
      }
    }
    const next: Statement = {
      ...structuredClone(current),
      embeddingStatus: update.status,
      ...(update.model ? { embeddingModel: update.model } : {}),
      ...(update.dimensions ? { embeddingDimensions: update.dimensions } : {}),
      ...(update.embedding ? { embedding: [...update.embedding] } : {}),
      ...(update.provider ? { embeddingProvider: update.provider } : {}),
      ...(update.modelRevision ? { embeddingModelRevision: update.modelRevision } : {}),
      ...(update.normalization ? { embeddingNormalization: update.normalization } : {}),
      ...(update.inputConstructionVersion ? { embeddingInputConstructionVersion: update.inputConstructionVersion } : {}),
    };
    state.statements.set(id, next);
    return structuredClone(next);
  }

  /** Evidence spans that support `statementId`, in the order they were written. */
  evidenceFor(statementId: string): Evidence[] {
    const ids = this.evidenceByStatement.get(statementId) ?? [];
    return ids
      .map((id) => this.evidence.get(id))
      .filter((e): e is Evidence => e !== undefined)
      .map((e) => structuredClone(e));
  }

  /** Entity ids referenced as subject/object by `statementId`. */
  entitiesFor(statementId: string): Entity[] {
    const s = this.statements.get(statementId);
    if (!s) return [];
    const wanted = new Set<string>([s.subjectId]);
    if (s.objectKind === "entity" && s.objectId) wanted.add(s.objectId);
    return [...this.entities.values()]
      .filter((e) => wanted.has(e.id))
      .map((e) => structuredClone(e));
  }

  allStatements(): Statement[] {
    return this.sortedStatements().map((s) => structuredClone(s));
  }

  allEvidence(): Evidence[] {
    return [...this.evidence.values()].map((e) => structuredClone(e));
  }

  allEntities(): Entity[] {
    return [...this.entities.values()].map((e) => structuredClone(e));
  }

  clear(): void {
    this.statements.clear();
    this.evidence.clear();
    this.entities.clear();
    this.evidenceByStatement.clear();
    this.subjectByStatement.clear();
  }

  get size(): number {
    return this.statements.size;
  }

  private sortedStatements(): Statement[] {
    return [...this.statements.values()].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  }
}
