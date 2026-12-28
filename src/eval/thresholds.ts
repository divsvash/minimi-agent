import { PREDeclARED_THRESHOLDS } from "./metricDefinitions.js";
import type { EvalMetrics, CaseResult } from "./metrics.js";
import type { BaselineMatrix } from "./baselineMatrix.js";

export type ThresholdStatus = "pass" | "fail" | "inconclusive" | "not_measured";

export interface ThresholdCheck {
  name: string;
  status: ThresholdStatus;
  actual: number | null;
  expected: string;
  detail: string;
}

export interface ThresholdReport {
  checks: ThresholdCheck[];
  ok: boolean; // no fails; inconclusive/not_measured do not count as pass
  hasFailures: boolean;
}

function num(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function evaluateThresholds(opts: {
  devMetrics: EvalMetrics;
  devMatrix: BaselineMatrix;
  holdoutMetrics?: EvalMetrics | null;
  devResults?: CaseResult[];
  holdoutResults?: CaseResult[];
}): ThresholdReport {
  const checks: ThresholdCheck[] = [];
  const t = PREDeclARED_THRESHOLDS;

  const citation = num(opts.devMetrics.citationValidity);
  checks.push({
    name: "citation_precision_proxy_citation_validity",
    status: citation === null ? "not_measured" : citation >= t.citationPrecision ? "pass" : "fail",
    actual: citation,
    expected: `>= ${t.citationPrecision}`,
    detail: citation === null
      ? "No executed citation_validity cases."
      : `citationValidity pass-rate=${citation.toFixed(4)} (deterministic structural proxy, not semantic entailment).`,
  });

  // Evidence span validity: no dedicated aggregate metric in EvalMetrics; report honestly.
  checks.push({
    name: "evidence_span_validity",
    status: "not_measured",
    actual: null,
    expected: `== ${t.evidenceSpanValidity}`,
    detail: "No dedicated evidence-span-validity aggregate metric wired into EvalMetrics; fixture-level span checks exist but are not aggregated as this named metric.",
  });

  const falseVerified = opts.devMetrics.monitorFalseVerifiedUnchangedViolations;
  checks.push({
    name: "false_verified_unchanged",
    status: falseVerified === 0 ? "pass" : "fail",
    actual: falseVerified,
    expected: `== ${t.falseVerifiedUnchanged}`,
    detail: `${falseVerified} monitor false-verified-unchanged safety violation(s).`,
  });

  const temporal = num(opts.devMetrics.temporalCorrectness);
  checks.push({
    name: "temporal_correctness",
    status: temporal === null ? "not_measured" : temporal >= t.temporalCorrectness ? "pass" : "fail",
    actual: temporal,
    expected: `>= ${t.temporalCorrectness}`,
    detail: temporal === null ? "No executed temporal_correctness cases." : `temporal_correctness pass-rate=${temporal.toFixed(4)}.`,
  });

  const adv = num(opts.devMatrix.hybridAdvantageRecallAt5);
  checks.push({
    name: "hybrid_recall_at5_advantage_dev",
    status: adv === null ? "not_measured" : adv >= t.hybridRecallAt5Advantage ? "pass" : "fail",
    actual: adv,
    expected: `>= ${t.hybridRecallAt5Advantage} (dev)`,
    detail: adv === null
      ? "Hybrid/single-leg recall@5 not available from ablation matrix."
      : `hybrid recall@5 advantage over best single leg=${adv.toFixed(4)}.`,
  });

  // Holdout regression: compare mean recall@5 over holdout cases that have IR (qrels with relevance/judgement).
  const devIr = irRecall5Mean(opts.devResults ?? []);
  const holdIr = irRecall5Mean(opts.holdoutResults ?? []);
  if (holdIr === null || devIr === null) {
    checks.push({
      name: "holdout_recall_at5_regression",
      status: "inconclusive",
      actual: holdIr === null ? null : holdIr - (devIr ?? 0),
      expected: `dev-holdout delta <= ${t.holdoutRegressionLimit} (qualified)`,
      detail: holdIr === null
        ? "Holdout not run or no holdout cases with IR/qrels; cannot assess regression."
        : "Dev IR recall@5 unavailable; cannot compute delta.",
    });
  } else {
    const delta = devIr - holdIr; // positive means dev better than holdout
    const holdoutCount = countIrCases(opts.holdoutResults ?? []);
    const inconclusive = holdoutCount < 5;
    checks.push({
      name: "holdout_recall_at5_regression",
      status: inconclusive ? "inconclusive" : delta <= t.holdoutRegressionLimit ? "pass" : "fail",
      actual: delta,
      expected: `dev-holdout delta <= ${t.holdoutRegressionLimit}`,
      detail: `dev mean recall@5=${devIr.toFixed(4)}, holdout mean recall@5=${holdIr.toFixed(4)}, delta=${delta.toFixed(4)}, holdout IR cases=${holdoutCount}. ${inconclusive ? "INCONCLUSIVE: too few holdout IR cases for a reliable regression claim." : "Qualified by small sample; see paired/bootstrap note in eval-plan."}`,
    });
  }

  const hasFailures = checks.some((c) => c.status === "fail");
  const ok = !hasFailures && checks.every((c) => c.status === "pass");
  return { checks, ok, hasFailures };
}

function irRecall5Mean(results: CaseResult[]): number | null {
  const vals = results.filter((r) => r.status !== "pending" && r.ir && typeof r.ir.recallAt5 === "number").map((r) => r.ir!.recallAt5 as number);
  if (vals.length === 0) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}
function countIrCases(results: CaseResult[]): number {
  return results.filter((r) => r.status !== "pending" && r.ir && typeof r.ir.recallAt5 === "number").length;
}
