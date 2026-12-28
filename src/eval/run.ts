#!/usr/bin/env tsx
/**
 * Evaluation harness entry point (ADR-012).
 *   npm run eval            â€” run all golden cases; exits 1 on any failure, 2 on fixture drift
 *   npm run eval:bless      â€” re-pin fixture drift hashes after an intentional fixture change
 *   npm run eval -- --json  â€” machine-readable report on stdout
 *   npm run eval -- --report docs/eval-results.md --check-thresholds
 */
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { loadCases, runCases, checkDrift, bless, type EvalReport } from "./harness.js";
import { sutRegistry } from "./registry.js";
import { loadQrels } from "./qrels.js";
import { buildBaselineMatrix } from "./baselineMatrix.js";
import { evaluateThresholds } from "./thresholds.js";
import { renderEvalReportMarkdown } from "./reportMarkdown.js";

export interface EvalCliOptions {
  dir: string;
  lockFile: string;
  json: boolean;
  blessMode: boolean;
  /** drift check on by default; disable only for debugging (--no-drift-check). */
  driftCheck: boolean;
  reportPath?: string;
  checkThresholds?: boolean;
  holdoutDir?: string;
  holdoutLockFile?: string;
}

export function parseArgs(argv: string[], cwd: string = process.cwd()): EvalCliOptions {
  const opts: EvalCliOptions = {
    dir: join(cwd, "eval", "golden"),
    lockFile: join(cwd, "eval", "fixtures.lock.json"),
    json: false,
    blessMode: false,
    driftCheck: true,
    checkThresholds: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--dir": opts.dir = argv[++i]!; break;
      case "--lock": opts.lockFile = argv[++i]!; break;
      case "--json": opts.json = true; break;
      case "--bless": opts.blessMode = true; break;
      case "--no-drift-check": opts.driftCheck = false; break;
      case "--report": opts.reportPath = argv[++i]!; break;
      case "--check-thresholds": opts.checkThresholds = true; break;
      case "--holdout-dir": opts.holdoutDir = argv[++i]!; break;
      case "--holdout-lock": opts.holdoutLockFile = argv[++i]!; break;
      default: throw new Error(`unknown flag: ${arg}`);
    }
  }
  return opts;
}

export function formatReport(report: EvalReport): string {
  const lines: string[] = [];
  for (const r of report.results) {
    const mark = r.status === "pass" ? "PASS" : r.status === "fail" ? "FAIL" : "PEND";
    lines.push(`${mark}  ${r.id}  (${r.summary})`);
    if (r.status === "fail") {
      for (const a of r.assertions.filter((a) => !a.pass)) {
        lines.push(`      - ${a.message ?? a.path}; actual=${JSON.stringify(a.actual)}`);
      }
    }
  }
  const m = report.metrics;
  const pct = (v: number | null) => (v === null ? "n/a (no executed cases)" : `${(v * 100).toFixed(1)}%`);
  const challenge = report.challenge;
  const challengeStatus = challenge.complete
    ? "COMPLETE"
    : challenge.scenarios.some((s) => s.status === "failing")
      ? "FAILING"
      : "INCOMPLETE";
  const runStatus = m.failed > 0 ? "FAILING" : m.pending > 0 ? "INCOMPLETE" : "COMPLETE";
  const evaluationComplete = runStatus === "COMPLETE" && challenge.complete;

  lines.push("");
  lines.push(`cases: ${m.total} total | executed=${m.executed} (pass=${m.passed}, fail=${m.failed}) | pending=${m.pending}`);
  if (report.reproducibility) {
    const r = report.reproducibility;
    lines.push(`commit: ${r.commitSha ?? "unknown"} | dataset ${r.datasetVersion} | generated ${r.generatedAt}`);
    lines.push(`evidence classes: ${r.evidenceClasses.join(", ")}`);
    lines.push(`runtime: node ${r.runtime.node} ${r.runtime.platform}/${r.runtime.arch}`);
  }
  lines.push(`historical recall correctness: ${pct(m.recallCorrectness)}`);
  lines.push(`temporal correctness:          ${pct(m.temporalCorrectness)}`);
  lines.push(`correction temporal correctness: ${pct(m.correctionTemporalCorrectness)}`);
  lines.push(`retrieval recall@k (gate):       ${pct(m.retrievalRecallAtK)}`);
  lines.push(`IR cases (qrels):                ${m.ir.cases}`);
  lines.push(`IR recall@1/@3/@5/@10:           ${pct(m.ir.recallAt1)} / ${pct(m.ir.recallAt3)} / ${pct(m.ir.recallAt5)} / ${pct(m.ir.recallAt10)}`);
  lines.push(`IR MRR / nDCG@5:                 ${pct(m.ir.mrr)} / ${pct(m.ir.ndcgAt5)}`);
  lines.push(`citation validity (structural):  ${pct(m.citationValidity)}`);
  lines.push(`evidence span validity:          ${pct(m.evidenceSpanValidity)}`);
  lines.push(`unsupported claim rate:          ${pct(m.unsupportedClaimRate)}`);
  lines.push(`entity grounding:                ${pct(m.entityGrounding)}`);
  lines.push(`candidate path contribution:     ${pct(m.pathContribution)}`);
  lines.push(`verdict accuracy:                ${pct(m.verdictAccuracy)}`);
  lines.push(`false no-change (critical):      ${m.falseNoChangeViolations} (must be 0)`);
  lines.push(`planner fallback cases:          ${pct(m.plannerFallbackRate)}`);
  lines.push(`plan validity:                   ${pct(m.planValidity)}`);
  lines.push(`flow completion:                 ${pct(m.flowCompletion)}`);
  lines.push(`evidence continuity:             ${pct(m.evidenceContinuity)}`);
  lines.push(`fan-out limits:                  ${pct(m.fanoutLimit)}`);
  lines.push(`monitor false-change rate:       ${pct(m.monitorFalseChangeRate)}`);
  lines.push(`monitor false-verified rate:     ${pct(m.monitorFalseVerifiedUnchangedRate)} (critical violations ${m.monitorFalseVerifiedUnchangedViolations})`);
  lines.push(`monitor evidence completeness:   ${pct(m.monitorEvidenceCompleteness)}`);
  lines.push(`monitor idempotency:             ${pct(m.monitorIdempotency)}`);
  lines.push(`schedule lateness ms:            ${m.scheduleLatenessMs?.toFixed(0) ?? "n/a"}`);
  lines.push(`revalidation success:            ${pct(m.revalidationSuccessRate)}`);
  lines.push(`coverage truncation:             ${pct(m.coverageTruncationRate)}`);
  lines.push(`monitor cost per run:            ${m.monitorCostPerRun?.toFixed(2) ?? "n/a"} scripted calls`);
  lines.push(`citation coverage:             ${pct(m.citationCoverage)}`);
  lines.push(`false-unchanged violations:    ${m.falseUnchangedViolations} (must be 0)`);
  lines.push(`latency ms  p50=${m.latencyMs.p50.toFixed(1)}  p95=${m.latencyMs.p95.toFixed(1)}  max=${m.latencyMs.max.toFixed(1)}`);
  lines.push(
    report.cost.basis === "measured"
      ? `provider cost USD:             ${report.cost.totalUsd.toFixed(6)} (measured from ${report.cost.providerCalls} provider call(s) across ${report.cost.casesWithProviderCalls} executed case(s))`
      : "provider cost:                 NOT MEASURED â€” 0 provider calls recorded; zero is not a measured provider cost",
  );

  const ex = report.extraction;
  const score = (s: { mean: number | null; cases: number }) =>
    s.mean === null ? "n/a (no case recorded it)" : `${(s.mean * 100).toFixed(1)}% (n=${s.cases})`;
  lines.push("");
  lines.push(
    `extraction runs:                ${ex.executedCases} scored case(s); provider basis ${ex.providerBasis.toUpperCase()}; ` +
    `semantic quality ${ex.semanticQuality.replace("_", " ").toUpperCase()}`,
  );
  lines.push(`  extraction precision:          ${score(ex.scores.precision)}`);
  lines.push(`  extraction recall:             ${score(ex.scores.recall)}`);
  lines.push(`  provenance validity:           ${score(ex.scores.provenance)}`);
  lines.push(`  negation/modality preserved:   ${score(ex.scores.negationModality)}`);
  lines.push(`  unsupported assertion rate:    ${score(ex.scores.unsupportedAssertionRate)}`);
  lines.push(`  duplicate-on-retry rate:       ${score(ex.scores.duplicateOnRetryRate)}`);
  lines.push("");
  lines.push("challenge scenarios (A/B/C):");
  for (const s of challenge.scenarios) {
    lines.push(
      `  ${s.id}  ${s.status.toUpperCase().padEnd(15)} executed ${s.executed}/${s.total}  pass ${s.passed}  fail ${s.failed}  pending ${s.pending}`,
    );
  }
  lines.push(
    `challenge completion: ${challengeStatus} â€” cases ${challenge.executedCases}/${challenge.totalCases} executed; ` +
    `scenarios complete ${challenge.completeScenarios}/${challenge.totalScenarios}, ` +
    `executable ${challenge.executableScenarios}/${challenge.totalScenarios}, ` +
    `fully executable ${challenge.fullyExecutableScenarios}/${challenge.totalScenarios}`,
  );
  lines.push(
    `run status: ${runStatus} â€” ${m.executed}/${m.total} cases executed, ${m.pending} pending, ${m.failed} failed` +
    (evaluationComplete ? "" : "; this is NOT a complete hiring-challenge evaluation"),
  );
  return lines.join("\n");
}

async function runOne(dir: string, lockFile: string, opts: EvalCliOptions): Promise<EvalReport | { drift: string }> {
  if (opts.driftCheck) {
    const drift = await checkDrift(dir, lockFile);
    if (!drift.ok) {
      const detail = [
        ...drift.mismatched.map((f) => `changed: ${f}`),
        ...drift.missing.map((f) => `missing: ${f}`),
        ...drift.added.map((f) => `added:   ${f}`),
      ].join("\n  ");
      return { drift: `fixture drift detected â€” re-run with --bless only if the fixture change was intentional:\n  ${detail}` };
    }
  }
  const cases = await loadCases(dir);
  let qrels: Awaited<ReturnType<typeof loadQrels>> | undefined;
  try {
    qrels = await loadQrels(join(dir, "..", "qrels.json"));
  } catch {
    // Qrels are optional for standalone/temp suites; IR metrics stay null.
  }
  return runCases(cases, sutRegistry, qrels);
}

export async function runEval(opts: EvalCliOptions): Promise<{ report?: EvalReport; holdoutReport?: EvalReport; exitCode: number; output: string }> {
  if (opts.blessMode) {
    await bless(opts.dir, opts.lockFile);
    return { exitCode: 0, output: `blessed fixtures in ${opts.dir} -> ${opts.lockFile}` };
  }

  const dev = await runOne(opts.dir, opts.lockFile, opts);
  if ("drift" in dev) return { exitCode: 2, output: dev.drift };

  let holdoutReport: EvalReport | undefined;
  if (opts.holdoutDir) {
    const holdoutLock = opts.holdoutLockFile ?? join(opts.holdoutDir, "..", "holdout.lock.json");
    const hold = await runOne(opts.holdoutDir, holdoutLock, opts);
    if ("drift" in hold) return { exitCode: 2, output: hold.drift, report: dev };
    holdoutReport = hold;
  }

  const matrix = buildBaselineMatrix(dev.results);
  const thresholds = evaluateThresholds({
    devMetrics: dev.metrics,
    devMatrix: matrix,
    holdoutMetrics: holdoutReport?.metrics ?? null,
    devResults: dev.results,
    holdoutResults: holdoutReport?.results ?? [],
  });

  if (opts.reportPath) {
    const md = renderEvalReportMarkdown({ dev, holdout: holdoutReport, matrix, thresholds });
    await mkdir(dirname(opts.reportPath), { recursive: true });
    await writeFile(opts.reportPath, md, "utf8");
  }

  const parts: string[] = [];
  parts.push(opts.json ? JSON.stringify({ dev, holdout: holdoutReport ?? null, baselineMatrix: matrix, thresholds }, null, 2) : formatReport(dev));
  if (holdoutReport && !opts.json) {
    parts.push("");
    parts.push("=== holdout ===");
    parts.push(formatReport(holdoutReport));
  }
  if (!opts.json) {
    parts.push("");
    parts.push("baseline matrix (A-E):");
    for (const r of matrix.rows) {
      parts.push(`  ${r.config}: status=${r.status} recall@5=${r.recallAt5 ?? "n/a"} mrr=${r.mrr ?? "n/a"} ndcg@5=${r.ndcgAt5 ?? "n/a"}`);
    }
    parts.push(`  best individual leg recall@5 (A/B/C only): ${matrix.bestSingleLegRecallAt5 ?? "n/a"} (${matrix.bestSingleLegConfig ?? "n/a"})`);
    parts.push(`  best ablation recall@5 overall (A-E, includes combined D): ${matrix.bestAblationRecallAt5 ?? "n/a"}`);
    parts.push(`  hybrid (E) advantage over best individual single leg: ${matrix.hybridAdvantageRecallAt5 ?? "n/a"}`);
    parts.push(`  note: D is combined (graph+fulltext), not a single leg; threshold compares E to A/B/C only`);
    parts.push("threshold checks:");
    for (const c of thresholds.checks) {
      parts.push(`  [${c.status}] ${c.name}: actual=${c.actual ?? "n/a"} expected ${c.expected}`);
    }
    if (opts.reportPath) parts.push(`report written: ${opts.reportPath}`);
  }

  let exitCode = dev.failures > 0 ? 1 : 0;
  if (holdoutReport && holdoutReport.failures > 0) exitCode = 1;
  if (opts.checkThresholds && thresholds.hasFailures) exitCode = 1;
  return { report: dev, holdoutReport, exitCode, output: parts.join("\n") };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { exitCode, output } = await runEval(parseArgs(argv));
  console.log(output);
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  });
}


