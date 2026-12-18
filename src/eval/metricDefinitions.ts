/**
 * Slice 10 metric definitions. These declarations are intentionally explicit:
 * a metric with no denominator is null, never zero. M1 defines and documents
 * metrics; later milestones compute them from qrels and SUT outputs.
 */
export const EVIDENCE_CLASSES = [
  "deterministic_tests",
  "scripted_retrieval",
  "offline_golden",
  "holdout",
  "real_embeddings",
  "neo4j_integration",
  "real_provider_research",
] as const;
export type EvidenceClass = typeof EVIDENCE_CLASSES[number];

export interface MetricDefinition {
  name: string;
  unit: "Statement" | "Evidence" | "Claim" | "Case" | "Request";
  numerator: string;
  denominator: string;
  nullWhen: string;
  aggregation: string;
  derivation: "fixture-derived" | "deterministic-check" | "provider-measured";
  evidenceClass: EvidenceClass;
  blindSpot: string;
}

export const METRIC_DEFINITIONS: readonly MetricDefinition[] = [
  {
    name: "recall_at_k",
    unit: "Statement",
    numerator: "judged-relevant Statements in top-k",
    denominator: "all judged-relevant Statements for the qrel",
    nullWhen: "qrel has no judged-relevant Statements",
    aggregation: "macro mean over cases; report per category",
    derivation: "fixture-derived",
    evidenceClass: "holdout",
    blindSpot: "Only as good as qrels and corpus coverage.",
  },
  {
    name: "mrr",
    unit: "Statement",
    numerator: "1 / rank of first judged-relevant Statement, else 0",
    denominator: "one per case",
    nullWhen: "qrel has no judged-relevant Statements",
    aggregation: "macro mean over cases",
    derivation: "fixture-derived",
    evidenceClass: "holdout",
    blindSpot: "Ignores all relevant results after the first.",
  },
  {
    name: "ndcg_at_k",
    unit: "Statement",
    numerator: "DCG@k using graded qrel gains",
    denominator: "IDCG@k from the same gains",
    nullWhen: "no graded qrels",
    aggregation: "macro mean over cases",
    derivation: "fixture-derived",
    evidenceClass: "holdout",
    blindSpot: "Graded judgments are subjective.",
  },
  {
    name: "citation_resolution_rate",
    unit: "Evidence",
    numerator: "cited evidence ids that resolve",
    denominator: "all cited evidence ids",
    nullWhen: "no citations",
    aggregation: "macro mean over cases",
    derivation: "deterministic-check",
    evidenceClass: "offline_golden",
    blindSpot: "Resolution does not imply support.",
  },
  {
    name: "citation_precision",
    unit: "Evidence",
    numerator: "cited evidence that supports its associated claim",
    denominator: "all resolved cited evidence",
    nullWhen: "no resolved citations",
    aggregation: "macro mean over cases",
    derivation: "deterministic-check",
    evidenceClass: "offline_golden",
    blindSpot: "Structural/lexical support is not semantic entailment.",
  },
  {
    name: "evidence_span_validity",
    unit: "Evidence",
    numerator: "resolved spans matching original source text exactly",
    denominator: "all resolved spans",
    nullWhen: "no resolved spans",
    aggregation: "macro mean over cases",
    derivation: "deterministic-check",
    evidenceClass: "offline_golden",
    blindSpot: "Exact string match only.",
  },
  {
    name: "claim_support_rate",
    unit: "Claim",
    numerator: "claims passing deterministic validation",
    denominator: "all emitted claims",
    nullWhen: "no emitted claims",
    aggregation: "macro mean over cases",
    derivation: "deterministic-check",
    evidenceClass: "offline_golden",
    blindSpot: "Not general semantic correctness.",
  },
  {
    name: "false_verified_unchanged",
    unit: "Case",
    numerator: "designated safety cases that assert verified_unchanged",
    denominator: "designated safety cases",
    nullWhen: "no designated safety cases",
    aggregation: "count and rate; target 0",
    derivation: "deterministic-check",
    evidenceClass: "offline_golden",
    blindSpot: "Only designated cases.",
  },
];

export const RETRIEVAL_BUDGETS = {
  perLegCandidateBudget: "maximum candidates each leg may return before fusion",
  totalRetrievalBudget: "maximum candidates inspected or admitted across the whole configuration",
  recordActualCounts: true,
} as const;

export const RETRIEVAL_FAILURE_MODES = [
  "relevant_candidate_never_retrieved",
  "relevant_candidate_retrieved_below_cutoff",
  "relevant_candidate_displaced_or_reordered_by_fusion",
  "relevant_candidate_excluded_by_temporal_constraints",
] as const;

export const PREDeclARED_THRESHOLDS = {
  citationPrecision: 0.95,
  evidenceSpanValidity: 1.0,
  falseVerifiedUnchanged: 0,
  temporalCorrectness: 0.95,
  hybridRecallAt5Advantage: 0.05,
  holdoutRegressionLimit: 0.02,
  statisticalQualification: "paired per-query differences with bootstrap CI where sample size permits; inconclusive if too few relevant queries",
} as const;
