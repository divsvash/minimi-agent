import type { EvalReport } from "./harness.js";
import type { BaselineMatrix } from "./baselineMatrix.js";
import type { ThresholdReport } from "./thresholds.js";

export function renderEvalReportMarkdown(opts: {
  dev: EvalReport;
  holdout?: EvalReport | null;
  matrix: BaselineMatrix;
  thresholds: ThresholdReport;
}): string {
  const lines: string[] = [];
  const d = opts.dev;
  lines.push("# Minimi Evaluation Results");
  lines.push("");
  lines.push("> Generated from local eval runs. Evidence is limited to the classes recorded below. No real-provider or cold/warm production numbers are fabricated.");
  lines.push("");
  lines.push("## Reproducibility");
  lines.push("");
  if (d.reproducibility) {
    const r = d.reproducibility;
    lines.push(`- Commit: \`${r.commitSha ?? "unknown"}\``);
    lines.push(`- Generated: ${r.generatedAt}`);
    lines.push(`- Dataset version: ${r.datasetVersion}`);
    lines.push(`- Dev dataset hash: \`${r.datasets.dev.directoryHash}\``);
    lines.push(`- Dev lock hash: \`${r.datasets.dev.lockHash}\``);
    lines.push(`- Holdout dataset hash: \`${r.datasets.holdout.directoryHash}\``);
    lines.push(`- Holdout lock hash: \`${r.datasets.holdout.lockHash}\``);
    lines.push(`- Qrels: ${r.datasets.qrels.version} (\`${r.datasets.qrels.hash}\`)`);
    lines.push(`- Runtime: node ${r.runtime.node} ${r.runtime.platform}/${r.runtime.arch}`);
    lines.push(`- Evidence classes: ${r.evidenceClasses.join(", ")}`);
    lines.push(`- Methodology: coldVsWarm=${r.methodology.coldVersusWarm}; providerNondeterminism=${r.methodology.providerNondeterminism}`);
  } else {
    lines.push("- Reproducibility metadata: not available");
  }
  lines.push("");
  lines.push("## Dev suite summary");
  lines.push("");
  lines.push(`- Cases: ${d.metrics.total} total | executed ${d.metrics.executed} (pass ${d.metrics.passed}, fail ${d.metrics.failed}) | pending ${d.metrics.pending}`);
  lines.push(`- Run status: ${d.metrics.failed > 0 ? "FAILING" : d.metrics.pending > 0 ? "INCOMPLETE" : "COMPLETE"}`);
  lines.push(`- Challenge: ${d.challenge.complete ? "COMPLETE" : "INCOMPLETE/FAILING"} (A/B/C executed ${d.challenge.executedCases}/${d.challenge.totalCases})`);
  lines.push(`- Provider cost: ${d.cost.basis === "measured" ? `$${d.cost.totalUsd.toFixed(6)} measured` : "NOT MEASURED (0 provider calls recorded)"}`);
  lines.push("");
  lines.push("## Key metrics (dev)");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---:|");
  const pct = (v: number | null) => v === null ? "n/a" : `${(v * 100).toFixed(2)}%`;
  const row = (k: string, v: string) => lines.push(`| ${k} | ${v} |`);
  row("temporal_correctness", pct(d.metrics.temporalCorrectness));
  row("correction_temporal_correctness", pct(d.metrics.correctionTemporalCorrectness));
  row("citation_validity (case pass-rate, structural tag; not citation precision)", pct(d.metrics.citationValidity));
  row("evidence_span_validity (mean exact-span fraction)", pct(d.metrics.evidenceSpanValidity));
  row("verdict_accuracy", pct(d.metrics.verdictAccuracy));
  row("entity_grounding", pct(d.metrics.entityGrounding));
  row("retrieval_recall_at_k (gate)", pct(d.metrics.retrievalRecallAtK));
  row("IR recall@5 (qrels)", pct(d.metrics.ir.recallAt5));
  row("IR MRR", pct(d.metrics.ir.mrr));
  row("IR nDCG@5", pct(d.metrics.ir.ndcgAt5));
  row("false_no_change safety violations", String(d.metrics.falseNoChangeViolations));
  row("false_verified_unchanged violations", String(d.metrics.monitorFalseVerifiedUnchangedViolations));
  row("false_merge violations", String(d.metrics.falseMergeViolations));
  row("latency p50 / p95 / max (ms)", `${d.metrics.latencyMs.p50.toFixed(2)} / ${d.metrics.latencyMs.p95.toFixed(2)} / ${d.metrics.latencyMs.max.toFixed(2)}`);
  lines.push("");

  lines.push("## Baseline matrix (A-E, scripted/offline ablation)");
  lines.push("");
  lines.push("Evidence class: scripted_retrieval/offline_golden. Scripted vectors prove plumbing/accounting, not real semantic embedding quality.");
  lines.push("");
  lines.push("| Config | Legs | Status | Recall@5 | MRR | nDCG@5 | Pass | Notes |");
  lines.push("|---|---|---:|---:|---:|---:|---:|---|");
  for (const r of opts.matrix.rows) {
    lines.push(`| ${r.config} | ${r.legs.join("+") || "(none)"} | ${r.status} | ${r.recallAt5 ?? "n/a"} | ${r.mrr ?? "n/a"} | ${r.ndcgAt5 ?? "n/a"} | ${r.retrievalPass === null ? "n/a" : r.retrievalPass} | ${r.notes.join("; ") || ""} |`);
  }
  lines.push("");
  lines.push(`- Best individual leg recall@5 (A/B/C only): ${opts.matrix.bestSingleLegRecallAt5 ?? "n/a"} (${opts.matrix.bestSingleLegConfig ?? "n/a"})`);
  lines.push(`- Best ablation recall@5 overall (A-E, includes combined D): ${opts.matrix.bestAblationRecallAt5 ?? "n/a"}`);
  lines.push(`- Hybrid (E) advantage over best individual single leg: ${opts.matrix.hybridAdvantageRecallAt5 ?? "n/a"}`);
  lines.push(`- Hybrid >= every individual single leg (recall@5): ${opts.matrix.hybridBeatsAllSingleLegs ?? "n/a"}`);
  lines.push(`- Note: D (graph+fulltext) is a combined ablation, not a single leg. The hybrid-vs-single-leg threshold compares E to A/B/C only; conclusion is unchanged.`);
  if (opts.matrix.ablationGroups.length > 1) {
    lines.push(`- Ablation groups aggregated above (mean recall@5/MRR/nDCG@5 per config): ${opts.matrix.ablationGroups.join(", ")}.`);
  }
  lines.push("");

  // Per-leg rank accounting for every ablation case with qrels: where each
  // relevant statement sat in each leg's raw ranking, where fusion placed
  // it, and why it was missed/displaced when it was not retrieved.
  const ablRows = d.results.filter((r) => /^abl\d*-[a-e]-/.test(r.id) && r.ir?.relevantRanks && r.ir.relevantRanks.length > 0);
  if (ablRows.length > 0) {
    lines.push("### Ablation per-leg analysis (relevant statements)");
    lines.push("");
    lines.push("Positions are 1-based in each leg's raw ranking (`-` = absent from that leg; graph raw order is hop-then-id). Fused position is in the final result (`-` = not in final top-limit). Disposition explains each miss.");
    lines.push("");
    lines.push("| Case | Relevant statement | Graph pos | Full-text pos | Vector pos | Fused pos | Disposition |");
    lines.push("|---|---|---:|---:|---:|---:|---|");
    for (const r of ablRows) {
      for (const rel of r.ir!.relevantRanks!) {
        const p = (v: number | null) => v === null ? "-" : String(v);
        lines.push(`| ${r.id} | ${rel.id} | ${p(rel.graphPosition)} | ${p(rel.fulltextPosition)} | ${p(rel.vectorPosition)} | ${p(rel.fusedPosition)} | ${rel.disposition} |`);
      }
    }
    lines.push("");
  }

  lines.push("## Threshold checks (predeclared)");
  lines.push("");
  lines.push("| Check | Status | Actual | Expected | Detail |");
  lines.push("|---|---:|---:|---|---|");
  for (const c of opts.thresholds.checks) {
    lines.push(`| ${c.name} | ${c.status} | ${c.actual ?? "n/a"} | ${c.expected} | ${c.detail.replace(/\|/g, "\\|")} |`);
  }
  lines.push("");
  lines.push(`Overall: ${opts.thresholds.hasFailures ? "FAIL" : opts.thresholds.ok ? "PASS" : "INCONCLUSIVE/NOT_MEASURED (no failures, but not fully passing)"}`);
  lines.push("");

  lines.push("## Holdout");
  lines.push("");
  if (!opts.holdout) {
    lines.push("Not run in this report.");
  } else {
    const h = opts.holdout;
    lines.push(`- Cases: ${h.metrics.total} total | executed ${h.metrics.executed} (pass ${h.metrics.passed}, fail ${h.metrics.failed}) | pending ${h.metrics.pending}`);
    lines.push(`- IR recall@5: ${h.metrics.ir.recallAt5 ?? "n/a"}`);
    lines.push(`- IR MRR: ${h.metrics.ir.mrr ?? "n/a"}`);
    lines.push(`- Temporal correctness: ${h.metrics.temporalCorrectness ?? "n/a"}`);
    lines.push(`- Citation validity: ${h.metrics.citationValidity ?? "n/a"}`);
    lines.push(`- Safety violations (false_no_change): ${h.metrics.falseNoChangeViolations}`);
  }
  lines.push("");
  lines.push("## Limits / not measured");
  lines.push("");
  lines.push("- Real embedding model quality: not measured (scripted/fake vectors only for ablation).");
  lines.push("- Real-provider extraction/research semantic quality: not measured.");
  lines.push("- Neo4j integration/index behavior: not measured by this offline eval run.");
  lines.push("- Cold/warm production latency: not measured.");
  lines.push("- Citation precision (support/entailment) is not measured; existing citation_validity signals are structural/exact-span, not semantic support.");
  lines.push("");
  return lines.join("\n");
}
