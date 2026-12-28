import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildBaselineMatrix } from "./baselineMatrix.js";
import { evaluateThresholds } from "./thresholds.js";
import { renderEvalReportMarkdown } from "./reportMarkdown.js";
import type { CaseResult, EvalMetrics } from "./metrics.js";
import type { EvalReport } from "./harness.js";

function mkCase(id: string, status: CaseResult["status"], recallAt5: number | null, mrr: number | null = null, ndcgAt5: number | null = null): CaseResult {
  return {
    id,
    kind: "scenario",
    status,
    slice: 10,
    metrics: ["retrieval_recall_at_k", "path_contribution"],
    noChangeTrap: false,
    latencyMs: 1,
    costUsd: 0,
    costBreakdown: [],
    ir: recallAt5 === null && mrr === null && ndcgAt5 === null ? null : { recallAt1: recallAt5, recallAt3: recallAt5, recallAt5, recallAt10: recallAt5, mrr, ndcgAt5 },
    assertions: [],
    summary: status,
  } as CaseResult;
}

function mkMetrics(overrides: Partial<EvalMetrics> = {}): EvalMetrics {
  return {
    total: 0, executed: 0, passed: 0, failed: 0, pending: 0,
    recallCorrectness: null, temporalCorrectness: 1, citationCoverage: null,
    falseUnchangedViolations: 0, falseMergeViolations: 0,
    correctionTemporalCorrectness: 1, retrievalRecallAtK: 1,
    ir: { cases: 0, recallAt1: null, recallAt3: null, recallAt5: null, recallAt10: null, mrr: null, ndcgAt5: null },
    citationValidity: 1, evidenceSpanValidity: 1, unsupportedClaimRate: null, entityGrounding: 1, pathContribution: 1,
    verdictAccuracy: 1, falseNoChangeViolations: 0,
    plannerFallbackRate: 1, planValidity: 1, flowCompletion: 1, evidenceContinuity: 1, fanoutLimit: 1,
    monitorFalseChangeRate: null, monitorFalseVerifiedUnchangedRate: 1, monitorFalseVerifiedUnchangedViolations: 0,
    monitorEvidenceCompleteness: null, monitorIdempotency: null, scheduleLatenessMs: null, revalidationSuccessRate: null,
    coverageTruncationRate: null, monitorCostPerRun: null,
    latencyMs: { p50: 0, p95: 0, max: 0 }, costUsd: 0,
    ...overrides,
  } as EvalMetrics;
}

describe("baseline matrix", () => {
  it("computes A-E rows and hybrid advantage over best single leg", () => {
    const matrix = buildBaselineMatrix([
      mkCase("abl-a-fulltext-only", "pass", 0.5, 0.5, 0.5),
      mkCase("abl-b-graph-only", "pass", 0.0, 0.0, 0.0),
      mkCase("abl-c-vector-only", "pass", 0.5, 0.5, 0.5),
      mkCase("abl-d-graph-fulltext", "pass", 1.0, 1.0, 1.0),
      mkCase("abl-e-full-hybrid", "pass", 1.0, 1.0, 1.0),
    ]);
    assert.equal(matrix.rows.length, 5);
    assert.equal(matrix.rows[0]!.legs.join("+"), "fulltext");
    assert.equal(matrix.rows[4]!.legs.join("+"), "graph+fulltext+vector");
    assert.equal(matrix.hybridAdvantageRecallAt5, 0.5);
    assert.equal(matrix.hybridBeatsAllSingleLegs, true);
  });

  it("returns null advantage when hybrid/single cases are missing", () => {
    const matrix = buildBaselineMatrix([mkCase("abl-a-fulltext-only", "pass", 1, 1, 1)]);
    assert.equal(matrix.hybridAdvantageRecallAt5, null);
    assert.equal(matrix.hybridBeatsAllSingleLegs, null);
    assert.equal(matrix.rows.find(r => r.config === "abl-e-full-hybrid")?.notes.includes("case not present in run"), true);
  });
});

describe("threshold evaluation", () => {
  it("passes when measured thresholds meet targets and no failures", () => {
    const matrix = buildBaselineMatrix([
      mkCase("abl-a-fulltext-only", "pass", 0.5, 0.5, 0.5),
      mkCase("abl-b-graph-only", "pass", 0.5, 0.5, 0.5),
      mkCase("abl-c-vector-only", "pass", 0.5, 0.5, 0.5),
      mkCase("abl-d-graph-fulltext", "pass", 1.0, 1.0, 1.0),
      mkCase("abl-e-full-hybrid", "pass", 1.0, 1.0, 1.0),
    ]);
    const report = evaluateThresholds({ devMetrics: mkMetrics(), devMatrix: matrix, devResults: [], holdoutResults: [] });
    assert.equal(report.hasFailures, false);
    const citation = report.checks.find(c => c.name === "citation_precision");
    assert.equal(citation?.status, "not_measured");
    const span = report.checks.find(c => c.name === "evidence_span_validity");
    assert.equal(span?.status, "pass");
    const holdout = report.checks.find(c => c.name === "holdout_recall_at5_regression");
    assert.equal(holdout?.status, "inconclusive");
  });

  it("fails on safety/threshold violations", () => {
    const matrix = buildBaselineMatrix([
      mkCase("abl-a-fulltext-only", "pass", 1, 1, 1),
      mkCase("abl-b-graph-only", "pass", 1, 1, 1),
      mkCase("abl-c-vector-only", "pass", 1, 1, 1),
      mkCase("abl-e-full-hybrid", "pass", 0.5, 0.5, 0.5),
    ]);
    const report = evaluateThresholds({
      devMetrics: mkMetrics({ temporalCorrectness: 0.8, monitorFalseVerifiedUnchangedViolations: 2, citationValidity: 0.5 }),
      devMatrix: matrix,
      devResults: [],
      holdoutResults: [],
    });
    assert.equal(report.hasFailures, true);
    assert.equal(report.checks.find(c => c.name === "temporal_correctness")?.status, "fail");
    assert.equal(report.checks.find(c => c.name === "false_verified_unchanged")?.status, "fail");
    assert.equal(report.checks.find(c => c.name === "hybrid_recall_at5_advantage_dev")?.status, "fail");
  });
});

describe("report markdown", () => {
  it("renders key sections and honest limits", () => {
    const dev: EvalReport = {
      cases: 1, passed: 1, failed: 0, pending: 0, failures: 0,
      results: [mkCase("abl-e-full-hybrid", "pass", 1, 1, 1)],
      metrics: mkMetrics({ total: 1, executed: 1, passed: 1 }),
      challenge: { scenarios: [], totalScenarios: 3, completeScenarios: 0, executableScenarios: 0, fullyExecutableScenarios: 0, totalCases: 0, executedCases: 0, passedCases: 0, failedCases: 0, pendingCases: 0, complete: false },
      cost: { totalUsd: 0, providerCalls: 0, casesWithProviderCalls: 0, basis: "not_measured" },
      extraction: { executedCases: 0, providerBasis: "unmeasured", semanticQuality: "not_measured", scores: { precision: { mean: null, cases: 0 }, recall: { mean: null, cases: 0 }, provenance: { mean: null, cases: 0 }, negationModality: { mean: null, cases: 0 }, unsupportedAssertionRate: { mean: null, cases: 0 }, duplicateOnRetryRate: { mean: null, cases: 0 } } },
      reproducibility: { commitSha: "abc", generatedAt: "2026-01-01T00:00:00.000Z", datasetVersion: "datasets-v1", datasets: { dev: { version: "dev-v1", directory: "eval/golden", directoryHash: "h", lockFile: "eval/fixtures.lock.json", lockHash: "l" }, holdout: { version: "holdout-v1", directory: "eval/holdout", directoryHash: "hh", lockFile: "eval/holdout.lock.json", lockHash: "ll" }, qrels: { version: "qv1", file: "eval/qrels.json", hash: "qh" } }, runtime: { node: "v20", platform: "win32", arch: "x64", cpuModel: null, totalMemoryBytes: 1 }, evidenceClasses: ["offline_golden"], providers: { embedding: "not_configured_in_m1", llm: "not_configured_in_m1", search: "not_configured_in_m1" }, methodology: { coldVersusWarm: "not_measured_in_m1", providerNondeterminism: "not_measured_in_m1" } },
    } as unknown as EvalReport;
    const matrix = buildBaselineMatrix(dev.results);
    const thresholds = evaluateThresholds({ devMetrics: dev.metrics, devMatrix: matrix, devResults: dev.results, holdoutResults: [] });
    const md = renderEvalReportMarkdown({ dev, holdout: null, matrix, thresholds });
    assert.match(md, /# Minimi Evaluation Results/);
    assert.match(md, /## Baseline matrix/);
    assert.match(md, /## Threshold checks/);
    assert.match(md, /NOT MEASURED/);
    assert.match(md, /No real-provider or cold\/warm production numbers are fabricated/);
  });
});
