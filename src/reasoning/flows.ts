import { ids } from "../core/ids.js";
import { dayRangeUtc } from "../core/time.js";
import type { Clock } from "../core/clock.js";
import type {
  EvidenceResolver, EvidenceBundle, StatementStore, EpisodeStore, Synthesizer,
} from "../contracts/ports.js";
import type {
  AnswerRecord, ComparisonOutcome, FlowResult, Observation, PlanOperation, RetrievalPlan,
} from "../contracts/schemas.js";
import { compare } from "../research/compare.js";
import { resolveDateReference } from "../temporal/dateReference.js";
import type { ResearchService } from "../research/service.js";
import type { EntityResolutionService } from "../resolution/service.js";
import type { RetrievalService } from "../retrieval/service.js";
import { executePlan, type ExecutionResult, type StepHandler } from "./executor.js";

export interface FlowDeps<TX extends object> {
  episodes: EpisodeStore;
  statements: StatementStore<TX>;
  retrieval: RetrievalService<TX>;
  resolution: EntityResolutionService<TX>;
  research: ResearchService<TX>;
  synthesizer: Synthesizer;
  evidenceResolver?: EvidenceResolver;
  clock?: Clock;
}

export interface FlowContext {
  question: string;
  tz?: string;
  /** Historical baseline from a stored answer, never a rewrite of it. */
  baseline?: Observation | null;
  answerRecord?: AnswerRecord | null;
  limits?: { maxSteps?: number; maxResearchCalls?: number; deadlineMs?: number };
}

type ResearchOutcomeLike = {
  verdict: string;
  reason?: string;
  run: { attempts: { url?: string; observationId?: string; captureId?: string }[] };
  baseline?: Observation | null;
  current?: Observation | null;
  comparison?: ComparisonOutcome;
};

const asDate = (value: unknown): Date | undefined =>
  typeof value === "string" ? new Date(value) : value instanceof Date ? value : undefined;

/** One handler set for all five flows — no independent orchestration engines. */
export function flowHandlers<TX extends object>(
  deps: FlowDeps<TX>,
  ctx: FlowContext,
  plan: RetrievalPlan,
): Record<PlanOperation, StepHandler> {
  const episodeRecall: StepHandler = async (input) => {
    const tz = String(input.tz ?? ctx.tz ?? plan.tz ?? "UTC");
    const reference = typeof input.date === "string" ? input.date : plan.timeRange?.date;
    const date = reference
      ? resolveDateReference(reference, tz, deps.clock?.now() ?? new Date())
      : null;
    if (!date) return { output: { episodes: [], interpretedAs: null }, evidenceRefs: [] };
    const { from, to } = dayRangeUtc(date, tz);
    const episodes = await deps.episodes.byOccurredRange(from, to);
    return {
      output: {
        episodes,
        interpretedAs: { date, tz, fromUtc: from.toISOString(), toUtc: to.toISOString() },
      },
      evidenceRefs: episodes.map((e) => e.id),
    };
  };

  const statementRecall: StepHandler = async (input) => {
    const statements = await deps.statements.activeAt({
      ids: Array.isArray(input.ids) ? input.ids as string[] : undefined,
      subjectId: typeof input.subjectId === "string" ? input.subjectId : undefined,
      asOfValid: asDate(input.asOfValid ?? plan.asOfValid),
      asOfTx: asDate(input.asOfTx ?? plan.asOfTx),
    });
    return { output: { statements }, evidenceRefs: statements.map((s) => s.id) };
  };

  const hybridRetrieve: StepHandler = async (input) => {
    const result = await deps.retrieval.retrieve({
      text: String(input.text ?? ctx.question),
      entities: Array.isArray(input.entities) ? input.entities as string[] : plan.entities,
      asOfValid: asDate(input.asOfValid ?? plan.asOfValid),
      asOfTx: asDate(input.asOfTx ?? plan.asOfTx),
    });
    return {
      output: { bundle: result.bundle, result },
      evidenceRefs: result.bundle.statements.map((s) => s.id),
    };
  };

  const entityResolve: StepHandler = async (input) => {
    const names = Array.isArray(input.names) ? input.names as string[] : [];
    const decisions = await Promise.all(names.map((name) => deps.resolution.resolve({ mention: { name } })));
    const entities = decisions.flatMap((d) => (d.outcome === "matched" && "entityId" in d ? [d.entityId] : []));
    return { output: { entities, decisions }, evidenceRefs: entities };
  };

  const research: StepHandler = async (input) => {
    const entity = (input.entity ?? {}) as { name?: string; id?: string };
    const outcome = await deps.research.observeUncommitted({
      entity: { name: String(entity.name ?? ctx.question), id: entity.id },
      attribute: String(input.attribute ?? "pricing.amount"),
      dimensions: (input.dimensions ?? {}) as Record<string, string>,
      baseline: (input.baseline as Observation | null | undefined) ?? ctx.baseline ?? null,
    });
    return {
      output: { outcome },
      evidenceRefs: outcome.run.attempts.flatMap((a) => [a.observationId, a.captureId].filter((v): v is string => Boolean(v))),
    };
  };

  const compareStep: StepHandler = async (_input, stepCtx) => {
    const researchOutputs = plan.steps
      .filter((s) => s.op === "research")
      .map((s) => stepCtx.results.get(s.id) as { outcome?: ResearchOutcomeLike } | undefined)
      .filter((v): v is { outcome: ResearchOutcomeLike } => Boolean(v?.outcome));
    const latest = researchOutputs.at(-1)?.outcome;
    if (!latest) return { output: { comparison: null }, evidenceRefs: [] };
    const baseline = latest.baseline ?? ctx.baseline ?? null;
    const current = latest.current ?? null;
    if (!baseline || !current) return { output: { comparison: latest.comparison ?? null }, evidenceRefs: [] };
    return { output: { comparison: compare(baseline, current) }, evidenceRefs: [] };
  };

  const synthesize: StepHandler = async (input, stepCtx) => {
    const statements = plan.steps
      .flatMap((s) => (stepCtx.results.get(s.id) as { statements?: { id: string }[] } | undefined)?.statements ?? []);
    const episodes = plan.steps
      .flatMap((s) => (stepCtx.results.get(s.id) as { episodes?: { id: string }[] } | undefined)?.episodes ?? []);
    const bundle: EvidenceBundle = {
      statements: statements as EvidenceBundle["statements"],
      episodes: episodes as EvidenceBundle["episodes"],
      entities: [], scores: [], planHash: plan.planHash,
    };
    const resolved = deps.evidenceResolver
      ? await deps.evidenceResolver.resolve(statements.map((s) => s.id))
      : [];
    const answer = await deps.synthesizer.synthesize({
      question: String(input.question ?? ctx.question), bundle, evidence: resolved,
    });
    return { output: { answer }, evidenceRefs: answer.citations };
  };

  return {
    episode_recall: episodeRecall,
    statement_recall: statementRecall,
    hybrid_retrieve: hybridRetrieve,
    entity_resolve: entityResolve,
    research,
    compare: compareStep,
    synthesize,
  };
}

/** Execute a plan and flatten its validated outputs into the canonical flow contract. */
export async function runFlow<TX extends object>(
  plan: RetrievalPlan,
  deps: FlowDeps<TX>,
  ctx: FlowContext,
): Promise<{ execution: ExecutionResult; result: FlowResult }> {
  const execution = await executePlan(plan, {
    handlers: flowHandlers(deps, ctx, plan),
    ...(ctx.limits ?? {}),
  });
  const answer = (execution.outputs[Object.keys(execution.outputs).find((id) => id.startsWith("step-") && (execution.outputs[id] as { answer?: unknown })?.answer) ?? ""] as { answer?: FlowResult["answer"] } | undefined)?.answer ?? null;
  const recall = Object.values(execution.outputs).find((v) => v && typeof v === "object" && "interpretedAs" in v) as {
    episodes: { id: string }[];
    interpretedAs: { date: string; tz: string; fromUtc: string; toUtc: string };
  } | undefined;
  const researchOutputs = Object.values(execution.outputs).flatMap((v) =>
    v && typeof v === "object" && "outcome" in v ? [(v as { outcome: ResearchOutcomeLike }).outcome] : []);
  const latest = researchOutputs.at(-1);
  const comparison = Object.values(execution.outputs).find((v) => v && typeof v === "object" && "comparison" in v) as {
    comparison: ComparisonOutcome | null;
  } | undefined;

  const answeredAt = (deps.clock?.now() ?? new Date()).toISOString();
  const answerRecord = answer
    ? {
      id: `ans:${ids.sha256([ctx.question, answeredAt, plan.planHash].join("|"))}`,
      question: ctx.question,
      answeredAt,
      answer,
      evidenceRefs: [...new Set([...execution.evidenceRefs, ...answer.citations])],
      planHash: plan.planHash,
      planSource: plan.source,
      ...(plan.asOfValid ? { asOfValid: plan.asOfValid } : {}),
      ...(plan.asOfTx ? { asOfTx: plan.asOfTx } : {}),
    }
    : null;

  const result: FlowResult = {
    question: ctx.question,
    class: plan.class,
    planHash: plan.planHash,
    planSource: plan.source,
    claims: answer?.claims ?? [],
    evidence: [...new Set([...execution.evidenceRefs, ...(answer?.citations ?? [])])],
    recalled: recall?.interpretedAs
      ? { interpretedAs: recall.interpretedAs, episodes: recall.episodes.map((e) => e.id) }
      : null,
    verdict: latest?.verdict ?? null,
    reason: latest?.reason ?? null,
    perClaimStatuses: latest
      ? (answer?.claims ?? []).map((c) => ({
        claim: c.text, verdict: latest.verdict, reason: latest.reason ?? null, evidenceIds: c.evidenceIds,
      }))
      : [],
    report: {
      baseline: { value: latest?.baseline?.value ?? null },
      current: { value: latest?.current?.value ?? null },
      citations: answer?.citations ?? [],
    },
    sources: [...new Set(latest?.run.attempts.map((a) => a.url ?? "").filter(Boolean) ?? [])],
    conflicts: answer?.conflicts ?? [],
    answer,
    answerRecord,
    evidenceRefs: execution.evidenceRefs,
    steps: execution.steps.map((s) => ({
      stepId: s.stepId, op: s.op, status: s.status, error: s.error ?? null,
    })),
    partial: execution.partial,
  };
  return { execution, result };
}
