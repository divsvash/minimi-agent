import type { Driver } from "neo4j-driver";
import { newSession } from "../interfaces/neo4j.js";
import type { FullTextIndex } from "../contracts/ports.js";

/**
 * Explicit Neo4j full-text query over the `statement_text` index. The Lucene
 * query is a single quoted phrase so user input cannot inject query syntax.
 */
export class Neo4jFullTextIndex implements FullTextIndex {
  constructor(private readonly driver: Driver) {}

  async searchStatements(text: string, limit: number): Promise<{ id: string; score: number }[]> {
    const escaped = text.trim().replace(/[\p{P}\p{S}]/gu, " ").replace(/\s+/g, " ").trim();
    if (!escaped) return [];
    const session = newSession(this.driver, "READ");
    try {
      const { records } = await session.run(
        `CALL db.index.fulltext.queryNodes('statement_text', $q)
         YIELD node AS s, score
         RETURN s.id AS id, score
         ORDER BY score DESC, id ASC
         LIMIT toInteger($limit)`,
        { q: `"${escaped}"`, limit },
      );
      return records.map((r) => ({ id: String(r.get("id")), score: Number(r.get("score")) }));
    } finally {
      await session.close();
    }
  }
}
