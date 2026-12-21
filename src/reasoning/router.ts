import { ids } from "../core/ids.js";
import {
  RetrievalPlanSchema, type PlanStep, type QueryClass, type RetrievalPlan,
} from "../contracts/schemas.js";

const step = (n: number, op: PlanStep["op"], dependsOn: string[] = [], input: Record<string, unknown> = {}): PlanStep => ({
  id: `step-${n}`, op, dependsOn, input,
});

/** One plan factory for router, LLM planner and fallback — same validated shape. */
export function buildPlan(args: Omit<RetrievalPlan, "planHash" | "consistency"> & {
  consistency?: RetrievalPlan["consistency"];
}): RetrievalPlan {
  const plan = RetrievalPlanSchema.omit({ planHash: true }).parse(args);
  const planHash = "plan:" + ids.sha256(JSON.stringify([
    plan.question, plan.class, plan.source, plan.tz,
    plan.asOfValid ?? null, plan.asOfTx ?? null,
    plan.entities, plan.predicates, plan.hops, plan.consistency,
    plan.timeRange ?? null, plan.needsVerification,
    plan.researchBudget ?? null, plan.steps,
  ]));
  return { ...plan, planHash };
}

const HAS_DATE = /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)|(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}|today|yesterday|tomorrow|last\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|on\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;

function classify(question: string): { class: QueryClass; date?: string; needsVerification: boolean } {
  const q = question.toLowerCase();
  if (/\b(?:are you sure|verification override)\b/.test(q)) {
    return { class: "Q6", needsVerification: true };
  }
  if (/\b(?:still correct|still right|verify|is that answer|was that correct|has any .* changed since)\b/.test(q)) {
    return { class: "Q2", needsVerification: true };
  }
  if (/\b(?:pricing|price|release|version|hosting|changed|change detection|shipped something)\b/.test(q)) {
    return { class: "Q3", needsVerification: true };
  }
  const date = HAS_DATE.exec(question)?.[0];
  if (date && /\b(?:what did|what was|recall|asked|said)\b/.test(q)) {
    return { class: "Q1", date, needsVerification: false };
  }
  if (/\b(?:shortlist|shortlisted|decided|decision|which .* tools)\b/.test(q)) {
    return { class: "Q4", needsVerification: false };
  }
  return { class: "Q5", needsVerification: false };
}

export function stepsFor(c: QueryClass, question = ""): PlanStep[] {
  const q = question.toLowerCase();
  const attributes = [
    ...(/\b(?:pricing|price|cost|billing)\b/.test(q) ? ["pricing.amount"] : []),
    ...(/\b(?:release|releases|version|versions|shipped|ship)\b/.test(q) ? ["software.version"] : []),
  ];
  const researchAttributes = attributes.length > 0 ? attributes : ["pricing.amount"];
  switch (c) {
    case "Q1":
      // Verbatim recall plus the grounded statements asserted by those episodes,
      // so final synthesis can cite real evidence ids.
      return [
        step(1, "episode_recall"),
        step(2, "statement_recall", ["step-1"]),
        step(3, "synthesize", ["step-1", "step-2"]),
      ];
    case "Q2":
      // Historical entity discovery: semantic episode recall → statements →
      // resolved entities → independent research → per-entity comparison.
      return [
        step(1, "episode_recall"),
        step(2, "statement_recall", ["step-1"]),
        step(3, "entity_resolve", ["step-2"]),
        step(4, "research", ["step-3"], { attributes: researchAttributes }),
        step(5, "compare", ["step-2", "step-4"]),
        step(6, "synthesize", ["step-1", "step-2", "step-5"]),
      ];
    case "Q3":
      return [
        step(1, "episode_recall"),
        step(2, "statement_recall", ["step-1"]),
        step(3, "entity_resolve", ["step-2"]),
        step(4, "research", ["step-3"], { entitiesFromStep: "step-3", attributes: researchAttributes }),
        step(5, "compare", ["step-2", "step-4"], { fromStep: "step-4" }),
        step(6, "synthesize", ["step-2", "step-5"]),
      ];
    case "Q4":
      return [step(1, "statement_recall"), step(2, "synthesize", ["step-1"])];
    case "Q6":
      return [
        step(1, "hybrid_retrieve"),
        step(2, "research", ["step-1"]),
        step(3, "compare", ["step-1", "step-2"]),
        step(4, "synthesize", ["step-1", "step-3"]),
      ];
    default:
      return [step(1, "hybrid_retrieve"), step(2, "synthesize", ["step-1"])];
  }
}

/** Rule-based first pass: no LLM, no network, deterministic for a given question. */
export function routeQuery(input: {
  question: string; tz?: string; now?: Date; consistency?: "default" | "strong";
}): RetrievalPlan {
  const classified = classify(input.question);
  return buildPlan({
    question: input.question,
    class: classified.class,
    source: "router",
    tz: input.tz ?? "UTC",
    entities: [],
    predicates: [],
    hops: 1,
    consistency: input.consistency ?? "default",
    needsVerification: classified.needsVerification,
    researchBudget: classified.class === "Q2" || classified.class === "Q3" || classified.class === "Q6"
      ? { maxCalls: 12, strategy: "cover_shortlist" }
      : { maxCalls: 0, strategy: "bounded_partial" },
    ...(classified.date ? { timeRange: { date: classified.date, tz: input.tz ?? "UTC" } } : {}),
    steps: stepsFor(classified.class, input.question),
    fallbackAttempts: 0,
  });
}
