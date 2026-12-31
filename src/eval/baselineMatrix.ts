/**
 * Slice 10 baseline matrix (A-E) computed from ablation case results.
 * Uses per-case IR (qrels) when present; falls back to nulls when not measured.
 *
 * Ablation cases may exist in several corpus groups: the original
 * `abl-a-…` … `abl-e-…` set (group "abl") and additional discriminative
 * groups `abl2-a-…`, `abl3-a-…`, … sharing the same A-E configuration ids.
 * Each configuration row aggregates (mean) its per-group IR metrics across
 * every group present, so the hybrid-advantage threshold compares like-for-
 * like means over the whole ablation corpus instead of one often-saturated
 * case. With a single group the aggregation is the identity.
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
  /** Ablation corpus groups found in the run, e.g. ["abl", "abl2", "abl3"]. */
  ablationGroups: string[];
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

const ABLATION_ID = /^abl(\d*)-([a-e])-(fulltext-only|graph-only|vector-only|graph-fulltext|full-hybrid)$/;

export function parseAblationCaseId(id: string): { group: string; config: string } | null {
  const m = ABLATION_ID.exec(id);
  if (!m) return null;
  return { group: m[1] === "" ? "abl" : `abl${m[1]}`, config: `abl-${m[2]}-${m[3]}` };
}

const meanDefined = (values: Array<number | null | undefined>): number | null => {
  const xs = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
};

export function buildBaselineMatrix(results: CaseResult[]): BaselineMatrix {
  const byId = new Map(results.map((r) => [r.id, r]));
  const groupsByConfig = new Map<string, Map<string, CaseResult>>();
  for (const r of results) {
    const parsed = parseAblationCaseId(r.id);
    if (!parsed) continue;
    const byGroup = groupsByConfig.get(parsed.config) ?? new Map<string, CaseResult>();
    byGroup.set(parsed.group, r);
    groupsByConfig.set(parsed.config, byGroup);
  }
  const ablationGroups = [...new Set([...groupsByConfig.values()].flatMap((m) => [...m.keys()]))]
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const rows: BaselineRow[] = ABLATION_ORDER.map((id) => {
    const byGroup = groupsByConfig.get(id) ?? new Map<string, CaseResult>();
    const present = ablationGroups.map((g) => byGroup.get(g));
    const found = present.filter((r): r is CaseResult => r !== undefined);
    if (found.length === 0) {
      return { config: id, caseId: id, legs: legsFor(id), status: "pending" as const, recallAt5: null, mrr: null, ndcgAt5: null, retrievalPass: null, latencyMs: null, notes: ["case not present in run"] };
    }
    const notes: string[] = [];
    const missingGroups = ablationGroups.filter((g) => !byGroup.has(g));
    if (missingGroups.length > 0) notes.push(`missing in groups: ${missingGroups.join(", ")}`);
    if (found.some((r) => r.status === "pending")) notes.push("not executed in at least one group");
    if (found.some((r) => !r.ir)) notes.push("no qrel/IR in at least one group");
    if (ablationGroups.length > 1) notes.push(`mean over groups: ${ablationGroups.join(", ")}`);
    const status: CaseResult["status"] = found.some((r) => r.status === "fail")
      ? "fail"
      : missingGroups.length > 0 || found.some((r) => r.status === "pending")
        ? "pending"
        : "pass";
    // Multi-group aggregation: a group whose final ranking contains no
    // relevant statement has MRR 0 for that group (it retrieved nothing
    // relevant), not "missing" — averaging only over groups that retrieved
    // would inflate the mean. Single-group runs keep the historical
    // null-when-nothing-retrieved semantics.
    const irFound = found.filter((r) => r.ir);
    const aggMetric = (get: (r: CaseResult) => number | null | undefined): number | null =>
      ablationGroups.length <= 1
        ? meanDefined(found.map(get))
        : irFound.length === 0
          ? null
          : irFound.reduce((sum, r) => sum + (get(r) ?? 0), 0) / irFound.length;
    return {
      config: id,
      caseId: id,
      legs: legsFor(id),
      status,
      recallAt5: meanDefined(found.map((r) => r.ir?.recallAt5)),
      mrr: aggMetric((r) => r.ir?.mrr),
      ndcgAt5: aggMetric((r) => r.ir?.ndcgAt5),
      retrievalPass: status === "pending" ? null : status === "pass",
      latencyMs: meanDefined(found.filter((r) => r.status !== "pending").map((r) => r.latencyMs)),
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
  return { rows, ablationGroups, bestSingleLegRecallAt5, bestSingleLegConfig, bestAblationRecallAt5: allRecalls.length > 0 ? Math.max(...allRecalls) : null, hybridAdvantageRecallAt5, hybridBeatsAllSingleLegs };
}
