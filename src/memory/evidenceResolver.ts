import type { Driver } from "neo4j-driver";
import { newSession } from "../interfaces/neo4j.js";
import type { EvidenceResolver } from "../contracts/ports.js";
import type { Episode, Evidence, ResolvedEvidence } from "../contracts/schemas.js";

const iso = (value: unknown): string => {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "toString" in value) {
    const text = String(value);
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
  }
  return "";
};

/** Resolves SUPPORTED_BY evidence and its episode, validating the UTF-16 span. */
export class Neo4jEvidenceResolver implements EvidenceResolver {
  constructor(private readonly driver: Driver) {}

  async resolve(statementIds: string[]): Promise<ResolvedEvidence[]> {
    if (statementIds.length === 0) return [];
    const session = newSession(this.driver, "READ");
    try {
      const { records } = await session.run(
        `MATCH (s:Statement)-[:SUPPORTED_BY]->(ev:Evidence)
         WHERE s.id IN $ids
         OPTIONAL MATCH (ep:Episode {id: ev.episodeId})
         RETURN s.id AS statementId, properties(ev) AS ev, properties(ep) AS ep`,
        { ids: statementIds },
      );
      return records.map((record): ResolvedEvidence => {
        const statementId = String(record.get("statementId"));
        const ev = record.get("ev") as Record<string, unknown>;
        const ep = record.get("ep") as Record<string, unknown> | null;
        const evidence: Evidence = {
          id: String(ev.id),
          kind: ev.kind as Evidence["kind"],
          episodeId: ev.episodeId === undefined ? undefined : String(ev.episodeId),
          messageExternalId: ev.messageExternalId === undefined ? undefined : String(ev.messageExternalId),
          spanStart: ev.spanStart === undefined ? undefined : Number(ev.spanStart),
          spanEnd: ev.spanEnd === undefined ? undefined : Number(ev.spanEnd),
          quote: ev.quote === undefined ? undefined : String(ev.quote),
          url: ev.url === undefined ? undefined : String(ev.url),
          accessedAt: ev.accessedAt === undefined ? undefined : iso(ev.accessedAt),
          captureId: ev.captureId === undefined ? undefined : String(ev.captureId),
        };
        const episode: Episode = {
          id: String(ep?.id ?? evidence.episodeId ?? ""),
          externalId: String(ep?.externalId ?? ""),
          sessionId: String(ep?.sessionId ?? ""),
          seq: Number(ep?.seq ?? 0),
          role: (ep?.role as Episode["role"]) ?? "user",
          text: String(ep?.text ?? ""),
          occurredAt: iso(ep?.occurredAt),
          precision: (ep?.precision as Episode["precision"]) ?? "unknown",
          tz: String(ep?.tz ?? "UTC"),
          source: (ep?.source as Episode["source"]) ?? "chat",
          createdAt: iso(ep?.createdAt),
        };
        const start = evidence.spanStart;
        const end = evidence.spanEnd;
        const exact = start !== undefined && end !== undefined
          && episode.text.slice(start, end) === evidence.quote;
        return {
          statementId,
          evidence,
          episode,
          exact,
          quote: evidence.quote ?? "",
        };
      });
    } finally {
      await session.close();
    }
  }
}
