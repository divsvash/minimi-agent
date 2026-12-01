import type { Driver } from "neo4j-driver";
import { newSession } from "../interfaces/neo4j.js";
import type { VectorIndex, VectorIndexConfig } from "../contracts/ports.js";
import { validateEmbedding } from "../retrieval/vectorConfig.js";

/**
 * Neo4j native vector index. The index is created with the CALLER's explicit
 * model/dimension configuration — no dimension is inferred from a fake.
 */
export class Neo4jVectorIndex implements VectorIndex {
  readonly available = true;

  constructor(
    private readonly driver: Driver,
    readonly config: VectorIndexConfig,
  ) {}

  async ensureIndex(): Promise<void> {
    const cypher =
      "CREATE VECTOR INDEX statement_embedding IF NOT EXISTS FOR (s:Statement) ON (s.embedding) " +
      "OPTIONS {indexConfig: {`vector.dimensions`: __DIM__, `vector.similarity_function`: 'cosine'}}"
        .replace("__DIM__", String(this.config.dimensions));
    const session = newSession(this.driver, "WRITE");
    try {
      await session.run(cypher);
    } finally {
      await session.close();
    }
  }

  async query(embedding: number[], limit: number): Promise<{ id: string; score: number }[]> {
    validateEmbedding(this.config, this.config.model, embedding);
    const session = newSession(this.driver, "READ");
    try {
      const { records } = await session.run(
        `CALL db.index.vector.queryNodes('statement_embedding', toInteger($limit), $vector)
         YIELD node AS s, score
         RETURN s.id AS id, score
         ORDER BY score DESC, id ASC`,
        { limit, vector: embedding },
      );
      return records.map((r) => ({ id: String(r.get("id")), score: Number(r.get("score")) }));
    } finally {
      await session.close();
    }
  }
}
