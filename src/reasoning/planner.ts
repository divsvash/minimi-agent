import { z } from "zod";
import { dayRangeUtc, isValidTimeZone } from "../core/time.js";
import type { Telemetry } from "../core/telemetry.js";
import { noopTelemetry } from "../core/telemetry.js";
import type { LLMProvider } from "../contracts/ports.js";
import type { QueryClass, RetrievalPlan } from "../contracts/schemas.js";
import { buildPlan, routeQuery, stepsFor } from "./router.js";

/**
 * The LLM interprets intent and chooses as-of/entities. It NEVER chooses an
 * operation: steps are derived deterministically from the validated class, so
 * no arbitrary tool or unbounded plan can be produced.
 */
const PlannerOutputSchema = z.object({
  class: z.enum(["Q2", "Q3", "Q5"]),
  asOfValid: z.string().datetime({ offset: false }).nullable().optional(),
  asOfTx: z.string().datetime({ offset: false }).nullable().optional(),
  entities: z.array(z.string().min(1)).max(8).default([]),
  predicates: z.array(z.string().min(1)).max(8).default([]),
  // Accept a wider model value, then clamp deterministically to ADR-007's ≤2.
  hops: z.number().int().min(1).max(10).default(1),
  timeRange: z.object({
    date: z.string().min(1).regex(/^\d{4}-\d{2}-\d{2}$/),
    tz: z.string().min(1),
  }).optional(),
  needsVerification: z.boolean().default(false),
});

export interface PlannerOptions {
  llm: LLMProvider;
  model?: string;
  telemetry?: Telemetry;
  maxAttempts?: number;
}

export interface PlannedQuestion {
  plan: RetrievalPlan;
  fallbackUsed: boolean;
  attempts: number;
}

/** One planning pass, two retries at most, then a safe Q5 default. */
export async function planQuestion(
  input: { question: string; tz?: string; now?: Date; consistency?: "default" | "strong" },
  options: PlannerOptions,
): Promise<PlannedQuestion> {
  const routed = routeQuery(input);
  if (routed.class === "Q1" || routed.class === "Q4" || routed.class === "Q6") {
    return { plan: routed, fallbackUsed: false, attempts: 0 };
  }

  const telemetry = options.telemetry ?? noopTelemetry;
  const attempts = Math.min(Math.max(options.maxAttempts ?? 2, 1), 2);
  // ADR-007 firewall: fetched/external URLs never reach the planner. The
  // deterministic router still sees the raw question.
  const sanitizedQuestion = input.question.replace(/https?:\/\/\S+/gi, "[url]");
  const firewalledPrompt = JSON.stringify({
    question: sanitizedQuestion,
    tz: routed.tz,
    allowedClasses: ["Q2", "Q3", "Q5"],
    instruction: "Return JSON only. Reference only the question and resolved entity ids; never include source text or URLs.",
  });

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await options.llm.complete({
        messages: [
          {
            role: "system",
            content: "Classify the question and extract as-of bounds, entities and predicates. Return JSON only. Do not invent tools or steps.",
          },
          { role: "user", content: firewalledPrompt },
        ],
        model: options.model,
        temperature: 0,
        maxTokens: 400,
      });
      const parsed = PlannerOutputSchema.safeParse(JSON.parse(response.text));
      if (!parsed.success) continue;
      const data = parsed.data;
      if (data.timeRange && !isValidTimeZone(data.timeRange.tz)) continue;
      // Validate the date range parses to UTC bounds.
      if (data.timeRange) dayRangeUtc(data.timeRange.date, data.timeRange.tz);

      const plan = buildPlan({
        question: input.question,
        class: data.class as QueryClass,
        source: "llm",
        tz: input.tz ?? "UTC",
        asOfValid: data.asOfValid ?? undefined,
        asOfTx: data.asOfTx ?? undefined,
        entities: data.entities,
        predicates: data.predicates,
        hops: Math.min(Math.max(data.hops, 1), 2),
        consistency: input.consistency ?? "default",
        timeRange: data.timeRange,
        needsVerification: data.needsVerification,
        researchBudget: { maxCalls: 12, strategy: "cover_shortlist" },
        steps: stepsFor(data.class, input.question),
        fallbackAttempts: attempt - 1,
      });
      return { plan, fallbackUsed: false, attempts: attempt };
    } catch {
      // provider failure / malformed JSON: retry with the same firewalled prompt
    }
  }

  telemetry.incr("planner_fallback");
  return {
    plan: buildPlan({
      ...routeQuery(input),
      class: "Q5",
      source: "fallback",
      entities: [],
      predicates: [],
      hops: 1,
      consistency: "default",
      needsVerification: false,
      researchBudget: { maxCalls: 0, strategy: "bounded_partial" },
      timeRange: undefined,
      steps: stepsFor("Q5"),
      fallbackAttempts: attempts,
    }),
    fallbackUsed: true,
    attempts,
  };
}
