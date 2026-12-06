import type { Driver, ManagedTransaction } from "neo4j-driver";
import { newSession } from "../interfaces/neo4j.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type { ObservationStore, ResearchOutcome } from "../contracts/ports.js";
import type { Capture, NormalizedValue, Observation } from "../contracts/schemas.js";
import { canSupersede } from "../research/lineage.js";

const iso = (value: unknown): string => {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return "";
};
const json = (value: unknown): string => JSON.stringify(value ?? null);
const parse = <T>(value: unknown): T | undefined => {
  if (typeof value !== "string") return undefined;
  try { return JSON.parse(value) as T; } catch { return undefined; }
};

/** Neo4j authoritative research store. All writes take the caller's fenced tx. */
export class Neo4jObservationStore implements ObservationStore<ManagedTransaction> {
  constructor(private readonly driver: Driver) {}

  private async read<T>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
    const session = newSession(this.driver, "READ");
    try {
      const { records } = await session.run(cypher, params);
      return records.map((r) => r.get(0) as T);
    } finally {
      await session.close();
    }
  }

  async byId(id: string): Promise<Observation | null> {
    const rows = await this.read<Record<string, unknown>>(
      "MATCH (o:Observation {id:$id}) RETURN properties(o) AS p", { id },
    );
    return rows[0] ? toObservation(rows[0]) : null;
  }

  async byObsKey(obsKey: string): Promise<Observation | null> {
    const rows = await this.read<Record<string, unknown>>(
      "MATCH (o:Observation {obsKey:$key}) RETURN properties(o) AS p", { key: obsKey },
    );
    return rows[0] ? toObservation(rows[0]) : null;
  }

  async latestFor(subjectId: string, attribute: string, dimensions?: Record<string, string>): Promise<Observation | null> {
    const rows = await this.read<Record<string, unknown>>(
      `MATCH (o:Observation {subjectId:$subjectId, attribute:$attribute})
       WHERE $dims IS NULL OR ALL(k IN keys($dims) WHERE o.dimensionsJson CONTAINS k)
       RETURN properties(o) AS p ORDER BY o.recordedAt DESC, o.id DESC LIMIT 1`,
      { subjectId, attribute, dims: dimensions ?? null },
    );
    if (!rows[0]) return null;
    const found = toObservation(rows[0]);
    return dimensions && !Object.entries(dimensions).every(([k, v]) => found.dimensions[k] === v) ? null : found;
  }

  async history(subjectId: string, attribute: string): Promise<Observation[]> {
    const rows = await this.read<Record<string, unknown>>(
      `MATCH (o:Observation {subjectId:$subjectId, attribute:$attribute})
       RETURN properties(o) AS p ORDER BY o.sourceEffectiveAt, o.id`,
      { subjectId, attribute },
    );
    return rows.map(toObservation);
  }

  async capturesFor(observationId: string): Promise<Capture[]> {
    const rows = await this.read<Record<string, unknown>>(
      "MATCH (c:Capture)-[:OBSERVED]->(o:Observation {id:$id}) RETURN properties(c) AS p ORDER BY c.fetchedAt",
      { id: observationId },
    );
    return rows.map(toCapture);
  }

  async insertObservation(
    tx: ManagedTransaction,
    observation: Observation,
    subjectId: string,
    options: {
      supersededBy?: { previousId: string; detectedAt: Date; researchRunId: string; reason: string };
      conflictsWith?: string[];
      captureId?: string;
    } = {},
  ): Promise<Observation> {
    // Dedup happens INSIDE the fenced transaction with MERGE on the unique
    // obsKey. A concurrent identical job resolves to the existing observation
    // instead of racing a CREATE and failing on the uniqueness constraint.
    if (options.supersededBy) {
      const previous = await this.byId(options.supersededBy.previousId);
      if (!previous) throw new NotFoundError("superseded observation does not exist");
      if (!canSupersede({ previous, successor: observation })) {
        throw new ValidationError("supersession requires same lineage, a genuine replacement and a non-older source date");
      }
    }
    const s = observation.source;
    const { records } = await tx.run(
      `MERGE (o:Observation {obsKey:$obsKey})
       ON CREATE SET o.id=$id, o.sourceId=$sourceId, o.subjectId=$subjectId,
                     o.attribute=$attribute, o.dimensionsJson=$dimensionsJson, o.valueJson=$valueJson,
                     o.unit=$unit, o.sourceEffectiveAt=$effective, o.sourcePublishedAt=$published,
                     o.recordedAt=$recorded, o.sourceUrl=$sourceUrl, o.sourceTitle=$sourceTitle,
                     o.sourcePublisher=$sourcePublisher, o.sourcePublishedAt=$sourcePublished,
                     o.sourceAccessedAt=$accessed, o.extractionMethod=$method,
                     o.extractionConfidence=$confidence, o.obsNormVersion=$version
       WITH o
       OPTIONAL MATCH (e:Entity {id:$subjectId})
       WITH o, e
       FOREACH (_ IN CASE WHEN e IS NULL THEN [] ELSE [1] END | MERGE (o)-[:OBSERVES]->(e))
       RETURN properties(o) AS p, o.id = $id AS created`,
      {
        id: observation.id, obsKey: observation.obsKey, sourceId: observation.sourceId, subjectId,
        attribute: observation.attribute, dimensionsJson: json(observation.dimensions),
        valueJson: json(observation.value), unit: observation.unit ?? null,
        effective: observation.sourceEffectiveAt, published: observation.sourcePublishedAt,
        recorded: observation.recordedAt, sourceUrl: s.url, sourceTitle: s.title,
        sourcePublisher: s.publisher, sourcePublished: s.publishedAt ?? null,
        accessed: s.accessedAt, method: observation.extractionMethod,
        confidence: observation.extractionConfidence, version: observation.obsNormVersion,
      },
    );
    const row = records[0]!;
    const stored = toObservation(row.get("p") as Record<string, unknown>);
    const created = Boolean(row.get("created"));
    if (created && options.supersededBy) {
      await tx.run(
        `MATCH (old:Observation {id:$old}), (new:Observation {id:$id})
         MERGE (old)-[:SUPERSEDED_BY {detectedAt:datetime($at), researchRunId:$run, reason:$reason}]->(new)`,
        {
          old: options.supersededBy.previousId, id: stored.id,
          at: options.supersededBy.detectedAt.toISOString(),
          run: options.supersededBy.researchRunId, reason: options.supersededBy.reason,
        },
      );
    }
    if (created) {
      for (const otherId of options.conflictsWith ?? []) {
        await tx.run(
          "MATCH (a:Observation {id:$id}), (b:Observation {id:$other}) MERGE (a)-[:CONFLICTS_WITH]->(b)",
          { id: stored.id, other: otherId },
        );
      }
    }
    if (options.captureId) {
      await tx.run(
        "MATCH (c:Capture {id:$capture}), (o:Observation {id:$id}) MERGE (c)-[:OBSERVED]->(o)",
        { capture: options.captureId, id: stored.id },
      );
    }
    return stored;
  }

  async recordCapture(tx: ManagedTransaction, capture: Capture, observedObservationId?: string): Promise<void> {
    if (capture.outcome !== "ok" && observedObservationId) {
      throw new ValidationError("a failed fetch cannot observe an observation");
    }
    await tx.run(
      `MERGE (c:Capture {id:$id})
       ON CREATE SET c.fetchedAt=datetime($fetched), c.sourceId=$sourceId, c.sourceUrl=$url,
                     c.finalUrl=$finalUrl, c.outcome=$outcome, c.httpStatus=$status,
                     c.errorKind=$error, c.bodyHash=$hash, c.extractedFieldHashesJson=$fields, c.jobId=$job`,
      {
        id: capture.id, fetched: capture.fetchedAt, sourceId: capture.sourceId,
        url: capture.sourceUrl, finalUrl: capture.finalUrl ?? null, outcome: capture.outcome,
        status: capture.httpStatus ?? null, error: capture.errorKind ?? null,
        hash: capture.bodyHash ?? null, fields: json(capture.extractedFieldHashes ?? {}), job: capture.jobId,
      },
    );
    if (observedObservationId) {
      await tx.run(
        "MATCH (c:Capture {id:$capture}), (o:Observation {id:$id}) MERGE (c)-[:OBSERVED]->(o)",
        { capture: capture.id, id: observedObservationId },
      );
    }
  }

  async recordRun(tx: ManagedTransaction, outcome: ResearchOutcome): Promise<void> {
    const r = outcome.run;
    await tx.run(
      `MERGE (r:ResearchRun {id:$id})
       ON CREATE SET r.entity=$entity, r.attribute=$attribute, r.dimensionsJson=$dims,
                     r.queriesJson=$queries, r.startedAt=datetime($started), r.completedAt=datetime($completed),
                     r.attemptsJson=$attempts, r.verdict=$verdict, r.reason=$reason,
                     r.comparisonJson=$comparison, r.baselineId=$baseline, r.currentId=$current`,
      {
        id: r.id, entity: r.entity, attribute: r.attribute, dims: json(r.dimensions),
        queries: json(r.queries), started: r.startedAt, completed: r.completedAt ?? r.startedAt,
        attempts: json(r.attempts), verdict: outcome.verdict, reason: outcome.reason ?? null,
        comparison: json(outcome.comparison ?? null),
        baseline: outcome.baseline?.id ?? null, current: outcome.current?.id ?? null,
      },
    );
  }
}

function toObservation(p: Record<string, unknown>): Observation {
  return {
    id: String(p.id), obsKey: String(p.obsKey), sourceId: String(p.sourceId ?? ""),
    attribute: String(p.attribute), dimensions: parse<Record<string, string>>(p.dimensionsJson) ?? {},
    value: (parse<NormalizedValue>(p.valueJson) ?? "") as NormalizedValue,
    unit: p.unit === undefined || p.unit === null ? undefined : String(p.unit),
    sourceEffectiveAt: p.sourceEffectiveAt === null || p.sourceEffectiveAt === undefined ? null : iso(p.sourceEffectiveAt),
    sourcePublishedAt: p.sourcePublishedAt === null || p.sourcePublishedAt === undefined ? null : iso(p.sourcePublishedAt),
    recordedAt: iso(p.recordedAt),
    source: {
      url: String(p.sourceUrl ?? ""), title: String(p.sourceTitle ?? ""),
      publisher: String(p.sourcePublisher ?? ""),
      publishedAt: p.sourcePublished === null || p.sourcePublished === undefined ? undefined : iso(p.sourcePublished),
      accessedAt: iso(p.sourceAccessedAt),
    },
    extractionMethod: p.extractionMethod as Observation["extractionMethod"],
    extractionConfidence: Number(p.extractionConfidence),
    obsNormVersion: Number(p.obsNormVersion ?? 1),
  };
}

function toCapture(p: Record<string, unknown>): Capture {
  return {
    id: String(p.id), fetchedAt: iso(p.fetchedAt), sourceId: String(p.sourceId ?? ""),
    sourceUrl: String(p.sourceUrl), finalUrl: p.finalUrl == null ? undefined : String(p.finalUrl),
    outcome: p.outcome as Capture["outcome"],
    httpStatus: p.httpStatus == null ? undefined : Number(p.httpStatus),
    errorKind: p.errorKind == null ? undefined : String(p.errorKind),
    bodyHash: p.bodyHash == null ? undefined : String(p.bodyHash),
    extractedFieldHashes: parse<Record<string, string>>(p.extractedFieldHashesJson) ?? undefined,
    jobId: String(p.jobId),
  };
}
