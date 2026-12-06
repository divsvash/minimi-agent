import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryTelemetry } from "../core/telemetry.js";
import type { LLMProvider } from "../contracts/ports.js";
import { planQuestion } from "./planner.js";
import { routeQuery } from "./router.js";

const valid = (over: Record<string, unknown> = {}) => JSON.stringify({
  class: "Q3", entities: ["ent:acme"], predicates: ["pricing.amount"],
  hops: 5, needsVerification: true, ...over,
});

const provider = (outputs: string[]): { llm: LLMProvider; prompts: string[] } => {
  const prompts: string[] = [];
  let i = 0;
  return {
    prompts,
    llm: {
      complete: async (request) => {
        prompts.push(JSON.stringify(request.messages));
        return {
          text: outputs[Math.min(i++, outputs.length - 1)]!,
          model: "fake-planner",
          usage: { inputTokens: 10, outputTokens: 10 },
        };
      },
    },
  };
};

test("deterministic router handles Q1/Q4/Q6 without an LLM call", async () => {
  const { llm, prompts } = provider([valid()]);
  const q1 = await planQuestion({ question: "What did I ask on 3 November?" }, { llm });
  assert.equal(q1.plan.class, "Q1");
  assert.equal(q1.plan.source, "router");
  assert.equal(q1.attempts, 0);

  const q4 = await planQuestion({ question: "Which CRMs did we shortlist?" }, { llm });
  assert.equal(q4.plan.class, "Q4");
  const q6 = await planQuestion({ question: "Are you sure?" }, { llm });
  assert.equal(q6.plan.class, "Q6");
  assert.deepEqual(prompts, [], "no LLM calls for deterministic classes");
});

test("LLM plan is validated: hops clamped, steps derived from the closed set", async () => {
  const { llm } = provider([valid()]);
  const { plan, attempts } = await planQuestion(
    { question: "Has Attio changed pricing since Monday?", tz: "Europe/Lisbon" },
    { llm },
  );
  assert.equal(plan.source, "llm");
  assert.equal(plan.class, "Q3");
  assert.equal(plan.hops, 2, "hops clamped to the ADR-007 maximum");
  assert.equal(attempts, 1);
  assert.ok(plan.steps.length > 0 && plan.steps.length <= 8);
  assert.ok(plan.steps.every((s) => [
    "episode_recall", "statement_recall", "hybrid_retrieve", "entity_resolve", "research", "compare", "synthesize",
  ].includes(s.op)));
  assert.ok(plan.steps.some((s) => s.dependsOn.length > 0), "plan has dependencies");
});

test("two failed planner attempts fall back to a Q5 default and record planner_fallback", async () => {
  const telemetry = new MemoryTelemetry();
  const { llm } = provider(["not json", JSON.stringify({ class: "Q9" })]);
  const result = await planQuestion({ question: "What do I prefer about deploys?" }, { llm, telemetry });
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.plan.source, "fallback");
  assert.equal(result.plan.class, "Q5");
  assert.equal(result.plan.hops, 1);
  assert.equal(result.attempts, 2);
  assert.equal(telemetry.counters.get("planner_fallback"), 1);
});

test("fetched web text never reaches the planner prompt", async () => {
  const { llm, prompts } = provider([valid()]);
  await planQuestion({
    question: "Is the answer on https://vendor.example/pricing still correct?",
  }, { llm });
  assert.ok(prompts[0]);
  assert.ok(prompts[0]!.includes("https://vendor.example/pricing") === false);
});

test("routeQuery plan hash is stable for identical input", () => {
  const a = routeQuery({ question: "What did I ask on 3 November?", tz: "UTC" });
  const b = routeQuery({ question: "What did I ask on 3 November?", tz: "UTC" });
  assert.equal(a.planHash, b.planHash);
});
