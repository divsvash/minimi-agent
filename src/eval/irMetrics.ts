import type { QrelEntry } from "./qrels.js";

export interface IRResult {
  relevanceUnit: "Statement";
  judgedRelevant: string[];
  retrievedRelevant: string[];
  recallAt1: number | null;
  recallAt3: number | null;
  recallAt5: number | null;
  recallAt10: number | null;
  mrr: number | null;
  ndcgAt5: number | null;
  failureModes: {
    neverRetrieved: string[];
    belowCutoff: string[];
    displacedOrReorderedByFusion: string[];
    temporallyExcluded: string[];
  };
}

interface AblationTrace {
  legs: Record<string, { enabled: boolean; raw: { id: string }[]; admissible: string[]; excluded: string[] }>;
  final: string[];
}

const unique = (values: string[]) => [...new Set(values)].sort();

function dcg(gains: number[]): number {
  return gains.reduce((sum, gain, index) => sum + gain / Math.log2(index + 2), 0);
}

function recallAt(ranking: string[], relevant: Set<string>, k: number): number {
  if (relevant.size === 0) return 0;
  return ranking.slice(0, k).filter((id) => relevant.has(id)).length / relevant.size;
}

function ndcgAt(ranking: string[], gains: Map<string, number>, k: number): number | null {
  if (gains.size === 0) return null;
  const actual = dcg(ranking.slice(0, k).map((id) => gains.get(id) ?? 0));
  const ideal = dcg([...gains.values()].sort((a, b) => b - a).slice(0, k));
  return ideal === 0 ? 0 : actual / ideal;
}

export function computeIRResult(
  qrel: QrelEntry | undefined,
  output: unknown,
): IRResult | null {
  if (!qrel || qrel.retrieval.documentUnit !== "Statement") return null;
  const judged = qrel.retrieval.relevant.filter((row) => row.gain > 0);
  const gains = new Map(judged.map((row) => [row.id, row.gain]));
  const relevant = new Set(gains.keys());
  const trace = (output as { retrievalTrace?: AblationTrace } | undefined)?.retrievalTrace;
  const ranking = unique(trace?.final ?? (output as { retrieval?: { statements?: { id: string }[] } } | undefined)?.retrieval?.statements?.map((s) => s.id) ?? []);

  const legs = trace?.legs ?? {};
  const rawIds = new Set(Object.values(legs).flatMap((leg) => leg.raw.map((hit) => hit.id)));
  const admissibleIds = new Set(Object.values(legs).flatMap((leg) => leg.admissible));
  const excludedIds = new Set(Object.values(legs).flatMap((leg) => leg.excluded));
  const finalIds = new Set(ranking);

  const firstRank = ranking.findIndex((id) => relevant.has(id));
  return {
    relevanceUnit: "Statement",
    judgedRelevant: unique([...relevant]),
    retrievedRelevant: ranking.filter((id) => relevant.has(id)),
    recallAt1: gains.size === 0 ? null : recallAt(ranking, relevant, 1),
    recallAt3: gains.size === 0 ? null : recallAt(ranking, relevant, 3),
    recallAt5: gains.size === 0 ? null : recallAt(ranking, relevant, 5),
    recallAt10: gains.size === 0 ? null : recallAt(ranking, relevant, 10),
    mrr: gains.size === 0 || firstRank < 0 ? null : 1 / (firstRank + 1),
    ndcgAt5: ndcgAt(ranking, gains, 5),
    failureModes: {
      neverRetrieved: unique([...relevant].filter((id) => !rawIds.has(id))),
      belowCutoff: unique([...relevant].filter((id) => rawIds.has(id) && !finalIds.has(id) && !excludedIds.has(id))),
      displacedOrReorderedByFusion: unique(
        [...relevant].filter((id) => admissibleIds.has(id) && rawIds.has(id) && !finalIds.has(id) && !excludedIds.has(id)),
      ),
      temporallyExcluded: unique([...relevant].filter((id) => excludedIds.has(id))),
    },
  };
}
