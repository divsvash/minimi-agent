import { test } from "node:test";
import assert from "node:assert/strict";
import { ValidationError } from "../core/errors.js";
import type { PlanStep } from "../contracts/schemas.js";
import { executePlan, type ExecutorDeps, type StepHandler } from "./executor.js";
import { buildPlan } from "./router.js";

const step = (n: number, op: PlanStep["op"], dependsOn: string[] = [], input: Record<string, unknown> = {}): PlanStep => ({
  id: `step-${n}`, op, dependsOn, input,
});

const plan = (steps: PlanStep[]) => buildPlan({
  question: "test question", class: "Q5", source: "router", tz: "UTC",
  entities: [], predicates: [], hops: 1, needsVerification: false, steps, fallbackAttempts: 0,
});

const deps = (handler: StepHandler, over: Partial<ExecutorDeps> = {}): ExecutorDeps => ({
  handlers: {
    episode_recall: handler, statement_recall: handler, hybrid_retrieve: handler,
    entity_resolve: handler, research: handler, compare: handler, synthesize: handler,
  },
  ...over,
});

test("topological order follows dependencies, not dependency counts", async () => {
  const order: string[] = [];
  const p = plan([
    step(1, "hybrid_retrieve", ["step-3"], { marker: "one" }),
    step(2, "hybrid_retrieve", [], { marker: "two" }),
    step(3, "hybrid_retrieve", ["step-2"], { marker: "three" }),
  ]);
  const result = await executePlan(p, deps(async (input) => {
    order.push(String(input.marker));
    return { output: null, evidenceRefs: [] };
  }));
  assert.deepEqual(order, ["two", "three", "one"]);
  assert.equal(result.partial, false);
});

test("cycles, unresolved dependencies and duplicate ids are rejected before execution", async () => {
  let calls = 0;
  const handler = deps(async () => {
    calls++;
    return { output: null, evidenceRefs: [] };
  });
  await assert.rejects(
    () => executePlan(plan([
      step(1, "hybrid_retrieve", ["step-2"]),
      step(2, "hybrid_retrieve", ["step-1"]),
    ]), handler),
    (err: unknown) => err instanceof ValidationError && err.message.includes("cycle"),
  );
  await assert.rejects(
    () => executePlan(plan([step(1, "hybrid_retrieve", ["step-9"])]), handler),
    (err: unknown) => err instanceof ValidationError && err.message.includes("unknown step"),
  );
  await assert.rejects(
    () => executePlan(plan([
      step(1, "hybrid_retrieve", [], { marker: "a" }),
      step(1, "hybrid_retrieve", [], { marker: "b" }),
    ]), handler),
    (err: unknown) => err instanceof ValidationError && err.message.includes("duplicate"),
  );
  assert.equal(calls, 0);
});

test("steps execute in dependency order with validated outputs and provenance", async () => {
  const seen: string[] = [];
  const result = await executePlan(
    plan([step(1, "hybrid_retrieve"), step(2, "synthesize", ["step-1"])]),
    deps(async (input, ctx) => {
      seen.push(String(input.marker ?? ""));
      return {
        output: { marker: input.marker ?? "", fromStep1: ctx.results.get("step-1") ?? null },
        evidenceRefs: [`ref-${seen.length}`],
      };
    }),
  );
  assert.deepEqual(result.evidenceRefs, ["ref-1", "ref-2"]);
  assert.equal(result.steps.find((s) => s.stepId === "step-2")!.status, "ok");
  assert.equal(result.partial, false);
});

test("equivalent steps are deduplicated and reuse the first output", async () => {
  let calls = 0;
  const result = await executePlan(
    plan([
      step(1, "hybrid_retrieve", [], { q: "same" }),
      step(2, "hybrid_retrieve", [], { q: "same" }),
    ]),
    deps(async () => {
      calls++;
      return { output: { calls }, evidenceRefs: [`ref-${calls}`] };
    }),
  );
  assert.equal(calls, 1);
  const second = result.steps.find((s) => s.stepId === "step-2")!;
  assert.equal(second.dedupedFrom, "step-1");
  assert.deepEqual(second.output, { calls: 1 });
  assert.deepEqual(second.evidenceRefs, ["ref-1"], "reused steps keep the original provenance");
});

test("identical static inputs with different dependency outputs are not deduplicated", async () => {
  let researchCalls = 0;
  const result = await executePlan(
    plan([
      step(1, "entity_resolve", [], { names: ["A"] }),
      step(2, "entity_resolve", [], { names: ["B"] }),
      step(3, "research", ["step-1"], { attribute: "pricing.amount" }),
      step(4, "research", ["step-2"], { attribute: "pricing.amount" }),
    ]),
    deps(async (input, ctx) => {
      if ("names" in input) return { output: { entities: input.names }, evidenceRefs: [] };
      researchCalls++;
      return {
        output: { from: Object.values(ctx.results).find((v) => v && typeof v === "object") },
        evidenceRefs: [`ref-${researchCalls}`],
      };
    }),
  );
  assert.equal(researchCalls, 2);
  const third = result.steps.find((s) => s.stepId === "step-3")!;
  const fourth = result.steps.find((s) => s.stepId === "step-4")!;
  assert.equal(third.dedupedFrom, undefined);
  assert.equal(fourth.dedupedFrom, undefined);
  assert.deepEqual(third.evidenceRefs, ["ref-1"]);
  assert.deepEqual(fourth.evidenceRefs, ["ref-2"]);
});

test("a failed step skips its dependents but independent steps still run", async () => {
  let ran = 0;
  const result = await executePlan(
    plan([
      step(1, "hybrid_retrieve", [], { fail: true }),
      step(2, "synthesize", ["step-1"]),
      step(3, "statement_recall", [], { fail: false }),
    ]),
    deps(async (input) => {
      if (input.fail) throw new Error("provider failed");
      ran++;
      return { output: "ok", evidenceRefs: [] };
    }),
  );
  assert.equal(ran, 1);
  assert.equal(result.steps.find((s) => s.stepId === "step-1")!.status, "failed");
  assert.equal(result.steps.find((s) => s.stepId === "step-2")!.status, "skipped");
  assert.equal(result.steps.find((s) => s.stepId === "step-3")!.status, "ok");
  assert.equal(result.partial, true);
});

test("research fan-out and step budgets are enforced", async () => {
  let research = 0;
  const result = await executePlan(
    plan([
      step(1, "research", [], { n: 1 }),
      step(2, "research", [], { n: 2 }),
      step(3, "research", [], { n: 3 }),
    ]),
    deps(async () => {
      research++;
      return { output: "ok", evidenceRefs: [] };
    }, { maxResearchCalls: 1 }),
  );
  assert.equal(research, 1);
  assert.deepEqual(
    result.steps.map((s) => s.status),
    ["ok", "skipped", "skipped"],
  );
});
