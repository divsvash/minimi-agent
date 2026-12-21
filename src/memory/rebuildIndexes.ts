import type { ManagedTransaction } from "neo4j-driver";
import { ids } from "../core/ids.js";
import type { JobLedger } from "../jobs/ledger.js";
import type { StatementStore, VectorIndexConfig } from "../contracts/ports.js";
import { Neo4jVectorIndex } from "./neo4jVectorIndex.js";
import type { Driver } from "neo4j-driver";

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
  inputConstructionVersion?: string;
  limit?: number;
}): Promise<RebuildResult> {
  const index = new Neo4jVectorIndex(input.driver, input.config);
  await index.ensureIndex();
  const statements = await input.statements.activeAt({});
  const limit = Math.max(1, input.limit ?? 200);
  let enqueued = 0;
  for (const statement of statements.slice(0, limit)) {
    const compatible = statement.embeddingStatus === "available"
      && statement.embeddingModel === input.config.model
      && statement.embeddingDimensions === input.config.dimensions
      && Array.isArray(statement.embedding)
      && statement.embedding.length === input.config.dimensions;
    if (compatible) continue;
    const payload = {
      statementIds: [statement.id],
      model: input.config.model,
      dimensions: input.config.dimensions,
      inputConstructionVersion: input.inputConstructionVersion ?? "statement-v1",
    };
    await input.ledger.enqueue(
      "embed", payload,
      `embed:${ids.sha256(JSON.stringify(payload))}`,
    );
    enqueued += 1;
  }
  return { index: index.indexName, scanned: Math.min(statements.length, limit), enqueued };
}
