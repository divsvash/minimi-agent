import { ids } from "../core/ids.js";
import { systemClock, type Clock } from "../core/clock.js";
import type { PlanOperation, RetrievalPlan } from "../contracts/schemas.js";

export interface StepContext {
  plan: RetrievalPlan;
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
 * ONE executor for every flow. Topological, bounded, deduplicated, and
 * provenance-carrying. No autonomous replanning: the plan is immutable here.
 */
export async function executePlan(plan: RetrievalPlan, deps: ExecutorDeps): Promise<ExecutionResult> {
  const clock = deps.clock ?? systemClock;
  const started = clock.now().getTime();
  const maxSteps = Math.min(Math.max(deps.maxSteps ?? 8, 1), 8);
  const maxResearch = Math.min(Math.max(deps.maxResearchCalls ?? 4, 0), 8);
  const deadlineMs = Math.max(deps.deadlineMs ?? 10_000, 1);

  const byId = new Map(plan.steps.map((s) => [s.id, s]));
  const failed = new Set<string>();
  const executed: StepResult[] = [];
  const outputs = new Map<string, unknown>();
  const refs: string[] = [];
  const seen = new Map<string, string>();
  const failures: { stepId: string; error: string }[] = [];
  let researchCalls = 0;

  const ordered = [...plan.steps].sort((a, b) => {
    const da = a.dependsOn.length;
    const db = b.dependsOn.length;
    return da - db || a.id.localeCompare(b.id);
  });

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
    if (step.dependsOn.some((id) => failed.has(id) || !byId.has(id))) {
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

    const key = `exec:${step.op}:${ids.sha256(JSON.stringify(step.input))}`;
    const prior = seen.get(key);
    if (prior) {
      const result: StepResult = {
        stepId: step.id, op: step.op, status: "ok",
        output: outputs.get(prior), evidenceRefs: [], dedupedFrom: prior,
      };
      executed.push(result);
      continue;
    }

    try {
      const outcome = await deps.handlers[step.op](step.input, { plan, results: outputs });
      seen.set(key, step.id);
      outputs.set(step.id, outcome.output);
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
