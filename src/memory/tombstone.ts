import type { Driver } from "neo4j-driver";
import { newSession } from "../interfaces/neo4j.js";
import { NotFoundError } from "../core/errors.js";

export interface TombstoneResult {
  episodeId: string;
  tombstoned: boolean; // false when already tombstoned (idempotent)
  redactedStatements: string[];
}

/**
 * GDPR-style tombstone/redaction for an episode.
 *
 * Semantics (defensible, minimal): the Episode node is retained as a provenance
 * envelope but its raw text is redacted and it is marked tombstoned. Statements
 * that are evidenced ONLY by this episode receive an append-only `retracted`
 * lifecycle event (no content mutation, no hard delete). Statements with other
 * evidence are left intact. Derived embeddings are nulled.
 *
 * Privacy redaction action (explicitly requested), not ordinary content mutation.
 * Provenance IDs/timestamps are preserved.
 *
 * Safety: single write tx; episode claim is atomic (`WHERE e.tombstonedAt IS NULL`);
 * lifecycle events are MERGEd by deterministic id to avoid duplicates on retry/race.
 */
export async function tombstoneEpisode(driver: Driver, input: { episodeId: string; reason: string; actor?: string; at?: string }): Promise<TombstoneResult> {
  const at = input.at ?? new Date().toISOString();
  const actor = input.actor ?? "system";
  const session = newSession(driver, "WRITE");
  try {
    return await session.executeWrite(async (tx) => {
      // Atomic claim: take write lock via SET then evaluate in same tx (no APOC).
      const claim = await tx.run(
        `MATCH (e:Episode {id: $id})
         SET e.__tombstoneLock = coalesce(e.__tombstoneLock, 0) + 1
         WITH e, (e.tombstonedAt IS NULL) AS canClaim
         SET e.tombstonedAt = CASE WHEN canClaim THEN datetime($at) ELSE e.tombstonedAt END,
             e.tombstoneReason = CASE WHEN canClaim THEN $reason ELSE e.tombstoneReason END,
             e.text = CASE WHEN canClaim THEN '[redacted]' ELSE e.text END,
             e.embedding = CASE WHEN canClaim THEN null ELSE e.embedding END,
             e.embeddingStatus = CASE WHEN canClaim THEN 'failed' ELSE e.embeddingStatus END,
             e.embeddingError = CASE WHEN canClaim THEN 'tombstoned' ELSE e.embeddingError END
         REMOVE e.__tombstoneLock
         RETURN e.id AS id, canClaim`,
        { id: input.episodeId, at, reason: input.reason },
      );

      const claimRec = claim.records[0];
      if (!claimRec) throw new NotFoundError(`episode not found: ${input.episodeId}`);
      if (!claimRec.get("canClaim")) {
        return { episodeId: input.episodeId, tombstoned: false, redactedStatements: [] };
      }

      // Find statements exclusively evidenced by this episode.
      const stRes = await tx.run(
        `MATCH (s:Statement)-[:SUPPORTED_BY]->(ev:Evidence {episodeId: $id})
         WITH s, collect(ev) AS evs
         WHERE NOT EXISTS {
           MATCH (s)-[:SUPPORTED_BY]->(other:Evidence)
           WHERE other.episodeId <> $id
         }
         RETURN s.id AS id`,
        { id: input.episodeId },
      );
      const statementIds = stRes.records.map((r) => String(r.get("id")));

      // Append-only retraction events for exclusively-evidenced statements.
      // MERGE by deterministic id prevents duplicates on retry/concurrent replay.
      for (const sid of statementIds) {
        await tx.run(
          `MATCH (s:Statement {id: $sid})
           MERGE (le:LifecycleEvent {id: $eid})
           ON CREATE SET le.kind = 'retracted', le.targetId = $sid, le.replacementId = null,
             le.at = datetime($at), le.actor = $actor, le.reason = $reason, le.planHash = $planHash
           MERGE (s)-[:HAS_LIFECYCLE_EVENT]->(le)
           SET s.status = 'retracted', s.embedding = null, s.embeddingStatus = 'failed', s.embeddingModel = null, s.embeddingError = 'tombstoned'`,
          { sid, eid: `tombstone:${input.episodeId}:${sid}`, at, actor, reason: input.reason, planHash: `tombstone:episode:${input.episodeId}` },
        );
      }

      // Redact evidence quote text for this episode's evidence nodes.
      await tx.run(
        `MATCH (ev:Evidence {episodeId: $id})
         SET ev.quote = '[redacted]'`,
        { id: input.episodeId },
      );

      return { episodeId: input.episodeId, tombstoned: true, redactedStatements: statementIds };
    });
  } finally {
    await session.close();
  }
}
