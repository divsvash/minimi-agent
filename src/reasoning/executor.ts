import { ids } from "../core/ids.js";
import { ValidationError } from "../core/errors.js";
import { systemClock, type Clock } from "../core/clock.js";
import type { PlanOperation, PlanStep, RetrievalPlan } from "../contracts/schemas.js";
import { canonicalJson } from "../research/normalize.js";
import { clampResearchBudget } from "./budgets.js";

export interface StepContext {
  plan: RetrievalPlan;
  /** The step currently executing, so handlers can read typed predecessor outputs. */
  step: PlanStep;
  /** Validated outputs of earlier steps, by step id. */
  results: ReadonlyMap<string, unknown>;
}

export interface StepOutcome {
  output: unknown;
  /** Ids of episodes/statements/evidence/observations/captures this step relied on. */
  evidenceRefs: string[];
}

export type StepHandler = (input: Record<string, unknown>, context: StepContext) => Promise<StepOutcome>;

export interface ExecutorDeps {
  handlers: Record<PlanOperation, StepHandler>;
  clock?: Clock;
  maxSteps?: number;
  maxResearchCalls?: number;
  deadlineMs?: number;
}

export interface StepResult {
  stepId: string;
  op: PlanOperation;
  status: "ok" | "skipped" | "failed";
  output: unknown;
  evidenceRefs: string[];
  error?: string;
  dedupedFrom?: string;
}

export interface ExecutionResult {
  planHash: string;
  steps: StepResult[];
  outputs: Record<string, unknown>;
  evidenceRefs: string[];
  partial: boolean;
  failures: { stepId: string; error: string }[];
}

const unique = (values: string[]) => [...new Set(values)];

/**
 * Kahn's algorithm with deterministic id tie-breaking. Dependency counts are
 * NOT a valid ordering for a general DAG: a step with one dependency can sit
 * before the deeper chain that produces it.
 */
export function topologicalOrder(plan: RetrievalPlan): PlanStep[] {
  const byId = new Map<string, PlanStep>();
  for (const step of plan.steps) {
    if (byId.has(step.id)) throw new ValidationError(`duplicate plan step id: ${step.id}`);
    byId.set(step.id, step);
  }
  for (const step of plan.steps) {
    for (const dep of step.dependsOn) {
      if (!byId.has(dep)) {
        throw new ValidationError(`step ${step.id} depends on unknown step ${dep}`);
      }
    }
  }

  const indegree = new Map(plan.steps.map((s) => [s.id, s.dependsOn.length]));
  const dependents = new Map<string, string[]>();
  for (const step of plan.steps) {
    for (const dep of step.dependsOn) {
      dependents.set(dep, [...(dependents.get(dep) ?? []), step.id]);
    }
  }

  const ready = plan.steps.filter((s) => indegree.get(s.id) === 0).map((s) => s.id).sort();
  const ordered: PlanStep[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    ordered.push(byId.get(id)!);
    for (const next of (dependents.get(id) ?? []).sort()) {
      const remaining = indegree.get(next)! - 1;
      indegree.set(next, remaining);
      if (remaining === 0) {
        ready.push(next);
        ready.sort();
      }
    }
  }
  if (ordered.length !== plan.steps.length) {
    throw new ValidationError("plan dependency graph contains a cycle");
  }
  return ordered;
}

/**
 * ONE executor for every flow. Topological, bounded, deduplicated, and
 * provenance-carrying. No autonomous replanning: the plan is immutable here.
 */
export async function executePlan(plan: RetrievalPlan, deps: ExecutorDeps): Promise<ExecutionResult> {
  const clock = deps.clock ?? systemClock;
  const started = clock.now().getTime();
  const maxSteps = Math.min(Math.max(deps.maxSteps ?? 8, 1), 8);
  const maxResearch = clampResearchBudget(deps.maxResearchCalls);
  const deadlineMs = Math.max(deps.deadlineMs ?? 10_000, 1);

  const ordered = topologicalOrder(plan); // validates DAG before any provider call
  const failed = new Set<string>();
  const executed: StepResult[] = [];
  const outputs = new Map<string, unknown>();
  const refs: string[] = [];
  const seen = new Map<string, string>();
  const refsByStep = new Map<string, string[]>();
  const failures: { stepId: string; error: string }[] = [];
  let researchCalls = 0;

  for (const step of ordered) {
    if (executed.length >= maxSteps) {
      executed.push({
        stepId: step.id, op: step.op, status: "skipped", output: null,
        evidenceRefs: [], error: "step budget exhausted",
      });
      continue;
    }
    if (clock.now().getTime() - started > deadlineMs) {
      executed.push({
        stepId: step.id, op: step.op, status: "skipped", output: null,
        evidenceRefs: [], error: "execution deadline exceeded",
      });
      continue;
    }
    if (step.dependsOn.some((id) => failed.has(id))) {
      failed.add(step.id);
      executed.push({
        stepId: step.id, op: step.op, status: "skipped", output: null,
        evidenceRefs: [], error: "dependency failed or is unknown",
      });
      continue;
    }
    if (step.op === "research" && researchCalls >= maxResearch) {
      failed.add(step.id);
      executed.push({
        stepId: step.id, op: step.op, status: "skipped", output: null,
        evidenceRefs: [], error: "research fan-out budget exhausted",
      });
      continue;
    }

    // Effective input = static input + the outputs it depends on + temporal
    // plan context. Two steps with the same literal input but different
    // resolved entities/baselines MUST NOT share a cached result.
    const effectiveInput = canonicalJson({
      input: step.input,
      dependencies: step.dependsOn.map((id) => [id, outputs.get(id) ?? null]),
      context: {
        class: plan.class,
        tz: plan.tz,
        asOfValid: plan.asOfValid ?? null,
        asOfTx: plan.asOfTx ?? null,
        entities: plan.entities,
        predicates: plan.predicates,
        hops: plan.hops,
        consistency: plan.consistency,
        needsVerification: plan.needsVerification,
        researchBudget: plan.researchBudget ?? null,
      },
    });
    const key = `exec:${step.op}:${ids.sha256(effectiveInput)}`;
    const prior = seen.get(key);
    if (prior) {
      const inheritedRefs = refsByStep.get(prior) ?? [];
      const result: StepResult = {
        stepId: step.id, op: step.op, status: "ok",
        output: outputs.get(prior), evidenceRefs: [...inheritedRefs], dedupedFrom: prior,
      };
      executed.push(result);
      continue;
    }

    try {
      const outcome = await deps.handlers[step.op](step.input, { plan, step, results: outputs });
      seen.set(key, step.id);
      outputs.set(step.id, outcome.output);
      refsByStep.set(step.id, [...outcome.evidenceRefs]);
      refs.push(...outcome.evidenceRefs);
      if (step.op === "research") researchCalls++;
      executed.push({
        stepId: step.id, op: step.op, status: "ok",
        output: outcome.output, evidenceRefs: outcome.evidenceRefs,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failed.add(step.id);
      failures.push({ stepId: step.id, error: message });
      executed.push({
        stepId: step.id, op: step.op, status: "failed", output: null,
        evidenceRefs: [], error: message,
      });
    }
  }

  return {
    planHash: plan.planHash,
    steps: executed.sort((a, b) => a.stepId.localeCompare(b.stepId)),
    outputs: Object.fromEntries(outputs),
    evidenceRefs: unique(refs),
    partial: failures.length > 0 || executed.some((s) => s.status === "skipped"),
    failures,
  };
}
