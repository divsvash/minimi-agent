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
  /** Explicit entity mentions to resolve for fan-out (planner or caller supplied). */
  entityNames?: string[];
}

type PerEntityResearch = {
  entityId: string;
  attribute: string;
  outcome: ResearchOutcomeLike;
  evidenceRefs: string[];
};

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

/** Typed access to a predecessor step's validated output. */
function dependency<T>(results: ReadonlyMap<string, unknown>, stepId: string, key: string): T | undefined {
  const output = results.get(stepId);
  if (!output || typeof output !== "object" || !(key in output)) return undefined;
  return (output as Record<string, unknown>)[key] as T;
}

/**
 * Plan-to-execution bridge: validated plan fields become effective step inputs.
 * Static step.input still wins when it supplies an explicit value.
 */
function effectiveInput(
  raw: Record<string, unknown>,
  plan: RetrievalPlan,
  ctx: FlowContext,
): Record<string, unknown> {
  const merged = { ...raw };
  const defaults: Record<string, unknown> = {
    question: ctx.question,
    tz: ctx.tz ?? plan.tz,
    entities: plan.entities,
    predicates: plan.predicates,
    names: plan.entities,
    hops: plan.hops,
    predicate: plan.predicates[0],
    asOfValid: plan.asOfValid,
    asOfTx: plan.asOfTx,
    date: plan.timeRange?.date,
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (merged[key] === undefined) merged[key] = value;
  }
  return merged;
}

/** One handler set for all five flows — no independent orchestration engines. */
export function flowHandlers<TX extends object>(
  deps: FlowDeps<TX>,
  ctx: FlowContext,
  plan: RetrievalPlan,
): Record<PlanOperation, StepHandler> {
  const episodeRecall: StepHandler = async (input) => {
    const tz = String(input.tz ?? ctx.tz ?? plan.tz ?? "UTC");
    const reference = typeof input.date === "string" ? input.date : plan.timeRange?.date;
    const resolution = reference
      ? resolveDateReference(reference, tz, deps.clock?.now() ?? new Date())
      : null;
    const ambiguity = resolution && resolution.status !== "resolved"
      ? {
        status: resolution.status,
        candidates: "candidates" in resolution ? resolution.candidates : [],
        reason: resolution.reason,
      }
      : null;
    if (!resolution || resolution.status !== "resolved") {
      // An unresolved reference must never silently become a day search.
      return { output: { episodes: [], interpretedAs: null, ambiguity }, evidenceRefs: [] };
    }
    const date = resolution.date;
    const { from, to } = dayRangeUtc(date, tz);
    const episodes = await deps.episodes.byOccurredRange(from, to);
    return {
      output: {
        episodes,
        interpretedAs: { date, tz, fromUtc: from.toISOString(), toUtc: to.toISOString() },
        ambiguity: null,
      },
      evidenceRefs: episodes.map((e) => e.id),
    };
  };

  const statementRecall: StepHandler = async (input) => {
    const statements = await deps.statements.activeAt({
      ids: Array.isArray(input.ids) ? input.ids as string[] : undefined,
      subjectId: typeof input.subjectId === "string" ? input.subjectId : undefined,
      predicate: typeof input.predicate === "string" ? input.predicate : undefined,
      asOfValid: asDate(input.asOfValid ?? plan.asOfValid),
      asOfTx: asDate(input.asOfTx ?? plan.asOfTx),
    });
    return { output: { statements }, evidenceRefs: statements.map((s) => s.id) };
  };

  const hybridRetrieve: StepHandler = async (input) => {
    const result = await deps.retrieval.retrieve({
      text: String(input.text ?? ctx.question),
      entities: Array.isArray(input.entities) ? input.entities as string[] : plan.entities,
      predicates: Array.isArray(input.predicates) ? input.predicates as string[] : plan.predicates,
      hops: typeof input.hops === "number" ? input.hops : plan.hops,
      asOfValid: asDate(input.asOfValid ?? plan.asOfValid),
      asOfTx: asDate(input.asOfTx ?? plan.asOfTx),
    });
    return {
      output: { bundle: result.bundle, result },
      evidenceRefs: result.bundle.statements.map((s) => s.id),
    };
  };

  const entityResolve: StepHandler = async (input) => {
    const names = (Array.isArray(input.names) ? input.names as string[] : [])
      .concat(ctx.entityNames ?? [])
      .concat(plan.entities);
    const uniqueNames = [...new Set(names)];
    const decisions = await Promise.all(uniqueNames.map((name) => deps.resolution.resolve({ mention: { name } })));
    const entities = decisions.flatMap((d) => (d.outcome === "matched" && "entityId" in d ? [d.entityId] : []));
    const unresolved = uniqueNames.filter((_, i) => decisions[i]!.outcome !== "matched");
    return { output: { entities, unresolved, decisions }, evidenceRefs: entities };
  };

  const research: StepHandler = async (input, stepCtx) => {
    // Typed predecessor outputs win: a resolver step's `entities` is consumed
    // by operation, not by hoping the ids were copied into this step's input.
    const predecessors = stepCtx.step.dependsOn
      .flatMap((id) => plan.steps.filter((s) => s.id === id));
    const resolved = predecessors
      .filter((s) => s.op === "entity_resolve")
      .flatMap((s) => dependency<string[]>(stepCtx.results, s.id, "entities") ?? []);
    const explicitFrom = typeof input.entitiesFromStep === "string"
      ? dependency<string[]>(stepCtx.results, input.entitiesFromStep, "entities") ?? []
      : [];
    const fromStep = [...new Set([...resolved, ...explicitFrom])];
    const explicit = String((input.entity as { name?: string; id?: string } | undefined)?.id
      ?? (input.entity as { name?: string; id?: string } | undefined)?.name ?? "");
    const planned = Array.isArray(input.entities) ? input.entities.map(String) : [];
    const entityIds = fromStep.length > 0
      ? fromStep
      : explicit
        ? [explicit]
        : planned.length > 0
          ? planned
          : [String(input.question ?? ctx.question)];
    const attributes = Array.isArray(input.attributes) && input.attributes.length > 0
      ? input.attributes.map(String)
      : [String(input.attribute ?? "pricing.amount")];
    const budget = Math.max(ctx.limits?.maxResearchCalls ?? 4, 1);
    const pairs = entityIds.flatMap((entityId) => attributes.map((attribute) => ({ entityId, attribute })))
      .slice(0, budget);
    const perEntity = await Promise.all(pairs.map(async ({ entityId, attribute }) => {
      const outcome = await deps.research.observeUncommitted({
        entity: { name: entityId, id: entityId },
        attribute,
        dimensions: (input.dimensions ?? {}) as Record<string, string>,
        baseline: (input.baseline as Observation | null | undefined) ?? ctx.baseline ?? null,
      });
      const evidenceRefs = outcome.run.attempts.flatMap((a) =>
        [a.observationId, a.captureId].filter((v): v is string => Boolean(v)));
      return { entityId, attribute, outcome, evidenceRefs };
    }));
    return {
      output: {
        outcome: perEntity[0]?.outcome ?? null,
        outcomes: perEntity.map((e) => e.outcome),
        perEntity,
      },
      evidenceRefs: perEntity.flatMap((e) => e.evidenceRefs),
    };
  };

  const compareStep: StepHandler = async (_input, stepCtx) => {
    const entries = stepCtx.step.dependsOn
      .flatMap((id) => plan.steps.filter((s) => s.id === id && s.op === "research"))
      .flatMap((s) => dependency<PerEntityResearch[]>(stepCtx.results, s.id, "perEntity") ?? []);
    const perEntity = entries.map((entry) => {
      const baseline = entry.outcome.baseline ?? ctx.baseline ?? null;
      const current = entry.outcome.current ?? null;
      const comparison = baseline && current
        ? compare(baseline, current)
        : entry.outcome.comparison ?? null;
      return {
        entityId: entry.entityId,
        attribute: entry.attribute,
        verdict: entry.outcome.verdict,
        reason: entry.outcome.reason ?? null,
        comparison,
        evidenceRefs: entry.evidenceRefs,
      };
    });
    return {
      output: { comparison: perEntity[0]?.comparison ?? null, perEntity },
      evidenceRefs: perEntity.flatMap((e) => e.evidenceRefs),
    };
  };

  const synthesize: StepHandler = async (input, stepCtx) => {
    const statements = plan.steps
      .flatMap((s) => dependency<{ id: string }[]>(stepCtx.results, s.id, "statements") ?? []);
    const episodes = plan.steps
      .flatMap((s) => dependency<{ id: string }[]>(stepCtx.results, s.id, "episodes") ?? []);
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

  const withPlanContext = (handler: StepHandler): StepHandler =>
    async (raw, stepCtx) => handler(effectiveInput(raw, plan, ctx), stepCtx);

  return {
    episode_recall: withPlanContext(episodeRecall),
    statement_recall: withPlanContext(statementRecall),
    hybrid_retrieve: withPlanContext(hybridRetrieve),
    entity_resolve: withPlanContext(entityResolve),
    research: withPlanContext(research),
    compare: withPlanContext(compareStep),
    synthesize: withPlanContext(synthesize),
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
    interpretedAs: { date: string; tz: string; fromUtc: string; toUtc: string } | null;
    ambiguity?: { status: "ambiguous" | "invalid"; candidates: string[]; reason: string } | null;
  } | undefined;
  const researchOutputs = Object.values(execution.outputs).flatMap((v) =>
    v && typeof v === "object" && "outcome" in v ? [(v as { outcome: ResearchOutcomeLike }).outcome] : []);
  const latest = researchOutputs.at(-1);
  const comparison = Object.values(execution.outputs).find((v) => v && typeof v === "object" && "comparison" in v) as {
    comparison: ComparisonOutcome | null;
  } | undefined;
  // Research and compare steps both carry per-entity results; keep one entry
  // per entity/attribute (evidence is identical for the two representations).
  const perEntitySeen = new Set<string>();
  const perEntity = Object.values(execution.outputs).flatMap((v) => {
    if (!v || typeof v !== "object" || !("perEntity" in v)) return [];
    return (v as { perEntity: FlowResult["perEntity"] }).perEntity.filter((entry) => {
      const key = `${entry.entityId}|${entry.attribute}`;
      if (perEntitySeen.has(key)) return false;
      perEntitySeen.add(key);
      return true;
    });
  });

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
    recalled: recall
      ? {
        interpretedAs: recall.interpretedAs,
        episodes: recall.episodes.map((e) => e.id),
        ...(recall.ambiguity ? { ambiguity: recall.ambiguity } : {}),
      }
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
    originalAnswer: ctx.answerRecord ?? null,
    perEntity,
    evidenceRefs: execution.evidenceRefs,
    steps: execution.steps.map((s) => ({
      stepId: s.stepId, op: s.op, status: s.status, error: s.error ?? null,
    })),
    partial: execution.partial,
  };
  return { execution, result };
}
