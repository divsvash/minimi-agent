import type { GoldenMetric } from "./goldenCase.js";
import type { AssertionResult } from "./matchers.js";
import type { ScoreEntry } from "./scores.js";
import type { IRResult } from "./irMetrics.js";

/**
 * A false-unchanged violation is a failed assertion explicitly marked `safety: true`.
 * Ordinary failures — a missing citation, a bad source list, a formatting mismatch —
 * remain ordinary case failures and are counted by `failed`, never here.
 *
 * Making the safety assertion explicit (rather than inferring it from a path/value
 * heuristic) keeps the two measurements independent and lets a case state the exact
 * safety property it is enforcing.
 */
export function failedSafetyAssertion(a: AssertionResult): boolean {
  return !a.pass && a.safety === true;
}

export type CaseStatus = "pass" | "fail" | "pending";

export interface CaseResult {
  id: string;
  scenario?: "A" | "B" | "C";
  kind: "scenario" | "adversarial";
  status: CaseStatus;
  slice: number;
  metrics: GoldenMetric[];
  noChangeTrap: boolean;
  latencyMs: number;
  /** Recorded provider cost. Zero with an empty breakdown is unmeasured, not a measured zero. */
  costUsd: number;
  /** Recorded provider usage entries. Empty = no provider call was recorded, not a free provider. */
  costBreakdown: readonly { source: string; usd: number }[];
  /** Numeric measurements recorded by the SUT handler; absent for pending cases. */
  scores?: readonly ScoreEntry[];
  /** Statement-level IR metrics computed from qrels; absent when no qrel applies. */
  ir?: IRResult | null;
  assertions: AssertionResult[];
  /** Set when the SUT threw instead of returning output. */
  error?: string;
  /** Short human-readable summary for failure output. */
  summary: string;
}

export interface LatencyStats { p50: number; p95: number; max: number }

export interface IRAggregate {
  cases: number;
  recallAt1: number | null;
  recallAt3: number | null;
  recallAt5: number | null;
  recallAt10: number | null;
  mrr: number | null;
  ndcgAt5: number | null;
}

export interface EvalMetrics {
  total: number;
  /** Cases that actually ran: passed + failed. */
  executed: number;
  passed: number;
  failed: number;
  pending: number;
  /** Fraction of EXECUTED cases tagged historical_recall that pass; null if none executed. */
  recallCorrectness: number | null;
  /** Fraction of EXECUTED cases tagged temporal_correctness that pass; null if none executed. */
  temporalCorrectness: number | null;
  /** Fraction of EXECUTED cases tagged citation_coverage that pass; null if none executed. */
  citationCoverage: number | null;
  /**
   * Count of executed cases with at least one failed assertion marked `safety: true`.
   * These are the explicit false-unchanged safety gates; ordinary failures (citations,
   * sources, formatting) do not increment this. Target for the whole suite is ALWAYS 0
   * (§6.4, ADR-009).
   */
  falseUnchangedViolations: number;
  /**
   * Slice 4 safety gate: executed cases tagged `false_merge` with a failed
   * `safety: true` assertion. An unauthorized identity merge is critical and is
   * reported separately from ordinary ranking/case failures. Target is ALWAYS 0.
   */
  falseMergeViolations: number;
  /** Fraction of EXECUTED cases tagged correction_temporal_correctness that pass. */
  correctionTemporalCorrectness: number | null;
  /** Slice 6 rates over executed cases tagged with each retrieval property. */
  retrievalRecallAtK: number | null;
  /** Computed Statement-level IR metrics; distinct from retrievalRecallAtK pass-rate. */
  ir: IRAggregate;
  citationValidity: number | null;
  /** Mean exact source-span match fraction from SUT evidence resolution (deterministic). Not citation precision/support. */
  evidenceSpanValidity: number | null;
  unsupportedClaimRate: number | null;
  entityGrounding: number | null;
  pathContribution: number | null;
  /** Fraction of executed cases tagged verdict_accuracy that pass. */
  verdictAccuracy: number | null;
  /** Cases tagged false_no_change with a failed safety assertion (target 0). */
  falseNoChangeViolations: number;
  /** Slice 8 planning/execution pass rates over executed tagged cases. */
  plannerFallbackRate: number | null;
  planValidity: number | null;
  flowCompletion: number | null;
  evidenceContinuity: number | null;
  fanoutLimit: number | null;
  /** Slice 9 monitoring safety gates and score aggregates. */
  monitorFalseChangeRate: number | null;
  monitorFalseVerifiedUnchangedRate: number | null;
  monitorFalseVerifiedUnchangedViolations: number;
  monitorEvidenceCompleteness: number | null;
  monitorIdempotency: number | null;
  scheduleLatenessMs: number | null;
  revalidationSuccessRate: number | null;
  coverageTruncationRate: number | null;
  monitorCostPerRun: number | null;
  /** Executed (non-pending) cases' latency distribution. */
  latencyMs: LatencyStats;
  /** Sum of recorded provider costs. See CostSummary.basis before treating this as measured. */
  costUsd: number;
}

function pctl(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sortedAsc.length) - 1;
  return sortedAsc[Math.min(Math.max(rank, 0), sortedAsc.length - 1)]!;
}

function passRate(results: CaseResult[], tag: GoldenMetric): number | null {
  const executed = results.filter((r) => r.status !== "pending" && r.metrics.includes(tag));
  if (executed.length === 0) return null;
  return executed.filter((r) => r.status === "pass").length / executed.length;
}

export function meanScore(results: CaseResult[], name: string): number | null {
  const values = results
    .filter((r) => r.status !== "pending")
    .flatMap((r) => r.scores?.filter((s) => s.name === name).map((s) => s.value) ?? []);
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function meanDefined(values: (number | null | undefined)[]): number | null {
  const defined = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (defined.length === 0) return null;
  return defined.reduce((sum, value) => sum + value, 0) / defined.length;
}

function aggregateIR(results: CaseResult[]): IRAggregate {
  const irs = results.filter((r) => r.status !== "pending").map((r) => r.ir).filter((ir): ir is IRResult => Boolean(ir));
  return {
    cases: irs.length,
    recallAt1: meanDefined(irs.map((ir) => ir.recallAt1)),
    recallAt3: meanDefined(irs.map((ir) => ir.recallAt3)),
    recallAt5: meanDefined(irs.map((ir) => ir.recallAt5)),
    recallAt10: meanDefined(irs.map((ir) => ir.recallAt10)),
    mrr: meanDefined(irs.map((ir) => ir.mrr)),
    ndcgAt5: meanDefined(irs.map((ir) => ir.ndcgAt5)),
  };
}

export function computeMetrics(results: CaseResult[]): EvalMetrics {
  const executed = results.filter((r) => r.status !== "pending");
  const latencies = executed.map((r) => r.latencyMs).sort((a, b) => a - b);
  return {
    total: results.length,
    executed: executed.length,
    passed: results.filter((r) => r.status === "pass").length,
    failed: results.filter((r) => r.status === "fail").length,
    pending: results.filter((r) => r.status === "pending").length,
    recallCorrectness: passRate(results, "historical_recall"),
    temporalCorrectness: passRate(results, "temporal_correctness"),
    citationCoverage: passRate(results, "citation_coverage"),
    falseUnchangedViolations: executed.filter((r) => r.assertions.some(failedSafetyAssertion)).length,
    falseMergeViolations: executed.filter(
      (r) => r.metrics.includes("false_merge") && r.assertions.some(failedSafetyAssertion),
    ).length,
    correctionTemporalCorrectness: passRate(results, "correction_temporal_correctness"),
    retrievalRecallAtK: passRate(results, "retrieval_recall_at_k"),
    ir: aggregateIR(results),
    citationValidity: passRate(results, "citation_validity"),
    evidenceSpanValidity: meanScore(results, "evidence_span_validity") ?? meanScore(results, "citation_validity"),
    unsupportedClaimRate: passRate(results, "unsupported_claim_rate"),
    entityGrounding: passRate(results, "entity_grounding"),
    pathContribution: passRate(results, "path_contribution"),
    verdictAccuracy: passRate(results, "verdict_accuracy"),
    falseNoChangeViolations: executed.filter(
      (r) => r.metrics.includes("false_no_change") && r.assertions.some(failedSafetyAssertion),
    ).length,
    plannerFallbackRate: passRate(results, "planner_fallback"),
    planValidity: passRate(results, "plan_validity"),
    flowCompletion: passRate(results, "flow_completion"),
    evidenceContinuity: passRate(results, "evidence_continuity"),
    fanoutLimit: passRate(results, "fanout_limit"),
    monitorFalseChangeRate: passRate(results, "false_change"),
    monitorFalseVerifiedUnchangedRate: passRate(results, "false_verified_unchanged"),
    monitorFalseVerifiedUnchangedViolations: executed.filter(
      (r) => r.metrics.includes("false_verified_unchanged") && r.assertions.some(failedSafetyAssertion),
    ).length,
    monitorEvidenceCompleteness: meanScore(results, "monitor_evidence_completeness"),
    monitorIdempotency: meanScore(results, "monitor_idempotency"),
    scheduleLatenessMs: meanScore(results, "schedule_lateness"),
    revalidationSuccessRate: meanScore(results, "revalidation_success"),
    coverageTruncationRate: meanScore(results, "coverage_truncation"),
    monitorCostPerRun: meanScore(results, "monitor_cost"),
    latencyMs: {
      p50: pctl(latencies, 50),
      p95: pctl(latencies, 95),
      max: latencies.at(-1) ?? 0,
    },
    costUsd: executed.reduce((sum, r) => sum + r.costUsd, 0),
  };
}
