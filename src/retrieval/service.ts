import { ids } from "../core/ids.js";
import type {
  EmbeddingProvider, EpisodeStore, EvidenceBundle, FullTextIndex,
  ResolutionStore, RetrievalQuery, StatementStore, VectorIndex,
} from "../contracts/ports.js";
import type { Statement } from "../contracts/schemas.js";
import { validateEmbedding } from "./vectorConfig.js";
import { VECTOR_PRODUCTION_STATUS } from "./availability.js";
import { fuseRankings, type FusedHit, type RankedHit } from "./rrf.js";

export interface RetrievalServiceDeps<TX extends object> {
  statements: StatementStore<TX>;
  episodes: EpisodeStore;
  resolution: ResolutionStore<TX>;
  fullText: FullTextIndex;
  vector?: { index: VectorIndex; provider: EmbeddingProvider };
  k?: number;
}

export interface LegTrace {
  enabled: boolean;
  raw: { id: string; rank: number; score: number }[];
  admissible: string[];
  excluded: string[];
}

export interface RetrievalTrace {
  legs: Record<string, LegTrace>;
  budgets: {
    perLegCandidateBudget: number;
    totalRetrievalBudget: number | null;
    configuredPerLeg: number;
    configuredTotal: number | null;
  };
  actual: {
    rawCandidates: number;
    uniqueCandidatesBeforeGate: number;
    admittedCandidates: number;
    fusedCandidates: number;
    finalCandidates: number;
    truncatedByTotalBudget: string[];
    truncatedByFinalLimit: string[];
  };
  fused: FusedHit[];
  final: string[];
}

export interface RetrievalResult {
  bundle: EvidenceBundle;
  /** Raw and fused candidate accounting for ablation experiments. */
  trace: RetrievalTrace;
  /** Legs that could not contribute, with an explicit reason. */
  unavailable: string[];
  /** Candidate ids rejected by the temporal/lifecycle gate, for diagnostics. */
  excluded: string[];
  /** Statement/episode full-text hits kept separate: episodes do NOT enter RRF. */
  episodeHits: string[];
  /** Legs that actually contributed candidates to fusion. */
  fusedPaths: string[];
}

const unique = (values: string[]) => [...new Set(values)].sort();
const LEGS = ["graph", "fulltext", "vector"] as const;
const clamp = (value: number | undefined, fallback: number, min: number, max: number): number =>
  Math.min(Math.max(value ?? fallback, min), max);

/**
 * Three bounded candidate legs → temporal gate (ONE batched activeAt call) →
 * RRF → bounded final result. The trace retains raw leg rankings, fusion and
 * truncation so ablation experiments can distinguish retrieval failures from
 * ranking/cutoff losses.
 */
export class RetrievalService<TX extends object> {
  constructor(private readonly deps: RetrievalServiceDeps<TX>) {}

  async retrieve(query: RetrievalQuery): Promise<RetrievalResult> {
    const configuredPerLeg = query.perLegCandidateBudget ?? query.poolSize ?? 20;
    const perLeg = clamp(configuredPerLeg, 20, 1, 100);
    const configuredTotal = query.totalRetrievalBudget ?? null;
    const totalBudget = configuredTotal === null ? null : clamp(configuredTotal, 20, 1, 1000);
    const limit = Math.min(Math.max(query.limit ?? 8, 1), 50);
    const requestedLegs = new Set(query.legs ?? LEGS);
    const hitsByPath: Record<string, RankedHit[]> = {};
    const unavailable: string[] = [];
    const legTrace: Record<string, LegTrace> = Object.fromEntries(LEGS.map((leg) => [leg, {
      enabled: requestedLegs.has(leg), raw: [], admissible: [], excluded: [],
    }]));
    for (const leg of LEGS) if (!requestedLegs.has(leg)) unavailable.push(`${leg}: disabled by query`);

    // Graph leg: relationship-based ownership (never s.subjectId). Candidates
    // are ranked by graph distance; equal-hop ties break deterministically by id.
    if (requestedLegs.has("graph")) {
      const maxHops = Math.min(Math.max(query.hops ?? 1, 1), 2);
      const maxBranch = 64;
      const maxVisited = 200;
      const graphRank = new Map<string, number>();
      const visited = new Set<string>();
      let frontier = unique(query.entities ?? []).slice(0, maxBranch);
      for (let hop = 1; hop <= maxHops && frontier.length > 0; hop++) {
        const next = new Set<string>();
        for (const entityId of frontier) {
          if (visited.has(entityId) || visited.size >= maxVisited) continue;
          visited.add(entityId);
          const statementIds = await this.deps.resolution.statementIdsForEntity(entityId, perLeg);
          for (const id of statementIds) {
            const prior = graphRank.get(id);
            if (prior === undefined || hop < prior) graphRank.set(id, hop);
          }
          if (hop < maxHops && visited.size < maxVisited) {
            for (const linked of await this.deps.resolution.entityIdsForStatements(statementIds, maxBranch)) {
              next.add(linked);
            }
          }
        }
        frontier = unique([...next]).slice(0, maxBranch);
      }
      const graphIds = [...graphRank.entries()]
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
        .slice(0, perLeg)
        .map(([id]) => id);
      hitsByPath.graph = graphIds.map((id) => ({
        id, rank: graphRank.get(id)!, score: 1 / graphRank.get(id)!, path: "graph",
      }));
    }

    // Full-text leg: explicit index query, bounded pool, stable ranks.
    if (requestedLegs.has("fulltext")) {
      const fullTextHits = await this.deps.fullText.searchStatements(query.text, perLeg);
      hitsByPath.fulltext = fullTextHits.map((hit, index) => ({
        id: hit.id, rank: index + 1, score: hit.score, path: "fulltext",
      }));
    }

    // Vector leg: optional and explicitly unavailable when unconfigured or
    // excluded by strong consistency (ADR-011). No sleeps, no fake default.
    if (requestedLegs.has("vector")) {
      if (query.consistency === "strong") {
        unavailable.push("vector: skipped by consistency=strong");
      } else if (!this.deps.vector || !this.deps.vector.index.available) {
        unavailable.push(`vector: ${VECTOR_PRODUCTION_STATUS.reason}`);
      } else {
        const { index, provider } = this.deps.vector;
        const embedding = (await provider.embed([query.text]))[0];
        if (!embedding) {
          unavailable.push("vector: provider returned no embedding");
        } else {
          validateEmbedding(index.config, provider.model, embedding);
          // Zero-similarity hits are not retrieval evidence; they must not
          // contribute a path or inflate fusion accounting.
          const vectorHits = (await index.query(embedding, perLeg))
            .filter((h) => h.id.length > 0 && Number.isFinite(h.score) && h.score > 0);
          hitsByPath.vector = vectorHits.map((hit, index) => ({
            id: hit.id, rank: index + 1, score: hit.score, path: "vector",
          }));
        }
      }
    }

    for (const [path, hits] of Object.entries(hitsByPath)) {
      legTrace[path]!.raw = hits.map(({ id, rank, score }) => ({ id, rank, score }));
    }

    const uniqueAll = unique(Object.values(hitsByPath).flat().map((h) => h.id));
    const truncatedByTotalBudget = totalBudget === null ? [] : uniqueAll.slice(totalBudget);
    const candidates = totalBudget === null ? uniqueAll : uniqueAll.slice(0, totalBudget);

    // ONE batched read reuses Slice 5's interval, timezone and lifecycle logic.
    const admissible = candidates.length === 0
      ? []
      : await this.deps.statements.activeAt({
        ids: candidates,
        asOfValid: query.asOfValid,
        asOfTx: query.asOfTx,
      });
    const admitted = new Map<string, Statement>(admissible.map((s) => [s.id, s]));
    const predicateFilter = query.predicates && query.predicates.length > 0
      ? new Set(query.predicates)
      : null;
    if (predicateFilter) {
      for (const [id, statement] of admitted) {
        if (!predicateFilter.has(statement.predicate)) admitted.delete(id);
      }
    }
    const excluded = candidates.filter((id) => !admitted.has(id));

    const gated: Record<string, RankedHit[]> = {};
    for (const [path, hits] of Object.entries(hitsByPath)) {
      gated[path] = hits.filter((hit) => admitted.has(hit.id));
      legTrace[path]!.admissible = gated[path]!.map((hit) => hit.id);
      legTrace[path]!.excluded = hits.filter((hit) => !admitted.has(hit.id)).map((hit) => hit.id);
    }

    const allFused = fuseRankings(gated, { k: this.deps.k, limit: Number.MAX_SAFE_INTEGER });
    const fused = allFused.slice(0, limit);
    const truncatedByFinalLimit = allFused.slice(limit).map((hit) => hit.id);
    const statements = fused.map((hit) => admitted.get(hit.id)!).filter((s): s is Statement => Boolean(s));

    const episodeHits = await this.deps.episodes.search(query.text);
    const episodes = episodeHits.slice(0, limit);
    const allEntities = await this.deps.resolution.entities();
    const wantedEntities = new Set(query.entities ?? []);
    const entities = (wantedEntities.size === 0 ? allEntities : allEntities.filter((e) => wantedEntities.has(e.id)))
      .slice(0, limit);

    const planHash = "plan:" + ids.sha256(JSON.stringify([
      query.text.trim(),
      query.asOfValid?.toISOString() ?? null,
      query.asOfTx?.toISOString() ?? null,
      query.entities ?? [],
      query.predicates ?? [],
      maxHopsForHash(query, LEGS.includes("graph") && requestedLegs.has("graph")),
      query.consistency ?? "default",
      query.legs ?? null,
      perLeg,
      totalBudget,
      this.deps.k ?? null,
      limit,
    ]));

    const rankFor = (path: string, id: string): number | null =>
      gated[path]?.find((h) => h.id === id)?.rank ?? null;
    const scores: EvidenceBundle["scores"] = [
      ...fused.map((hit) => ({
        id: hit.id,
        vector: rankFor("vector", hit.id),
        fulltext: rankFor("fulltext", hit.id),
        graph: rankFor("graph", hit.id),
        rrf: hit.rrf,
        paths: hit.paths,
        ranks: hit.ranks,
        temporal: "active" as const,
      })),
      ...excluded.map((id) => ({
        id,
        vector: hitsByPath.vector?.find((h) => h.id === id)?.rank ?? null,
        fulltext: hitsByPath.fulltext?.find((h) => h.id === id)?.rank ?? null,
        graph: hitsByPath.graph?.find((h) => h.id === id)?.rank ?? null,
        rrf: 0,
        paths: Object.entries(hitsByPath).filter(([, hits]) => hits.some((h) => h.id === id)).map(([path]) => path),
        ranks: {},
        temporal: "excluded" as const,
      })),
    ];

    return {
      bundle: { statements, episodes, entities, scores, planHash },
      trace: {
        legs: legTrace,
        budgets: {
          perLegCandidateBudget: perLeg, totalRetrievalBudget: totalBudget,
          configuredPerLeg, configuredTotal,
        },
        actual: {
          rawCandidates: Object.values(hitsByPath).flat().length,
          uniqueCandidatesBeforeGate: uniqueAll.length,
          admittedCandidates: admitted.size,
          fusedCandidates: allFused.length,
          finalCandidates: fused.length,
          truncatedByTotalBudget,
          truncatedByFinalLimit,
        },
        fused: allFused,
        final: fused.map((hit) => hit.id),
      },
      unavailable,
      excluded,
      episodeHits: episodeHits.map((e) => e.id),
      fusedPaths: Object.keys(gated).filter((path) => gated[path]!.length > 0),
    };
  }
}

function maxHopsForHash(query: RetrievalQuery, graphEnabled: boolean): number {
  return graphEnabled ? Math.min(Math.max(query.hops ?? 1, 1), 2) : 0;
}
