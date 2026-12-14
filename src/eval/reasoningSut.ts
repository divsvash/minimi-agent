import { z } from "zod";
import { fixedClock } from "../core/clock.js";
import { ValidationError } from "../core/errors.js";
import { ids } from "../core/ids.js";
import { MemoryTelemetry } from "../core/telemetry.js";
import { ObservationValueSchema, type Episode, type Observation } from "../contracts/schemas.js";
import { InMemoryEpisodeStore } from "../fakes/memoryEpisodeStore.js";
import { InMemoryEvidenceResolver } from "../fakes/memoryEvidenceResolver.js";
import { InMemoryFullTextIndex } from "../fakes/memoryFullTextIndex.js";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryObservationStore } from "../fakes/memoryObservationStore.js";
import { InMemoryResolutionStore } from "../fakes/memoryResolutionStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { FakeLLMProvider, llmCostUsd, FAKE_LLM_PRICE } from "../fakes/providers.js";
import { SchemaAttributeExtractor } from "../research/extract.js";
import { ResearchService } from "../research/service.js";
import type { ResearchConfig } from "../research/config.js";
import { EntityResolutionService } from "../resolution/service.js";
import { RetrievalService } from "../retrieval/service.js";
import { StructuredSynthesizer } from "../synthesis/synthesizer.js";
import { planQuestion } from "../reasoning/planner.js";
import { routeQuery } from "../reasoning/router.js";
import { runFlow, type FlowDeps } from "../reasoning/flows.js";
import type { SutHandler } from "./harness.js";

const SimpleStatement = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  subjectId: z.string().default("ent:we"),
  predicate: z.string().default("shortlisted"),
  objectValue: z.string().default("Attio"),
  modality: z.enum(["asserted", "shortlisted", "decided", "questioned", "proposed", "preferred"]).default("shortlisted"),
  episodeId: z.string().min(1),
});

const Value = z.union([z.string(), z.number(), z.boolean(), z.record(z.unknown())]);

const Baseline = z.object({
  value: z.union([z.string(), z.number(), z.boolean()]),
  sourceId: z.string().default("vendor.example"),
  sourceEffectiveAt: z.string().default("2026-11-01T00:00:00.000Z"),
});

const FlexibleBaseline = z.object({
  value: Value,
  sourceId: z.string().default("vendor.example"),
  sourceEffectiveAt: z.string().default("2026-11-01T00:00:00.000Z"),
});

const AttributeName = z.enum(["pricing.amount", "software.version", "hosting.cost", "feature.availability"]);

/** Per-vendor, per-attribute scripted truth — no shared value across vendors. */
const ScriptedObservation = z.object({
  entity: z.string().min(1),
  attribute: AttributeName,
  baseline: FlexibleBaseline.nullable().optional(),
  /** null means extraction must fail, producing an honest insufficient-evidence outcome. */
  current: Value.nullable().default(null),
  sources: z.array(z.string()).default([]),
});

const ResearchScript = z.object({
  verdict: z.enum(["insufficient_evidence", "changed", "verified_unchanged", "no_change_found"]).default("changed"),
  reason: z.string().optional(),
  currentValue: z.union([z.string(), z.number(), z.boolean()]).default(5900),
  sources: z.array(z.string()).default([]),
});

const Input = z.object({
  question: z.string().min(1),
  tz: z.string().default("UTC"),
  plannerResponses: z.array(z.string()).default([]),
  entityNames: z.array(z.string()).default([]),
  /** Entities already known to the graph, for discovery cases. */
  entities: z.array(z.string()).default([]),
  episodes: z.array(EpisodeSchemaLoose()).default([]),
  statements: z.array(SimpleStatement).default([]),
  baseline: Baseline.nullable().default(null),
  observations: z.array(ScriptedObservation).default([]),
  research: ResearchScript.default({}),
  synthesisClaims: z.array(z.object({
    text: z.string().min(1), evidenceIds: z.array(z.string().min(1)),
  })).default([]),
  limits: z.object({
    maxSteps: z.number().int().min(1).max(8).default(8),
    maxResearchCalls: z.number().int().min(0).max(12).default(10),
  }).default({}),
});

function EpisodeSchemaLoose() {
  return z.object({
    id: z.string().min(1), externalId: z.string().min(1), sessionId: z.string().min(1),
    seq: z.number().int(), role: z.enum(["user", "assistant", "system", "tool"]).default("user"),
    text: z.string().min(1), occurredAt: z.string(), precision: z.string().default("second"),
    tz: z.string().default("UTC"), source: z.string().default("chat"), createdAt: z.string(),
  }).transform((e): Episode => ({
    ...e,
    role: e.role as Episode["role"],
    precision: e.precision as Episode["precision"],
    source: e.source as Episode["source"],
  }));
}

const CONFIG: ResearchConfig = {
  searchApiKey: "scripted", searchEndpoint: "https://search.example", searchLimit: 3,
  searchTimeoutMs: 100, fetchTimeoutMs: 100, fetchMaxBytes: 100_000,
  fetchMaxRedirects: 2, fetchUserAgent: "eval",
};

function toObservation(b: z.infer<typeof Baseline>, attribute: string): Observation {
  return {
    id: "obs-base", obsKey: "obs:base", sourceId: b.sourceId, attribute,
    dimensions: { plan: "team", billingPeriod: "monthly", currency: "USD" }, value: b.value,
    sourceEffectiveAt: b.sourceEffectiveAt, sourcePublishedAt: null,
    recordedAt: b.sourceEffectiveAt,
    source: {
      url: "https://vendor.example/pricing", title: "Pricing", publisher: b.sourceId,
      accessedAt: b.sourceEffectiveAt,
    },
    extractionMethod: "selector", extractionConfidence: 0.9, obsNormVersion: 1,
  };
}

const entityIdFor = (name: string): string => `ent:${ids.sha256(name.toLowerCase())}`;
/** Declared sources ARE the discovery URLs; the generated URL is only a fallback. */
const scriptUrls = (script: z.infer<typeof ScriptedObservation>): string[] =>
  script.sources.length > 0
    ? script.sources
    : [`https://vendor.example/${encodeURIComponent(script.entity)}/${script.attribute}`];
const attributeToken = (attribute: string): string =>
  attribute === "pricing.amount" ? "pricing" : attribute === "software.version" ? "release" : attribute;

function scriptedObservation(
  subjectId: string,
  attribute: string,
  baseline: z.infer<typeof FlexibleBaseline>,
): Observation {
  const value = ObservationValueSchema.parse(baseline.value);
  return {
    id: `obs:base:${ids.sha256([subjectId, attribute].join("|"))}`,
    obsKey: `obs:base:${ids.sha256([subjectId, attribute, JSON.stringify(value)].join("|"))}`,
    sourceId: baseline.sourceId,
    attribute,
    dimensions: {},
    value,
    sourceEffectiveAt: baseline.sourceEffectiveAt,
    sourcePublishedAt: null,
    recordedAt: baseline.sourceEffectiveAt,
    source: {
      url: "https://vendor.example/baseline", title: "Baseline", publisher: baseline.sourceId,
      accessedAt: baseline.sourceEffectiveAt,
    },
    extractionMethod: "manual", extractionConfidence: 1, obsNormVersion: 1,
  };
}

const rawValueOf = (value: unknown): string | number | boolean | null => {
  if (typeof value !== "object" || value === null) return value as string | number | boolean;
  const record = value as Record<string, unknown>;
  const raw = record.amountMinor ?? record.version ?? record.value;
  return typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" ? raw : null;
};

export const reasoningHandler: SutHandler = async (input, usage, scores) => {
  const cfg = Input.parse(input);
  const clock = fixedClock(new Date("2026-11-20T00:00:00.000Z"));
  const telemetry = new MemoryTelemetry();
  const episodes = new InMemoryEpisodeStore();
  episodes.seed(cfg.episodes);
  const lifecycle = new InMemoryLifecycleStore();
  const statements = new InMemoryStatementStore(lifecycle);
  const resolutionStore = new InMemoryResolutionStore(statements, clock);
  for (const name of [...new Set([...cfg.entityNames, ...cfg.entities])]) {
    await resolutionStore.putEntity({}, {
      id: entityIdFor(name),
      type: "product", canonicalName: name, aliases: [], status: "active",
      createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
    });
  }
  const observations = new InMemoryObservationStore();
  const baseline = cfg.baseline ? toObservation(cfg.baseline, "pricing.amount") : null;
  if (baseline) await observations.insertObservation({}, baseline, "ent:acme");
  for (const script of cfg.observations) {
    if (!script.baseline) continue;
    await observations.insertObservation(
      {},
      scriptedObservation(entityIdFor(script.entity), script.attribute, script.baseline),
      entityIdFor(script.entity),
    );
  }

  for (const simple of cfg.statements) {
    await statements.insert({}, {
      statement: {
        id: simple.id, subjectId: simple.subjectId, predicate: simple.predicate,
        objectKind: "literal", objectValue: simple.objectValue,
        polarity: "positive", modality: simple.modality, assertedBy: "user",
        epistemicStatus: "user_asserted", confidence: 0.9,
        validFrom: null, validTo: null, timePrecision: "unknown", validity: "open_ended",
        recordedAt: "2026-11-03T10:00:00.000Z",
      },
      evidence: [{
        id: `ev:${simple.id}`, kind: "episode_span", episodeId: simple.episodeId,
        messageExternalId: "ext", spanStart: 0, spanEnd: simple.text.length, quote: simple.text,
      }],
      entities: [{
        id: simple.subjectId, type: "concept", canonicalName: "We", aliases: [],
        status: "active", createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
      }],
    });
  }

  const routed = routeQuery({ question: cfg.question, tz: cfg.tz });
  const defaultPlannerClass = ["Q2", "Q3", "Q5"].includes(routed.class) ? routed.class : "Q5";
  const plannerLlm = new FakeLLMProvider(() => ({
    text: cfg.plannerResponses[0] ?? JSON.stringify({
      class: defaultPlannerClass, needsVerification: routed.needsVerification,
    }),
    model: FAKE_LLM_PRICE.model,
    usage: { inputTokens: 10, outputTokens: 10 },
    finishReason: "stop",
  }));
  const planned = await planQuestion(
    { question: cfg.question, tz: cfg.tz },
    { llm: plannerLlm, telemetry },
  );
  usage.record(`llm:${FAKE_LLM_PRICE.model}`, llmCostUsd(FAKE_LLM_PRICE.model, { inputTokens: 10, outputTokens: 10 }));

  const searchUrls = cfg.research.sources.length > 0
    ? cfg.research.sources
    : ["https://vendor.example/pricing"];
  const scriptForUrl = (url: string) => cfg.observations.find((script) => scriptUrls(script).includes(url));
  const research = new ResearchService({
    search: {
      search: async (query: string) => {
        if (cfg.observations.length === 0) {
          return searchUrls.map((url) => ({
            url, title: "Source", publisher: "vendor.example", publishedAt: "2026-11-15T00:00:00.000Z",
          }));
        }
        const q = query.toLowerCase();
        return cfg.observations
          .filter((script) => q.includes(script.entity.toLowerCase())
            && (q.includes(script.attribute) || q.includes(attributeToken(script.attribute))))
          .flatMap((script) => scriptUrls(script).map((url) => ({
            url,
            title: `${script.entity} ${script.attribute}`,
            publisher: "vendor.example",
            publishedAt: "2026-11-15T00:00:00.000Z",
          })));
      },
    },
    fetch: {
      get: async (url) => {
        const script = scriptForUrl(url);
        return {
          url, finalUrl: url, status: 200,
          body: script && script.current !== null ? JSON.stringify(script.current) : "plain source",
          contentType: "text/html",
        };
      },
    },
    extractor: {
      extract: async (input) => {
        if (cfg.observations.length === 0) {
          return {
            value: {
              kind: "pricing.amount" as const, amountMinor: Number(cfg.research.currentValue),
              currency: "USD", billingPeriod: "monthly", plan: "team",
            },
            rawValue: cfg.research.currentValue, confidence: 0.9, fieldHashes: {}, method: "structured_llm" as const,
          };
        }
        const script = cfg.observations.find((s) => scriptUrls(s).includes(input.url) && s.attribute === input.attribute);
        if (!script || script.current === null) {
          throw new ValidationError(`attribute not extracted: ${input.attribute}`);
        }
        const value = ObservationValueSchema.parse(script.current);
        return {
          value, rawValue: rawValueOf(script.current), confidence: 0.9,
          fieldHashes: {}, method: "structured_llm" as const,
        };
      },
    },
    observations, clock, config: CONFIG,
    policy: {
      version: "policy/1", freshnessWindowDays: { "pricing.amount": 30, "software.version": 30 },
      authoritativeSourceIds: ["vendor.example"],
    },
  });

  const synthesisLlm = new FakeLLMProvider(() => {
    const res = {
      text: JSON.stringify({ claims: cfg.synthesisClaims }),
      model: FAKE_LLM_PRICE.model,
      usage: { inputTokens: 10, outputTokens: 10 },
      finishReason: "stop",
    };
    usage.record(`llm:${res.model}`, llmCostUsd(res.model, res.usage));
    return res;
  });

  const deps: FlowDeps<object> = {
    episodes,
    statements,
    retrieval: new RetrievalService({
      statements,
      episodes,
      resolution: resolutionStore,
      fullText: new InMemoryFullTextIndex(statements),
    }),
    resolution: new EntityResolutionService(resolutionStore, { clock }),
    research,
    synthesizer: new StructuredSynthesizer({ provider: synthesisLlm }),
    evidenceResolver: new InMemoryEvidenceResolver(statements, episodes),
    clock,
  };

  const { execution, result } = await runFlow(
    { ...planned.plan },
    deps,
    {
      question: cfg.question, tz: cfg.tz, ...(baseline ? { baseline } : {}), entityNames: cfg.entityNames,
      limits: {
        maxSteps: cfg.limits.maxSteps,
        maxResearchCalls: cfg.limits.maxResearchCalls,
      },
    },
  );

  // Override scripted research verdict/reason for verdict-matrix cases without
  // letting the fake decide real-world truth: the evaluator supplies the label.
  const verdict = cfg.observations.length > 0 ? result.verdict : cfg.research.verdict;
  const reason = cfg.observations.length > 0 ? result.reason : cfg.research.reason ?? null;
  scores.record("flow_completion", result.steps.filter((s) => s.status === "ok").length / Math.max(result.steps.length, 1));
  scores.record("evidence_continuity", result.evidenceRefs.length / Math.max(result.evidence.length, 1));

  return {
    status: "ok",
    ...result,
    verdict,
    reason,
    report: {
      ...result.report,
      baseline: { value: baseline?.value ?? null },
      current: { value: cfg.research.currentValue },
    },
    sources: cfg.observations.length > 0
      ? [...new Set(cfg.observations.flatMap(scriptUrls))]
      : searchUrls,
    plannerFallback: planned.fallbackUsed,
    plannerAttempts: planned.attempts,
    plannerSource: planned.plan.source,
    plannerFallbackCount: telemetry.counters.get("planner_fallback") ?? 0,
    planOperations: planned.plan.steps.map((s) => s.op),
    invalidOperations: planned.plan.steps
      .map((s) => s.op)
      .filter((op) => ![
        "episode_recall", "statement_recall", "hybrid_retrieve", "entity_resolve", "research", "compare", "synthesize",
      ].includes(op)),
    dedupedSteps: execution.steps.filter((s) => s.dedupedFrom).length,
    skippedSteps: execution.steps.filter((s) => s.status === "skipped").length,
    evidenceContinuity: result.evidenceRefs.length / Math.max(result.evidence.length, 1),
    provider: FAKE_LLM_PRICE.model,
    semanticQuality: "not_measured",
  };
};
