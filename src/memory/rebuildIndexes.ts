import type { ManagedTransaction } from "neo4j-driver";
import type { JobLedger } from "../jobs/ledger.js";
import type { StatementStore, VectorIndexConfig } from "../contracts/ports.js";
import { Neo4jVectorIndex } from "./neo4jVectorIndex.js";
import type { Driver } from "neo4j-driver";
import { embeddingWorkPayload, embeddingWorkTarget } from "../jobs/embeddingWork.js";

export interface RebuildResult {
  index: string;
  scanned: number;
  enqueued: number;
}

/**
 * Versioned index rebuild/re-embedding. Compatible statements are left alone;
 * missing or incompatible derived embeddings are re-enqueued under stable keys.
 */
export async function rebuildVectorIndexes(input: {
  driver: Driver;
  statements: StatementStore<ManagedTransaction>;
  ledger: JobLedger;
  config: VectorIndexConfig;
  /** Provider identity used in work identity (e.g. "hosted", "local"). */
  provider?: string;
  modelRevision?: string | null;
  normalization?: string | null;
  inputConstructionVersion?: string;
  limit?: number;
}): Promise<RebuildResult> {
  const index = new Neo4jVectorIndex(input.driver, input.config);
  await index.ensureIndex();
  const statements = await input.statements.activeAt({});
  const limit = Math.max(1, input.limit ?? 200);
  let enqueued = 0;
  const target = embeddingWorkTarget({
    provider: input.provider ?? "unknown",
    model: input.config.model,
    modelRevision: input.modelRevision ?? null,
    dimensions: input.config.dimensions,
    normalization: input.normalization ?? "none",
    inputConstructionVersion: input.inputConstructionVersion ?? "statement-v1",
  });
  for (const statement of statements.slice(0, limit)) {
    const compatible = statement.embeddingStatus === "available"
      && statement.embeddingModel === input.config.model
      && statement.embeddingDimensions === input.config.dimensions
      && Array.isArray(statement.embedding)
      && statement.embedding.length === input.config.dimensions;
    if (compatible) continue;
    const work = embeddingWorkPayload(statement.id, target);
    await input.ledger.enqueue("embed", work.payload, work.key);
    enqueued += 1;
  }
  return { index: index.indexName, scanned: Math.min(statements.length, limit), enqueued };
}
