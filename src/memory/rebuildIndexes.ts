import type { Driver, ManagedTransaction } from "neo4j-driver";
import type { JobLedger } from "../jobs/ledger.js";
import type { StatementStore, VectorIndexConfig } from "../contracts/ports.js";
import { Neo4jVectorIndex } from "./neo4jVectorIndex.js";
import { newSession } from "../interfaces/neo4j.js";
import {
  embeddingWorkPayload,
  embeddingWorkTarget,
  isCompatibleAvailableEmbedding,
} from "../jobs/embeddingWork.js";

export interface RebuildResult {
  index: string;
  scanned: number;
  enqueued: number;
  repaired: number;
  nextAfterId: string | null;
  done: boolean;
}

/**
 * Bounded, deterministic embedding reconciliation/rebuild.
 * - Scans active statements by id cursor (no full-graph load).
 * - Reuses the exact Phase B compatibility rule.
 * - Enqueues only missing/incompatible work; compatible-available is untouched.
 * - Repairs are idempotent (canonical work key + conditional enqueue revive).
 * - Statement pending + job enqueue happen in the same tx for each repair.
 */
export async function rebuildVectorIndexes(input: {
  driver: Driver;
  statements: StatementStore<ManagedTransaction>;
  ledger: JobLedger;
  config: VectorIndexConfig;
  /** Provider identity used in work identity (e.g. "hosted", "local"). */
  provider: string;
  modelRevision?: string | null;
  normalization?: string | null;
  inputConstructionVersion?: string;
  /** Legacy alias for maxInspected. */
  limit?: number;
  afterId?: string;
  maxInspected?: number;
  maxRepairs?: number;
  pageSize?: number;
}): Promise<RebuildResult> {
  const index = new Neo4jVectorIndex(input.driver, input.config);
  await index.ensureIndex();

  const maxInspected = Math.max(0, input.maxInspected ?? input.limit ?? 200);
  const maxRepairs = Math.max(0, input.maxRepairs ?? maxInspected);
  const pageSize = Math.max(1, Math.min(input.pageSize ?? 50, maxInspected || 50));

  const target = embeddingWorkTarget({
    provider: input.provider,
    model: input.config.model,
    modelRevision: input.modelRevision ?? null,
    dimensions: input.config.dimensions,
    normalization: input.normalization ?? "none",
    inputConstructionVersion: input.inputConstructionVersion ?? "statement-v1",
  });

  let scanned = 0;
  let repaired = 0;
  let afterId = input.afterId;
  let done = false;

  while (scanned < maxInspected && repaired < maxRepairs) {
    const remainingInspect = maxInspected - scanned;
    const batchLimit = Math.min(pageSize, remainingInspect);
    const page = await input.statements.activeAt({ afterId, limit: batchLimit });
    if (page.length === 0) {
      done = true;
      break;
    }

    for (const statement of page) {
      afterId = statement.id; // advance cursor to every inspected statement (no skips on early stop)
      scanned += 1;

      if (isCompatibleAvailableEmbedding(statement, target)) {
        if (scanned >= maxInspected || repaired >= maxRepairs) break;
        continue;
      }

      const work = embeddingWorkPayload(statement.id, target);
      const session = newSession(input.driver, "WRITE");
      try {
        const didRepair = await session.executeWrite(async (tx) => {
          // Recheck inside tx to avoid downgrading a concurrent compatible-available result.
          const fresh = await input.statements.byId(statement.id);
          if (isCompatibleAvailableEmbedding(fresh, target)) return false;
          await input.statements.updateEmbedding(
            tx,
            statement.id,
            { status: "pending" },
            { onlyIfNotCompatibleAvailableWith: target },
          );
          await input.ledger.enqueueInTx(tx, "embed", work.payload, work.key);
          return true;
        });
        if (didRepair) repaired += 1;
      } finally {
        await session.close();
      }

      if (scanned >= maxInspected || repaired >= maxRepairs) break;
    }

    const stoppedByBound = scanned >= maxInspected || repaired >= maxRepairs;
    if (stoppedByBound) {
      // There may be more rows; cursor is resumable (do not claim done).
      break;
    }
    if (page.length < batchLimit) {
      done = true;
      break;
    }
  }

  // If we never entered loop because maxInspected is 0, determine done by probing.
  if (maxInspected === 0) {
    const probe = await input.statements.activeAt({ afterId, limit: 1 });
    done = probe.length === 0;
  }

  return {
    index: index.indexName,
    scanned,
    enqueued: repaired,
    repaired,
    nextAfterId: afterId ?? null,
    done,
  };
}
