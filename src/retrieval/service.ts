import { ids } from "../core/ids.js";
import type {
  EmbeddingProvider, EpisodeStore, EvidenceBundle, FullTextIndex,
  ResolutionStore, RetrievalQuery, StatementStore, VectorIndex,
} from "../contracts/ports.js";
import type { Statement } from "../contracts/schemas.js";
import { validateEmbedding } from "./vectorConfig.js";
import { VECTOR_PRODUCTION_STATUS } from "./availability.js";
import { fuseRankings, type RankedHit } from "./rrf.js";

export interface RetrievalServiceDeps<TX extends object> {
  statements: StatementStore<TX>;
  episodes: EpisodeStore;
  resolution: ResolutionStore<TX>;
  fullText: FullTextIndex;
  vector?: { index: VectorIndex; provider: EmbeddingProvider };
  k?: number;
}

export interface RetrievalResult {
  bundle: EvidenceBundle;
  /** Legs that could not contribute, with an explicit reason. */
  unavailable: string[];
  /** Candidate ids rejected by the temporal/lifecycle gate, for diagnostics. */
  excluded: string[];
}

const unique = (values: string[]) => [...new Set(values)].sort();

/**
 * Three bounded candidate legs → temporal gate (ONE batched activeAt call) →
 * RRF → bounded final result. The bundle is useful without synthesis; every
 * rank, contributing path and temporal decision is retained for inspection.
 */
export class RetrievalService<TX extends object> {
  constructor(private readonly deps: RetrievalServiceDeps<TX>) {}

  async retrieve(query: RetrievalQuery): Promise<RetrievalResult> {
    const poolSize = Math.min(Math.max(query.poolSize ?? 20, 1), 100);
    const limit = Math.min(Math.max(query.limit ?? 8, 1), 50);
    const hitsByPath: Record<string, RankedHit[]> = {};
    const unavailable: string[] = [];

    // Graph leg: relationship-based entity ownership (never s.subjectId).
    const graphIds = unique(
      (await Promise.all(
        (query.entities ?? []).map((id) => this.deps.resolution.statementIdsForEntity(id, poolSize)),
      )).flat(),
    ).slice(0, poolSize);
    hitsByPath.graph = graphIds.map((id, index) => ({
      id, rank: index + 1, score: 1 / (index + 1), path: "graph",
    }));

    // Full-text leg: explicit index query, bounded pool, stable ranks.
    const fullTextHits = await this.deps.fullText.searchStatements(query.text, poolSize);
    hitsByPath.fulltext = fullTextHits.map((hit, index) => ({
      id: hit.id, rank: index + 1, score: hit.score, path: "fulltext",
    }));

    // Vector leg: optional and explicitly unavailable when unconfigured or
    // excluded by strong consistency (ADR-011). No sleeps, no fake default.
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
        const vectorHits = (await index.query(embedding, poolSize)).filter((h) => h.id.length > 0);
        hitsByPath.vector = vectorHits.map((hit, index) => ({
          id: hit.id, rank: index + 1, score: hit.score, path: "vector",
        }));
      }
    }

    const allIds = unique(Object.values(hitsByPath).flat().map((h) => h.id));
    // ONE batched read reuses Slice 5's interval, timezone and lifecycle logic.
    const admissible = allIds.length === 0
      ? []
      : await this.deps.statements.activeAt({
        ids: allIds,
        asOfValid: query.asOfValid,
        asOfTx: query.asOfTx,
      });
    const admitted = new Map<string, Statement>(admissible.map((s) => [s.id, s]));
    const excluded = allIds.filter((id) => !admitted.has(id));
    const gated: Record<string, RankedHit[]> = {};
    for (const [path, hits] of Object.entries(hitsByPath)) {
      gated[path] = hits.filter((hit) => admitted.has(hit.id));
    }

    const fused = fuseRankings(gated, { k: this.deps.k, limit });
    const statements = fused.map((hit) => admitted.get(hit.id)!).filter((s): s is Statement => Boolean(s));
    const episodes = (await this.deps.episodes.search(query.text)).slice(0, limit);
    const allEntities = await this.deps.resolution.entities();
    const wantedEntities = new Set(query.entities ?? []);
    const entities = (wantedEntities.size === 0 ? allEntities : allEntities.filter((e) => wantedEntities.has(e.id)))
      .slice(0, limit);

    const planHash = "plan:" + ids.sha256(JSON.stringify([
      query.text.trim(),
      query.asOfValid?.toISOString() ?? null,
      query.asOfTx?.toISOString() ?? null,
      query.entities ?? [],
      query.consistency ?? "default",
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
      bundle: {
        statements,
        episodes,
        entities,
        scores,
        planHash,
      },
      unavailable,
      excluded,
    };
  }
}
