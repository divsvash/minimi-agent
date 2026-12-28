/**
 * Slice 10 baseline matrix (A-E) computed from ablation case results.
 * Uses per-case IR (qrels) when present; falls back to nulls when not measured.
 */
import type { CaseResult } from "./metrics.js";
import { meanScore } from "./metrics.js";

export interface BaselineRow {
  config: string;
  caseId: string;
  legs: string[];
  status: CaseResult["status"];
  recallAt5: number | null;
  mrr: number | null;
  ndcgAt5: number | null;
  retrievalPass: boolean | null;
  latencyMs: number | null;
  notes: string[];
}

export interface BaselineMatrix {
  rows: BaselineRow[];
  /** Max recall@5 among single-leg configs (A=fulltext, B=graph, C=vector only). */
  bestSingleLegRecallAt5: number | null;
  /** Config id of the best single leg (A/B/C) by recall@5, if any. */
  bestSingleLegConfig: string | null;
  /** Max recall@5 across all ablation configs A-E (includes combined D). */
  bestAblationRecallAt5: number | null;
  /** Hybrid (E) minus best single-leg recall@5. Positive means hybrid beats every single leg. */
  hybridAdvantageRecallAt5: number | null;
  hybridBeatsAllSingleLegs: boolean | null;
}

const ABLATION_ORDER = ["abl-a-fulltext-only", "abl-b-graph-only", "abl-c-vector-only", "abl-d-graph-fulltext", "abl-e-full-hybrid"];

function legsFor(caseId: string): string[] {
  switch (caseId) {
    case "abl-a-fulltext-only": return ["fulltext"];
    case "abl-b-graph-only": return ["graph"];
    case "abl-c-vector-only": return ["vector"];
    case "abl-d-graph-fulltext": return ["graph", "fulltext"];
    case "abl-e-full-hybrid": return ["graph", "fulltext", "vector"];
    default: return [];
  }
}

export function buildBaselineMatrix(results: CaseResult[]): BaselineMatrix {
  const byId = new Map(results.map((r) => [r.id, r]));
  const rows: BaselineRow[] = ABLATION_ORDER.map((id) => {
    const r = byId.get(id);
    if (!r) {
      return { config: id, caseId: id, legs: legsFor(id), status: "pending" as const, recallAt5: null, mrr: null, ndcgAt5: null, retrievalPass: null, latencyMs: null, notes: ["case not present in run"] };
    }
    const notes: string[] = [];
    if (r.status === "pending") notes.push("not executed");
    if (!r.ir) notes.push("no qrel/IR");
    return {
      config: id,
      caseId: id,
      legs: legsFor(id),
      status: r.status,
      recallAt5: r.ir?.recallAt5 ?? null,
      mrr: r.ir?.mrr ?? null,
      ndcgAt5: r.ir?.ndcgAt5 ?? null,
      retrievalPass: r.status === "pending" ? null : r.status === "pass",
      latencyMs: r.status === "pending" ? null : r.latencyMs,
      notes,
    };
  });

  const hybrid = rows.find((r) => r.config === "abl-e-full-hybrid");
  const singles = rows.filter((r) => ["abl-a-fulltext-only", "abl-b-graph-only", "abl-c-vector-only"].includes(r.config));
  const singleRecalls = singles.map((r) => r.recallAt5).filter((v): v is number => v !== null);
  const hybridRecall = hybrid?.recallAt5 ?? null;
  const hybridAdvantageRecallAt5 = hybridRecall !== null && singleRecalls.length > 0
    ? hybridRecall - Math.max(...singleRecalls)
    : null;
  const hybridBeatsAllSingleLegs = hybridRecall !== null && singleRecalls.length === singles.length && singles.length > 0
    ? singleRecalls.every((v) => hybridRecall >= v)
    : null;

  // meanScore unused but kept import-free? remove unused.
  void meanScore;
  const bestSingleLegRecallAt5 = singleRecalls.length > 0 ? Math.max(...singleRecalls) : null;
  const bestSingleLegConfig = bestSingleLegRecallAt5 === null ? null : (singles.find((r) => r.recallAt5 === bestSingleLegRecallAt5)?.config ?? null);
  const allRecalls = rows.map((r) => r.recallAt5).filter((v): v is number => v !== null);
  return { rows, bestSingleLegRecallAt5, bestSingleLegConfig, bestAblationRecallAt5: allRecalls.length > 0 ? Math.max(...allRecalls) : null, hybridAdvantageRecallAt5, hybridBeatsAllSingleLegs };
}
