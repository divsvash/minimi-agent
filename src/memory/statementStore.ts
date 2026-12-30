import type { Driver, ManagedTransaction, Record as Neo4jRecord } from "neo4j-driver";
import { int } from "neo4j-driver";
import { newSession } from "../interfaces/neo4j.js";
import { ConflictError, NotFoundError, ValidationError } from "../core/errors.js";
import type { EmbeddingStatus, Statement } from "../contracts/schemas.js";
import type { ActiveAtFilter, LifecycleStore, StatementStore, StatementWrite } from "../contracts/ports.js";
import { isCompatibleAvailableEmbedding, type EmbeddingWorkTarget } from "../jobs/embeddingWork.js";
import type { LifecycleEvent } from "../contracts/schemas.js";
import { validateStatementWrite } from "./validateStatementWrite.js";
import { statementContentHash } from "./statementContent.js";
import { statementValidAt } from "../temporal/intervals.js";
import { projectStatus, visibleAt } from "../temporal/projection.js";

const asIso = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (v && typeof (v as { toStandardDate?: unknown }).toStandardDate === "function") {
    return (v as { toStandardDate: () => Date }).toStandardDate().toISOString();
  }
  const s = String(v);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const asRequiredIso = (v: unknown): string => {
  const iso = asIso(v);
  if (!iso) throw new Error(`invalid datetime value: ${String(v)}`);
  return iso;
};

function toStatement(r: Neo4jRecord): Statement {
  const p = r.get("s").properties as Record<string, unknown>;
  let qualifier: Record<string, string> | undefined;
  if (typeof p.predicateQualifierJson === "string" && p.predicateQualifierJson.length > 0) {
    try {
      qualifier = JSON.parse(p.predicateQualifierJson) as Record<string, string>;
    } catch {
      qualifier = undefined;
    }
  }
  return {
    id: String(p.id),
    subjectId: String(p.subjectId),
    predicate: String(p.predicate),
    predicateQualifier: qualifier,
    objectKind: p.objectKind as Statement["objectKind"],
    objectId: p.objectId === undefined ? undefined : String(p.objectId),
    objectValue: p.objectValue as Statement["objectValue"],
    polarity: p.polarity as Statement["polarity"],
    modality: p.modality as Statement["modality"],
    assertedBy: p.assertedBy as Statement["assertedBy"],
    epistemicStatus: p.epistemicStatus as Statement["epistemicStatus"],
    confidence: Number(p.confidence),
    extractionModel: p.extractionModel === undefined ? undefined : String(p.extractionModel),
    extractionPromptHash: p.extractionPromptHash === undefined ? undefined : String(p.extractionPromptHash),
    validFrom: asIso(p.validFrom),
    validTo: asIso(p.validTo),
    timePrecision: p.timePrecision as Statement["timePrecision"],
    validity: p.validity as Statement["validity"],
    validTimeZone: p.validTimeZone === undefined ? undefined : String(p.validTimeZone),
    embeddingModel: p.embeddingModel === undefined ? undefined : String(p.embeddingModel),
    embeddingDimensions: p.embeddingDimensions === undefined ? undefined : Number(p.embeddingDimensions),
    embedding: Array.isArray(p.embedding) ? p.embedding.map(Number) : undefined,
    embeddingStatus: (p.embeddingStatus as Statement["embeddingStatus"]) ?? "not_requested",
    embeddingProvider: p.embeddingProvider === undefined ? undefined : String(p.embeddingProvider),
    embeddingModelRevision: p.embeddingModelRevision === undefined ? undefined : String(p.embeddingModelRevision),
    embeddingNormalization: p.embeddingNormalization === undefined ? undefined : String(p.embeddingNormalization),
    embeddingInputConstructionVersion: p.embeddingInputConstructionVersion === undefined ? undefined : String(p.embeddingInputConstructionVersion),
    recordedAt: asRequiredIso(p.recordedAt),
    status: (p.status as Statement["status"]) ?? "active",
  };
}

function contentHash(statement: Omit<Statement, "status">): string {
  return statementContentHash(statement);
}

export class Neo4jStatementStore implements StatementStore<ManagedTransaction> {
  constructor(
    private readonly driver: Driver,
    private readonly lifecycle: LifecycleStore<ManagedTransaction>,
  ) {}

  private async events(): Promise<LifecycleEvent[]> {
    return this.lifecycle.events();
  }

  /** Status is a projection of the event log, never a stale stored property. */
  private projected(statement: Statement, events: readonly LifecycleEvent[]): Statement {
    return { ...statement, status: projectStatus(statement.id, events) };
  }

  async byId(id: string): Promise<Statement | null> {
    const session = newSession(this.driver, "READ");
    let statement: Statement | null;
    try {
      const { records } = await session.run("MATCH (s:Statement {id: $id}) RETURN s", { id });
      statement = records[0] ? toStatement(records[0]) : null;
    } finally {
      await session.close();
    }
    return statement ? this.projected(statement, await this.events()) : null;
  }

  async forSubject(subjectId: string): Promise<Statement[]> {
    const session = newSession(this.driver, "READ");
    let statements: Statement[];
    try {
      const { records } = await session.run(
        `MATCH (s:Statement)-[:SUBJECT]->(:Entity {id: $subjectId})
         RETURN s ORDER BY s.recordedAt`,
        { subjectId },
      );
      statements = records.map(toStatement);
    } finally {
      await session.close();
    }
    const events = await this.events();
    return statements.map((s) => this.projected(s, events));
  }

  /**
   * Bitemporal query: valid time and transaction time are independent axes.
   * Status is a projection of the append-only lifecycle events, never a stored
   * assertion about history. Subject filtering stays relationship-based so it
   * agrees with forSubject() after Slice 4 resolution.
   */
  async activeAt(filter: ActiveAtFilter): Promise<Statement[]> {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.ids) {
      if (filter.ids.length === 0) return [];
      clauses.push("s.id IN $ids");
      params.ids = filter.ids;
    }
    if (filter.episodeIds) {
      if (filter.episodeIds.length === 0) return [];
      clauses.push("EXISTS { MATCH (s)-[:SUPPORTED_BY]->(ev:Evidence) WHERE ev.episodeId IN $episodeIds }");
      params.episodeIds = filter.episodeIds;
    }
    if (filter.afterId) {
      clauses.push("s.id > $afterId");
      params.afterId = filter.afterId;
    }
    if (filter.subjectId) params.subjectId = filter.subjectId;
    if (filter.predicate) {
      clauses.push("s.predicate = $predicate");
      params.predicate = filter.predicate;
    }
    if (filter.modality) {
      clauses.push("s.modality = $modality");
      params.modality = filter.modality;
    }
    const paged = typeof filter.limit === "number" || filter.afterId !== undefined;
    const order = paged ? "ORDER BY s.id ASC" : "ORDER BY s.recordedAt";
    const limitClause = typeof filter.limit === "number" ? " LIMIT $limit" : "";
    if (typeof filter.limit === "number") params.limit = int(Math.trunc(filter.limit));
    const match = filter.subjectId
      ? "MATCH (s:Statement)-[:SUBJECT]->(:Entity {id: $subjectId})"
      : "MATCH (s:Statement)";
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const session = newSession(this.driver, "READ");
    let statements: Statement[];
    try {
      const { records } = await session.run(`${match}${where} RETURN s ${order}${limitClause}`, params);
      statements = records.map(toStatement);
    } finally {
      await session.close();
    }
    const events = await this.events();
    const txCutoff = filter.asOfTx ? filter.asOfTx.getTime() : null;
    return statements
      .filter((s) => {
        if (filter.asOfValid && !statementValidAt(s, filter.asOfValid)) return false;
        if (txCutoff !== null && new Date(s.recordedAt).getTime() > txCutoff) return false;
        return visibleAt(s.id, events, filter.asOfTx);
      })
      .map((s) => this.projected(s, events));
  }

  async insert(tx: ManagedTransaction, write: StatementWrite): Promise<Statement> {
    const { statement, evidence, entities } = validateStatementWrite(write);
    const episodeId = evidence[0]!.episodeId!;

    const episode = await tx.run("MATCH (ep:Episode {id: $episodeId}) RETURN ep.id AS id", { episodeId });
    if (episode.records.length === 0) throw new NotFoundError(`episode ${episodeId} does not exist`);

    if (entities.length > 0) {
      await tx.run(
        `UNWIND $entities AS ent
         MERGE (e:Entity {id: ent.id})
         ON CREATE SET e.type = ent.type, e.canonicalName = ent.canonicalName,
                       e.aliases = ent.aliases, e.status = ent.status,
                       e.createdAt = datetime(ent.createdAt), e.updatedAt = datetime(ent.updatedAt)`,
        { entities },
      );
    }

    const hash = contentHash(statement);
    const created = await tx.run(
      `MERGE (s:Statement {id: $id})
       ON CREATE SET s.subjectId = $subjectId, s.predicate = $predicate,
                     s.predicateQualifierJson = $qualifierJson,
                     s.objectKind = $objectKind, s.objectId = $objectId, s.objectValue = $objectValue,
                     s.polarity = $polarity, s.modality = $modality,
                     s.assertedBy = $assertedBy, s.epistemicStatus = $epistemicStatus,
                     s.confidence = $confidence,
                     s.extractionModel = $extractionModel, s.extractionPromptHash = $extractionPromptHash,
                     s.validFrom = CASE WHEN $validFrom IS NULL THEN null ELSE datetime($validFrom) END,
                     s.validTo = CASE WHEN $validTo IS NULL THEN null ELSE datetime($validTo) END,
                     s.timePrecision = $timePrecision, s.validity = $validity, s.validTimeZone = $validTimeZone,
                      s.embeddingModel = $embeddingModel, s.embeddingDimensions = $embeddingDimensions,
                      s.embedding = $embedding, s.embeddingStatus = $embeddingStatus,
                      s.embeddingProvider = $embeddingProvider, s.embeddingModelRevision = $embeddingModelRevision,
                      s.embeddingNormalization = $embeddingNormalization, s.embeddingInputConstructionVersion = $embeddingInputConstructionVersion,
                     s.recordedAt = datetime($recordedAt), s.status = 'active',
                     s.contentHash = $contentHash
       WITH s
       WHERE s.contentHash = $contentHash
       RETURN s`,
      {
        id: statement.id,
        subjectId: statement.subjectId,
        predicate: statement.predicate,
        qualifierJson: JSON.stringify(statement.predicateQualifier ?? {}),
        objectKind: statement.objectKind,
        objectId: statement.objectId ?? null,
        objectValue: statement.objectValue ?? null,
        polarity: statement.polarity,
        modality: statement.modality,
        assertedBy: statement.assertedBy,
        epistemicStatus: statement.epistemicStatus,
        confidence: statement.confidence,
        extractionModel: statement.extractionModel ?? null,
        extractionPromptHash: statement.extractionPromptHash ?? null,
        validFrom: statement.validFrom,
        validTo: statement.validTo,
        timePrecision: statement.timePrecision,
        validity: statement.validity,
        validTimeZone: statement.validTimeZone ?? null,
        embeddingModel: statement.embeddingModel ?? null,
        embeddingDimensions: statement.embeddingDimensions ?? null,
        embedding: statement.embedding ?? null,
        embeddingStatus: statement.embeddingStatus ?? "not_requested",
        embeddingProvider: statement.embeddingProvider ?? null,
        embeddingModelRevision: statement.embeddingModelRevision ?? null,
        embeddingNormalization: statement.embeddingNormalization ?? null,
        embeddingInputConstructionVersion: statement.embeddingInputConstructionVersion ?? null,
        recordedAt: statement.recordedAt,
        contentHash: hash,
      },
    );
    if (created.records.length === 0) {
      throw new ConflictError(`statement ${statement.id} already exists with different immutable content`);
    }

    // First-write relationship only. Slice 4 resolution may re-point SUBJECT to
    // the resolved entity; re-creating the original edge on an identical retry
    // would leave two owners. The immutable s.subjectId property is untouched.
    await tx.run(
      `MATCH (s:Statement {id: $id})
       WHERE NOT (s)-[:SUBJECT]->()
       WITH s
       MATCH (subj:Entity {id: $subjectId})
       MERGE (s)-[:SUBJECT]->(subj)`,
      { id: statement.id, subjectId: statement.subjectId },
    );
    if (statement.objectKind === "entity" && statement.objectId) {
      await tx.run(
        `MATCH (s:Statement {id: $id})
         WHERE NOT (s)-[:OBJECT]->()
         WITH s
         MATCH (obj:Entity {id: $objectId})
         MERGE (s)-[:OBJECT]->(obj)`,
        { id: statement.id, objectId: statement.objectId },
      );
    }

    const epCheck = await tx.run(
      `MATCH (ep:Episode {id: $episodeId}) RETURN ep.tombstonedAt IS NULL AS ok`,
      { episodeId },
    );
    if (epCheck.records.length === 0 || epCheck.records[0]?.get("ok") !== true) {
      throw new NotFoundError(`episode ${episodeId} does not exist or is tombstoned`);
    }

    await tx.run(
      `MATCH (s:Statement {id: $id})
       WITH s
       UNWIND $evidence AS ev
       MERGE (e:Evidence {id: ev.id})
       ON CREATE SET e.kind = ev.kind, e.episodeId = ev.episodeId,
                     e.messageExternalId = ev.messageExternalId,
                     e.spanStart = ev.spanStart, e.spanEnd = ev.spanEnd, e.quote = ev.quote
       MERGE (s)-[:SUPPORTED_BY]->(e)
       WITH s, ev
       MATCH (ep:Episode {id: ev.episodeId})
       WHERE ep.tombstonedAt IS NULL
       MERGE (ep)-[:ASSERTS]->(s)`,
      { id: statement.id, evidence },
    );

    return this.projected(toStatement(created.records[0]!), await this.events());
  }

  async updateEmbedding(
    tx: ManagedTransaction,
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
    if (update.status === "available") {
      if (!update.model || !update.dimensions || !update.embedding
        || update.dimensions !== update.embedding.length) {
        throw new ValidationError("an available embedding requires model, dimensions and vector");
      }
    }

    const target = options?.onlyIfNotCompatibleAvailableWith;
    if (target) {
      // Acquire write lock on the statement row before read/check/write to prevent
      // stale concurrent writers from overwriting a newer compatible-available result.
      const locked = await tx.run(
        `MATCH (s:Statement {id:$id}) SET s.__embedWriteGuard = true RETURN s`,
        { id },
      );
      if (locked.records.length === 0) throw new NotFoundError(`statement ${id} does not exist`);
      const current = toStatement(locked.records[0]!);
      const blocked = isCompatibleAvailableEmbedding(current, target)
        || (update.status === "available" && current.embeddingStatus === "available");
      if (blocked) {
        await tx.run(`MATCH (s:Statement {id:$id}) REMOVE s.__embedWriteGuard`, { id });
        return this.projected(current, await this.events());
      }
    }

    const { records } = await tx.run(
      `MATCH (s:Statement {id:$id})
       SET s.embeddingStatus = $status,
           s.embeddingModel = CASE WHEN $model IS NULL THEN s.embeddingModel ELSE $model END,
           s.embeddingDimensions = CASE WHEN $dimensions IS NULL THEN s.embeddingDimensions ELSE $dimensions END,
           s.embedding = CASE WHEN $embedding IS NULL THEN s.embedding ELSE $embedding END,
           s.embeddingProvider = CASE WHEN $provider IS NULL THEN s.embeddingProvider ELSE $provider END,
           s.embeddingModelRevision = CASE WHEN $modelRevision IS NULL THEN s.embeddingModelRevision ELSE $modelRevision END,
           s.embeddingNormalization = CASE WHEN $normalization IS NULL THEN s.embeddingNormalization ELSE $normalization END,
           s.embeddingInputConstructionVersion = CASE WHEN $inputConstructionVersion IS NULL THEN s.embeddingInputConstructionVersion ELSE $inputConstructionVersion END
       REMOVE s.__embedWriteGuard
       RETURN s`,
      {
        id,
        status: update.status,
        model: update.model ?? null,
        dimensions: update.dimensions ?? null,
        embedding: update.embedding ?? null,
        provider: update.provider ?? null,
        modelRevision: update.modelRevision ?? null,
        normalization: update.normalization ?? null,
        inputConstructionVersion: update.inputConstructionVersion ?? null,
      },
    );
    if (records.length === 0) throw new NotFoundError(`statement ${id} does not exist`);
    return this.projected(toStatement(records[0]!), await this.events());
  }
}
