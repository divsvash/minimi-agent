/** Reciprocal Rank Fusion. No weighted score sums, no reranker (ADR-008). */

export const DEFAULT_RRF_K = 60;

export interface RankedHit {
  id: string;
  rank: number;
  /** Diagnostic only — leg scores are never added or compared. */
  score: number;
  path: string;
}

export interface FusedHit {
  id: string;
  rrf: number;
  paths: string[];
  ranks: Record<string, number>;
}

export function fuseRankings(
  hitsByPath: Record<string, readonly RankedHit[]>,
  options: { k?: number; limit?: number } = {},
): FusedHit[] {
  const k = options.k ?? DEFAULT_RRF_K;
  const fused = new Map<string, FusedHit>();
  for (const [path, hits] of Object.entries(hitsByPath)) {
    for (const hit of hits) {
      const current = fused.get(hit.id) ?? { id: hit.id, rrf: 0, paths: [], ranks: {} };
      current.rrf += 1 / (k + hit.rank);
      if (!current.paths.includes(path)) current.paths.push(path);
      current.ranks[path] = hit.rank;
      fused.set(hit.id, current);
    }
  }
  return [...fused.values()]
    .sort((a, b) => b.rrf - a.rrf || a.id.localeCompare(b.id))
    .slice(0, options.limit ?? Number.MAX_SAFE_INTEGER);
}
