import type { VectorIndex, VectorIndexConfig } from "../contracts/ports.js";
import { cosineSimilarity, validateEmbedding } from "../retrieval/vectorConfig.js";

/**
 * Deterministic offline vector leg. It is available ONLY when fixtures supply
 * embeddings; without them the leg says so explicitly rather than faking
 * semantic similarity.
 */
export class InMemoryVectorIndex implements VectorIndex {
  constructor(
    readonly config: VectorIndexConfig,
    private readonly vectors: Record<string, number[]> = {},
  ) {}

  get available(): boolean {
    return Object.keys(this.vectors).length > 0;
  }

  async ensureIndex(): Promise<void> {
    // No physical index offline; vectors are supplied by the fixture.
  }

  async query(embedding: number[], limit: number): Promise<{ id: string; score: number }[]> {
    if (!this.available) return [];
    validateEmbedding(this.config, this.config.model, embedding);
    return Object.entries(this.vectors)
      .map(([id, vector]) => ({ id, score: cosineSimilarity(embedding, vector) }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, limit);
  }
}
