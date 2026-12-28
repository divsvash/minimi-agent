import type { Driver } from "neo4j-driver";
import { newSession } from "../interfaces/neo4j.js";

export interface MemoryCheckIssue {
  code: string;
  message: string;
  count: number;
  sampleIds?: string[];
}

export interface MemoryCheckResult {
  ok: boolean;
  issues: MemoryCheckIssue[];
  checks: string[];
}

async function countQuery(driver: Driver, cypher: string, params: Record<string, unknown> = {}): Promise<{ count: number; ids: string[] }> {
  const session = newSession(driver, "READ");
  try {
    const res = await session.run(cypher, params);
    const row = res.records[0]?.toObject() as { count?: number | { toNumber?: () => number }; ids?: string[] } | undefined;
    const raw = row?.count;
    const count = typeof raw === "number" ? raw : typeof raw?.toNumber === "function" ? raw.toNumber() : Number(raw ?? 0);
    const ids = Array.isArray(row?.ids) ? row!.ids.filter((x): x is string => typeof x === "string") : [];
    return { count, ids };
  } finally {
    await session.close();
  }
}

async function runCheck(driver: Driver, checks: string[], issues: MemoryCheckIssue[], code: string, message: string, cypher: string): Promise<void> {
  checks.push(code);
  const { count, ids } = await countQuery(driver, cypher);
  if (count > 0) issues.push({ code, message, count, ...(ids.length ? { sampleIds: ids.slice(0, 10) } : {}) });
}

/**
 * Validates referential + temporal invariants (Slice 11 / architecture).
 * Read-only; no mutations.
 */
export async function memoryCheck(driver: Driver): Promise<MemoryCheckResult> {
  const issues: MemoryCheckIssue[] = [];
  const checks: string[] = [];

  await runCheck(driver, checks, issues,
    "statement_missing_evidence",
    "Every Statement must have at least one Evidence link",
    `MATCH (s:Statement)
     WHERE NOT (s)-[:SUPPORTED_BY]->(:Evidence)
     RETURN count(s) AS count, collect(s.id)[0..10] AS ids`);

  await runCheck(driver, checks, issues,
    "evidence_missing_episode",
    "Episode-span Evidence must reference an existing Episode",
    `MATCH (e:Evidence)
     WHERE e.kind = 'episode_span' AND (e.episodeId IS NULL OR NOT EXISTS { MATCH (:Episode {id: e.episodeId}) })
     RETURN count(e) AS count, collect(e.id)[0..10] AS ids`);

  await runCheck(driver, checks, issues,
    "valid_to_before_valid_from",
    "Statement validTo must not be before validFrom",
    `MATCH (s:Statement)
     WHERE s.validFrom IS NOT NULL AND s.validTo IS NOT NULL AND s.validTo < s.validFrom
     RETURN count(s) AS count, collect(s.id)[0..10] AS ids`);

  await runCheck(driver, checks, issues,
    "orphan_merged_into_target",
    "MERGED_INTO must not point to a missing Entity target",
    `MATCH (a:Entity)-[r:MERGED_INTO]->(b)
     WHERE NOT (b:Entity)
     RETURN count(a) AS count, collect(a.id)[0..10] AS ids`);

  await runCheck(driver, checks, issues,
    "self_merged_into",
    "Entity must not MERGED_INTO itself",
    `MATCH (a:Entity)-[:MERGED_INTO]->(a)
     RETURN count(a) AS count, collect(a.id)[0..10] AS ids`);

  await runCheck(driver, checks, issues,
    "supersedes_missing_target",
    "SUPERSEDES edge must point to existing Statements",
    `MATCH (a:Statement)-[:SUPERSEDES]->(b)
     WHERE b:Statement IS NULL
     RETURN count(a) AS count, collect(a.id)[0..10] AS ids`);

  return { ok: issues.length === 0, issues, checks };
}
