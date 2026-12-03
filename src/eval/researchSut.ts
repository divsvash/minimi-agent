import { z } from "zod";
import { fixedClock } from "../core/clock.js";
import type { EntityType, Observation } from "../contracts/schemas.js";
import type { AttributeExtractor, AttributeExtraction, FetchProvider, SearchProvider } from "../contracts/ports.js";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { InMemoryObservationStore } from "../fakes/memoryObservationStore.js";
import { JobWorker } from "../jobs/worker.js";
import type { ResearchConfig } from "../research/config.js";
import { SchemaAttributeExtractor } from "../research/extract.js";
import { ResearchJobHandler } from "../research/researchJobHandler.js";
import { ResearchService } from "../research/service.js";
import type { SutHandler } from "./harness.js";

/** Slice 6→7 SUT: scripted providers, REAL normalization/compare/verdict engine. */

const BaselineSchema = z.object({
  value: z.union([z.string(), z.number(), z.boolean()]),
  dimensions: z.record(z.string()).default({ plan: "team", billingPeriod: "monthly", currency: "USD" }),
  sourceEffectiveAt: z.string().default("2026-11-01T00:00:00.000Z"),
  sourceId: z.string().default("vendor.example"),
  obsNormVersion: z.number().int().positive().default(1),
});

const ResearchInput = z.object({
  entity: z.object({
    id: z.string().default("ent:acme"),
    name: z.string().min(1),
    type: z.enum(["person", "org", "product", "concept", "place", "event", "team"]).default("product") as z.ZodType<EntityType>,
  }),
  attribute: z.string().min(1).default("pricing.amount"),
  dimensions: z.record(z.string()).default({ plan: "team", billingPeriod: "monthly", currency: "USD" }),
  baseline: BaselineSchema.nullable().default(null),
  search: z.object({
    urls: z.array(z.string()).default(["https://vendor.example/pricing"]),
    error: z.boolean().default(false),
    relevant: z.boolean().default(true),
    authority: z.boolean().default(true),
    publishedAt: z.string().nullable().default("2026-11-15T00:00:00.000Z"),
  }).default({}),
  fetch: z.object({
    outcome: z.enum(["ok", "timeout", "http_error", "blocked", "parse_error"]).default("ok"),
    status: z.number().int().default(200),
  }).default({}),
  extraction: z.object({
    value: z.union([z.string(), z.number(), z.boolean()]).optional(),
    error: z.boolean().default(false),
    dimensions: z.record(z.string()).default({}),
  }).default({}),
  repeats: z.number().int().min(1).max(3).default(1),
  staleFence: z.boolean().default(false),
});

const CONFIG: ResearchConfig = {
  searchApiKey: "scripted-key", searchEndpoint: "https://search.example",
  searchLimit: 5, searchTimeoutMs: 100, fetchTimeoutMs: 100,
  fetchMaxBytes: 100_000, fetchMaxRedirects: 3, fetchUserAgent: "eval",
};

const BASE_BODY = `<html><script type="application/ld+json">{"@type":"Product","offers":{"price":"59.00","priceCurrency":"USD"}}</script></html>`;

function baselineObservation(id: string, b: z.infer<typeof BaselineSchema>, attribute: string): Observation {
  return {
    id, obsKey: `obs:${id}`, sourceId: b.sourceId, attribute, dimensions: b.dimensions,
    value: attribute === "pricing.amount"
      ? {
        kind: "pricing.amount" as const,
        amountMinor: typeof b.value === "number" ? b.value : Number(b.value),
        currency: b.dimensions.currency ?? "USD",
        billingPeriod: b.dimensions.billingPeriod ?? "monthly",
        plan: b.dimensions.plan ?? "team",
      }
      : b.value,
    sourceEffectiveAt: b.sourceEffectiveAt, sourcePublishedAt: null,
    recordedAt: b.sourceEffectiveAt,
    source: {
      url: "https://vendor.example/pricing", title: "Pricing", publisher: b.sourceId,
      accessedAt: b.sourceEffectiveAt,
    },
    extractionMethod: "selector", extractionConfidence: 0.9, obsNormVersion: b.obsNormVersion,
  };
}

export const researchHandler: SutHandler = async (input) => {
  const cfg = ResearchInput.parse(input);
  const clock = fixedClock(new Date("2026-11-20T00:00:00.000Z"));
  const observations = new InMemoryObservationStore();

  const search: SearchProvider = {
    search: async () => {
      if (cfg.search.error) throw new Error("search unavailable");
      if (!cfg.search.relevant) return [];
      return cfg.search.urls.map((url) => ({
        url, title: "Source", publisher: new URL(url).hostname,
        publishedAt: cfg.search.publishedAt,
      }));
    },
  };
  const fetchProvider: FetchProvider = {
    get: async (url) => {
      if (cfg.fetch.outcome === "timeout") throw new Error("fetch timed out");
      if (cfg.fetch.outcome === "blocked") throw new Error("blocked: HTTP 403");
      if (cfg.fetch.outcome === "http_error") throw new Error("HTTP 500");
      return { url, finalUrl: url, status: cfg.fetch.status, body: BASE_BODY, contentType: "text/html" };
    },
  };
  const extractor: AttributeExtractor = {
    extract: async (args): Promise<AttributeExtraction> => {
      if (cfg.extraction.error) throw new Error("attribute not extracted");
      const value = cfg.extraction.value ?? 5900;
      const dims = { ...args.dimensions, ...cfg.extraction.dimensions };
      return {
        value: cfg.attribute === "pricing.amount"
          ? {
            kind: "pricing.amount", amountMinor: typeof value === "number" ? value : Number(value),
            currency: dims.currency ?? "USD", billingPeriod: dims.billingPeriod ?? "monthly",
            plan: dims.plan ?? "team",
          }
          : value,
        rawValue: value,
        confidence: 0.9,
        fieldHashes: {},
        method: cfg.fetch.outcome === "parse_error" ? "selector" : "api",
      };
    },
  };

  const authorityHost = cfg.search.urls[0] ? new URL(cfg.search.urls[0]).hostname : "vendor.example";
  const service = new ResearchService({
    search, fetch: fetchProvider,
    extractor: cfg.fetch.outcome === "parse_error"
      ? { extract: async () => { throw new Error("parse error"); } }
      : extractor,
    observations, clock, config: CONFIG,
    policy: {
      version: "policy/1",
      freshnessWindowDays: { [cfg.attribute]: 30 },
      authoritativeSourceIds: cfg.search.authority ? [authorityHost] : [],
    },
  });

  if (cfg.baseline) {
    await observations.insertObservation({}, baselineObservation("obs-base", cfg.baseline, cfg.attribute), cfg.entity.id);
  }

  // Prepare one inspection run BEFORE the committed jobs: after a commit the
  // observations are deduplicated and the staged audit decisions are gone.
  const inspection = await service.prepare({
    entity: cfg.entity,
    attribute: cfg.attribute,
    dimensions: cfg.dimensions,
    baseline: cfg.baseline ? baselineObservation("obs-base", cfg.baseline, cfg.attribute) : null,
    jobId: "inspect",
  });

  const ledger = new InMemoryJobLedger();
  const worker = new JobWorker<object>(ledger, [new ResearchJobHandler(service)], {
    workerId: "eval-research", leaseRenewMs: 0, idleDelayMs: 0,
  });
  if (cfg.staleFence) ledger.failNextFence(1);
  const outcomes: string[] = [];
  let verdict: string | null = null;
  let reason: string | undefined;
  let comparison: { verdict: string; mismatchedKeys?: string[] } | null = null;
  let sources: string[] = [];
  let attempts: unknown[] = [];
  let report: { baseline: { value: unknown }; current: { value: unknown }; citations: string[] } = {
    baseline: { value: null }, current: { value: null }, citations: [],
  };

  for (let run = 0; run < cfg.repeats; run++) {
    const baseline = cfg.baseline ? baselineObservation("obs-base", cfg.baseline, cfg.attribute) : null;
    ledger.enqueue("research", {
      entity: cfg.entity, attribute: cfg.attribute, dimensions: cfg.dimensions, baseline,
    }, `research:${run}`, { maxAttempts: 1 });
    outcomes.push(await worker.runOnce());
  }

  verdict = inspection.outcome.verdict;
  reason = inspection.outcome.reason;
  comparison = inspection.outcome.comparison ?? null;
  sources = [...new Set(inspection.outcome.run.attempts.map((a) => a.url ?? ""))];
  attempts = inspection.outcome.run.attempts;
  report = {
    baseline: { value: inspection.outcome.baseline?.value ?? null },
    current: { value: inspection.outcome.current?.value ?? null },
    citations: inspection.captures.map((c) => c.capture.id),
  };

  const allObservations = await observations.history(cfg.entity.id, cfg.attribute);
  return {
    status: "ok",
    verdict,
    reason,
    comparison,
    sources,
    attempts,
    outcomes,
    report,
    conflicts: observations.conflictEdges(),
    counts: {
      observations: allObservations.length,
      captures: allObservations.length,
      runs: outcomes.length,
    },
    observations: allObservations.map((o) => ({ id: o.id, value: o.value, sourceId: o.sourceId })),
    providerBasis: "scripted_fake",
    semanticQuality: "not_measured",
  };
};
