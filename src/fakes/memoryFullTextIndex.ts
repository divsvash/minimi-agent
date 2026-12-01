import type { FullTextIndex, StatementStore } from "../contracts/ports.js";
import type { Statement } from "../contracts/schemas.js";

/**
 * Deliberately naive offline twin: substring matching only. It never claims
 * BM25 or Lucene semantics; those live in the Neo4j implementation.
 */
export class InMemoryFullTextIndex implements FullTextIndex {
  constructor(private readonly statements: StatementStore<object>) {}

  async searchStatements(text: string, limit: number): Promise<{ id: string; score: number }[]> {
    const q = text.trim().toLowerCase();
    if (!q) return [];
    const pool = "allStatements" in this.statements
      ? await (this.statements as unknown as { allStatements(): Promise<Statement[]> }).allStatements()
      : await this.statements.activeAt({});
    return (await Promise.all(
      pool.map(async (s) => {
        const haystack = [
          s.predicate,
          s.objectValue === undefined ? "" : String(s.objectValue),
          Object.values(s.predicateQualifier ?? {}).join(" "),
        ].join(" ").toLowerCase();
        return haystack.includes(q) ? { id: s.id, score: 1 } : null;
      }),
    ))
      .filter((hit): hit is { id: string; score: number } => hit !== null)
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, limit);
  }
}
