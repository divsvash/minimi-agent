import { ids } from "../core/ids.js";
import { dayRangeUtc } from "../core/time.js";
import type { Clock } from "../core/clock.js";
import type {
  EvidenceResolver, EvidenceBundle, StatementStore, EpisodeStore, Synthesizer, ResearchSynthesisInput,
  MonitorEvidenceInput,
} from "../contracts/ports.js";
import type {
  AnswerRecord, ComparisonOutcome, Episode, FlowResult, Observation, PlanOperation,
  RetrievalPlan, Statement,
} from "../contracts/schemas.js";
import { compare } from "../research/compare.js";
import { resolveDateReference } from "../temporal/dateReference.js";
import type { ResearchService } from "../research/service.js";
import type { EntityResolutionService } from "../resolution/service.js";
import type { RetrievalService } from "../retrieval/service.js";
import { executePlan, type ExecutionResult, type StepHandler } from "./executor.js";
import { clampResearchBudget } from "./budgets.js";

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
  /** Relevant monitor outcomes only — never every monitor in the system. */
  monitor?: MonitorEvidenceInput;
}

type PerEntityResearch = {
  entityId: string;
  entityName: string;
  attribute: string;
  outcome: ResearchOutcomeLike;
  evidenceRefs: string[];
  sourceStatementIds: string[];
  context: string | null;
};

type ResearchCoverage = {
  strategy: "cover_shortlist" | "bounded_partial";
  requiredCalls: number;
  executedCalls: number;
  truncated: boolean;
  skipped: { entityId: string; attribute: string }[];
};

type DiscoveredMention = {
  name: string;
  entityId: string | null;
  outcome: string;
  statementIds: string[];
  context: string | null;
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

const EPISODE_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "these", "those", "from", "into",
  "what", "which", "who", "when", "where", "why", "how", "was", "were", "are",
  "did", "does", "have", "has", "had", "you", "they", "them", "their", "our",
  "still", "correct", "changed", "change", "changes", "about", "since", "after",
  "before", "on", "at", "in", "by", "to", "of", "is", "it", "we", "i", "a", "an",
]);

/** Bounded reference terms for semantic episode recall from a question. */
function episodeSearchTerms(question: string): string[] {
  const tokens = [...new Set(question.toLowerCase().match(/[a-z0-9]+/g) ?? [])];
  return [question, ...tokens.filter((t) => t.length > 2 && !EPISODE_STOPWORDS.has(t))].slice(0, 8);
}

/** Recover shortlisted entity mentions from the statements supported by recalled episodes. */
function discoverShortlistMentions(statements: readonly Statement[]): Map<string, { statementIds: string[]; context: string | null }> {
  const found = new Map<string, { statementIds: string[]; context: string | null }>();
  const shortlistPredicates = new Set(["shortlisted", "selected", "decided", "preferred", "considered"]);
  for (const statement of statements) {
    if (statement.polarity === "negative") continue;
    if (statement.modality !== "shortlisted" && !shortlistPredicates.has(statement.predicate)) continue;
    const name = statement.objectKind === "entity"
      ? statement.objectValue ?? statement.objectId
      : statement.objectValue;
    if (typeof name !== "string" || !name.trim()) continue;
    if (/^(we|you|they|our|their|team|sales team)$/i.test(name.trim())) continue;
    const key = name.trim();
    const current = found.get(key) ?? { statementIds: [], context: null };
    current.statementIds.push(statement.id);
    current.context = statement.predicateQualifier?.context ?? statement.predicate;
    found.set(key, current);
  }
  return found;
}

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
    if (!reference) {
      // No calendar reference: retrieve the historical conversation semantically
      // from the question and its references, not from an invented date window.
      const terms = episodeSearchTerms(String(input.text ?? ctx.question));
      const batches = await Promise.all(terms.map((term) => deps.episodes.search(term)));
      const byId = new Map<string, Episode>();
      for (const batch of batches) {
        for (const episode of batch) byId.set(episode.id, episode);
      }
      const episodes = [...byId.values()]
        .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.seq - b.seq)
        .slice(0, 8);
      return {
        output: { episodes, interpretedAs: null, mode: "semantic", ambiguity: null },
        evidenceRefs: episodes.map((e) => e.id),
      };
    }
    const resolution = resolveDateReference(reference, tz, deps.clock?.now() ?? new Date());
    const ambiguity = resolution.status !== "resolved"
      ? {
        status: resolution.status,
        candidates: "candidates" in resolution ? resolution.candidates : [],
        reason: resolution.reason,
      }
      : null;
    if (resolution.status !== "resolved") {
      // An unresolved reference must never silently become a day search.
      return { output: { episodes: [], interpretedAs: null, mode: "date", ambiguity }, evidenceRefs: [] };
    }
    const date = resolution.date;
    const { from, to } = dayRangeUtc(date, tz);
    const episodes = await deps.episodes.byOccurredRange(from, to);
    return {
      output: {
        episodes,
        interpretedAs: { date, tz, fromUtc: from.toISOString(), toUtc: to.toISOString() },
        mode: "date",
        ambiguity: null,
      },
      evidenceRefs: episodes.map((e) => e.id),
    };
  };

  const statementRecall: StepHandler = async (input, stepCtx) => {
    const episodeIds = stepCtx.step.dependsOn
      .flatMap((id) => plan.steps.filter((s) => s.id === id && s.op === "episode_recall"))
      .flatMap((s) => dependency<Episode[]>(stepCtx.results, s.id, "episodes")?.map((e) => e.id) ?? []);
    const statements = await deps.statements.activeAt({
      ids: Array.isArray(input.ids) ? input.ids as string[] : undefined,
      episodeIds: episodeIds.length > 0 ? [...new Set(episodeIds)] : undefined,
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
      consistency: (input.consistency as "default" | "strong" | undefined) ?? plan.consistency,
      asOfValid: asDate(input.asOfValid ?? plan.asOfValid),
      asOfTx: asDate(input.asOfTx ?? plan.asOfTx),
    });
    return {
      output: { bundle: result.bundle, result },
      evidenceRefs: result.bundle.statements.map((s) => s.id),
    };
  };

  const entityResolve: StepHandler = async (input, stepCtx) => {
    const sourceStatements = stepCtx.step.dependsOn
      .flatMap((id) => plan.steps.filter((s) => s.id === id && s.op === "statement_recall"))
      .flatMap((s) => dependency<Statement[]>(stepCtx.results, s.id, "statements") ?? []);
    const discovered = discoverShortlistMentions(sourceStatements);
    const names = [...new Set([
      ...(Array.isArray(input.names) ? input.names.map(String) : []),
      ...(ctx.entityNames ?? []),
      ...plan.entities,
      ...discovered.keys(),
    ])];
    const decisions = await Promise.all(names.map((name) => deps.resolution.resolve({ mention: { name } })));
    const mentions: DiscoveredMention[] = names.map((name, index) => {
      const decision = decisions[index]!;
      const source = discovered.get(name);
      return {
        name,
        entityId: decision.outcome === "matched" && "entityId" in decision ? decision.entityId : null,
        outcome: decision.outcome,
        statementIds: source?.statementIds ?? [],
        context: source?.context ?? null,
      };
    });
    const entities = [...new Set(mentions.flatMap((m) => m.entityId ? [m.entityId] : []))];
    const unresolved = mentions.filter((m) => !m.entityId).map((m) => m.name);
    const evidenceRefs = [...new Set([...entities, ...mentions.flatMap((m) => m.statementIds)])];
    return { output: { entities, unresolved, mentions, decisions }, evidenceRefs };
  };

  const research: StepHandler = async (input, stepCtx) => {
    // Typed predecessor outputs win: a resolver step's `entities` is consumed
    // by operation, not by hoping the ids were copied into this step's input.
    const predecessors = stepCtx.step.dependsOn
      .flatMap((id) => plan.steps.filter((s) => s.id === id));
    const resolved = predecessors
      .filter((s) => s.op === "entity_resolve")
      .flatMap((s) => dependency<string[]>(stepCtx.results, s.id, "entities") ?? []);
    const mentions = predecessors
      .filter((s) => s.op === "entity_resolve")
      .flatMap((s) => dependency<DiscoveredMention[]>(stepCtx.results, s.id, "mentions") ?? []);
    const mentionByEntity = new Map(mentions.filter((m) => m.entityId).map((m) => [m.entityId!, m]));
    // Keep the canonical mention name for discovery; the graph id is only an
    // identity pointer and must never become a provider search term.
    const nameById = new Map<string, string>();
    for (const mention of mentions) {
      if (mention.entityId) nameById.set(mention.entityId, mention.name);
    }
    const explicitEntity = (input.entity ?? {}) as { name?: string; id?: string };
    const explicitId = String(explicitEntity.id ?? explicitEntity.name ?? "");
    const explicitName = String(explicitEntity.name ?? explicitEntity.id ?? "");
    if (explicitId) nameById.set(explicitId, explicitName);
    const explicitFrom = typeof input.entitiesFromStep === "string"
      ? dependency<string[]>(stepCtx.results, input.entitiesFromStep, "entities") ?? []
      : [];
    const fromStep = [...new Set([...resolved, ...explicitFrom])];
    const planned = Array.isArray(input.entities) ? input.entities.map(String) : [];
    for (const name of planned) nameById.set(name, name);
    const fallback = String(input.question ?? ctx.question);
    nameById.set(fallback, fallback);
    const entityIds = fromStep.length > 0
      ? fromStep
      : explicitId
        ? [explicitId]
        : planned.length > 0
          ? planned
          : [fallback];
    const attributes = Array.isArray(input.attributes) && input.attributes.length > 0
      ? input.attributes.map(String)
      : [String(input.attribute ?? "pricing.amount")];
    const strategy = plan.researchBudget?.strategy ?? "bounded_partial";
    const budget = Math.min(
      plan.researchBudget?.maxCalls ?? 10,
      clampResearchBudget(ctx.limits?.maxResearchCalls),
    );
    const required = entityIds.flatMap((entityId) => attributes.map((attribute) => ({
      entityId,
      entityName: nameById.get(entityId) ?? entityId,
      attribute,
    })));
    const pairs = required.slice(0, budget);
    const skipped = required.slice(budget);
    const coverage: ResearchCoverage = {
      strategy,
      requiredCalls: required.length,
      executedCalls: pairs.length,
      truncated: skipped.length > 0,
      skipped,
    };
    const baselineFromContext = (input.baseline as Observation | null | undefined) ?? ctx.baseline;
    const perEntity = await Promise.all(pairs.map(async ({ entityId, entityName, attribute }) => {
      const outcome = await deps.research.observeUncommitted({
        entity: { name: entityName, id: entityId },
        attribute,
        dimensions: (input.dimensions ?? {}) as Record<string, string>,
        // undefined lets ResearchService read the per-entity baseline from the
        // store; explicit null still means "no baseline" for verification cases.
        ...(baselineFromContext !== undefined ? { baseline: baselineFromContext } : {}),
      });
      const mention = mentionByEntity.get(entityId);
      const sourceStatementIds = mention?.statementIds ?? [];
      const evidenceRefs = [...new Set([
        ...outcome.run.attempts.flatMap((a) =>
          [a.observationId, a.captureId].filter((v): v is string => Boolean(v))),
        ...sourceStatementIds,
      ])];
      return {
        entityId,
        entityName,
        attribute,
        outcome,
        evidenceRefs,
        sourceStatementIds,
        context: mention?.context ?? null,
      };
    }));
    return {
      output: {
        outcome: perEntity[0]?.outcome ?? null,
        outcomes: perEntity.map((e) => e.outcome),
        perEntity,
        researchCoverage: coverage,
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
        entityName: entry.entityName ?? entry.entityId,
        attribute: entry.attribute,
        verdict: entry.outcome.verdict,
        reason: entry.outcome.reason ?? null,
        comparison,
        evidenceRefs: entry.evidenceRefs,
        sourceStatementIds: entry.sourceStatementIds ?? [],
        context: entry.context ?? null,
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
    const perEntity: ResearchSynthesisInput["perEntity"] = plan.steps
      .filter((s) => s.op === "research")
      .flatMap((s) => dependency<PerEntityResearch[]>(stepCtx.results, s.id, "perEntity") ?? [])
      .map((entry) => ({
        entityId: entry.entityId,
        entityName: entry.entityName ?? entry.entityId,
        attribute: entry.attribute,
        verdict: entry.outcome.verdict,
        reason: entry.outcome.reason ?? null,
        baselineValue: entry.outcome.baseline?.value ?? ctx.baseline?.value ?? null,
        currentValue: entry.outcome.current?.value ?? null,
        comparisonVerdict: entry.outcome.comparison?.verdict ?? null,
        evidenceIds: entry.evidenceRefs,
        sources: [...new Set(entry.outcome.run.attempts.map((a) => a.url).filter((v): v is string => Boolean(v)))],
      }));
    const unresolved = plan.steps
      .filter((s) => s.op === "entity_resolve")
      .flatMap((s) => dependency<string[]>(stepCtx.results, s.id, "unresolved") ?? []);
    const coverage = plan.steps
      .filter((s) => s.op === "research")
      .map((s) => dependency<ResearchCoverage>(stepCtx.results, s.id, "researchCoverage"))
      .find((c): c is ResearchCoverage => Boolean(c)) ?? null;
    const answer = await deps.synthesizer.synthesize({
      question: String(input.question ?? ctx.question), bundle, evidence: resolved,
      ...(perEntity.length > 0 || unresolved.length > 0 || coverage
        ? { research: { perEntity, unresolved, coverage } }
        : {}),
      ...(ctx.monitor ? { monitor: ctx.monitor } : {}),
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
    mode?: "date" | "semantic";
    ambiguity?: { status: "ambiguous" | "invalid"; candidates: string[]; reason: string } | null;
  } | undefined;
  const researchOutputs = Object.values(execution.outputs).flatMap((v) =>
    v && typeof v === "object" && "outcome" in v ? [(v as { outcome: ResearchOutcomeLike }).outcome] : []);
  const latest = researchOutputs.at(-1);
  const coverageOutput = Object.values(execution.outputs).find((v) =>
    v && typeof v === "object" && "researchCoverage" in v) as { researchCoverage: ResearchCoverage } | undefined;
  const researchCoverage: ResearchCoverage | null = coverageOutput?.researchCoverage ?? (
    execution.steps.some((s) => s.op === "research" && s.status === "skipped")
      ? {
        strategy: plan.researchBudget?.strategy ?? "bounded_partial",
        requiredCalls: 0, executedCalls: 0, truncated: true, skipped: [],
      }
      : null
  );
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
        ...(recall.mode ? { mode: recall.mode } : {}),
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
    researchCoverage,
    evidenceRefs: execution.evidenceRefs,
    steps: execution.steps.map((s) => ({
      stepId: s.stepId, op: s.op, status: s.status, error: s.error ?? null,
    })),
    partial: execution.partial || Boolean(researchCoverage?.truncated) || Boolean(answer?.partial),
  };
  return { execution, result };
}
