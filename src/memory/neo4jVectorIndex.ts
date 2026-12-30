import type { Driver } from "neo4j-driver";
import { newSession } from "../interfaces/neo4j.js";
import type { VectorIndex, VectorIndexConfig } from "../contracts/ports.js";
import { validateEmbedding } from "../retrieval/vectorConfig.js";

const slug = (model: string): string => model.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

/**
 * Neo4j native vector index. The index name is model/dimension-versioned so
 * incompatible embedding spaces cannot silently share one index. `available`
 * is true only after ensureIndex() succeeds.
 */
export class Neo4jVectorIndex implements VectorIndex {
  private ready = false;

  constructor(
    private readonly driver: Driver,
    readonly config: VectorIndexConfig,
  ) {}

  get available(): boolean {
    return this.ready;
  }

  get indexName(): string {
    return `statement_embedding_${slug(this.config.model)}_${this.config.dimensions}`;
  }

  async ensureIndex(): Promise<void> {
    if (!this.config.model || this.config.dimensions <= 0) {
      throw new Error("vector index requires an explicit model and positive dimension");
    }
    const cypher =
      `CREATE VECTOR INDEX ${this.indexName} IF NOT EXISTS FOR (s:Statement) ON (s.embedding) ` +
      "OPTIONS {indexConfig: {`vector.dimensions`: " + String(this.config.dimensions)
      + ", `vector.similarity_function`: 'cosine'}}";
    const session = newSession(this.driver, "WRITE");
    try {
      await session.run(cypher);
      this.ready = true;
    } catch (err) {
      // Concurrent CREATE INDEX IF NOT EXISTS can race in Neo4j; equivalent-index means the goal is satisfied.
      const msg = err instanceof Error ? err.message : String(err);
      if (/already exists|equivalent index/i.test(msg)) {
        this.ready = true;
      } else {
        throw err;
      }
    } finally {
      await session.close();
    }
  }

  async query(embedding: number[], limit: number): Promise<{ id: string; score: number }[]> {
    validateEmbedding(this.config, this.config.model, embedding);
    if (!this.ready) return [];
    const session = newSession(this.driver, "READ");
    try {
      const { records } = await session.run(
        `CALL db.index.vector.queryNodes($index, toInteger($limit), $vector)
         YIELD node AS s, score
         WHERE s.embedding IS NOT NULL
           AND s.embeddingModel = $model
           AND s.embeddingDimensions = $dimensions
         RETURN s.id AS id, score
         ORDER BY score DESC, id ASC`,
        {
          index: this.indexName, limit, vector: embedding,
          model: this.config.model, dimensions: this.config.dimensions,
        },
      );
      return records.map((r) => ({ id: String(r.get("id")), score: Number(r.get("score")) }));
    } finally {
      await session.close();
    }
  }
}
