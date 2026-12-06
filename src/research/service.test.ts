import { test } from "node:test";
import assert from "node:assert/strict";
import { fixedClock, type Clock } from "../core/clock.js";
import type { AttributeExtractor, FetchProvider, SearchProvider } from "../contracts/ports.js";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { InMemoryObservationStore } from "../fakes/memoryObservationStore.js";
import { JobWorker } from "../jobs/worker.js";
import type { ResearchConfig } from "./config.js";
import { SchemaAttributeExtractor } from "./extract.js";
import { ResearchJobHandler } from "./researchJobHandler.js";
import { ResearchService } from "./service.js";

const CONFIG: ResearchConfig = {
  searchApiKey: "test-key", searchEndpoint: "https://search.example",
  searchLimit: 5, searchTimeoutMs: 100, fetchTimeoutMs: 100,
  fetchMaxBytes: 100_000, fetchMaxRedirects: 3, fetchUserAgent: "test",
};

const HTML = `<html><script type="application/ld+json">{"@type":"Product","offers":{"price":"59.00","priceCurrency":"USD"}}</script></html>`;

const search = (urls: string[]): SearchProvider => ({
  search: async (query) => urls.map((url) => ({ url, title: "Pricing", publisher: "Vendor", publishedAt: "2026-11-15T00:00:00.000Z" })),
});
const fetchHtml = (body: string): FetchProvider => ({
  get: async (url) => ({ url, finalUrl: url, status: 200, body, contentType: "text/html" }),
});

const baseline = {
  id: "obs-base", obsKey: "obs:base", sourceId: "vendor.example", attribute: "pricing.amount",
  dimensions: { plan: "team", billingPeriod: "monthly", currency: "USD" }, value: 4900,
  sourceEffectiveAt: "2026-11-01T00:00:00.000Z", sourcePublishedAt: null,
  recordedAt: "2026-11-01T00:00:00.000Z",
  source: {
    url: "https://vendor.example/pricing", title: "Pricing", publisher: "Vendor",
    accessedAt: "2026-11-01T00:00:00.000Z",
  },
  extractionMethod: "selector" as const, extractionConfidence: 0.9, obsNormVersion: 1,
};

const setup = (
  searchProvider = search(["https://vendor.example/pricing"]),
  fetchProvider = fetchHtml(HTML),
  extractor: AttributeExtractor = new SchemaAttributeExtractor(),
  clock: Clock = fixedClock(new Date("2026-11-20T00:00:00.000Z")),
) => {
  const observations = new InMemoryObservationStore();
  const service = new ResearchService({
    search: searchProvider, fetch: fetchProvider,
    extractor, observations, clock, config: CONFIG,
    policy: { version: "policy/1", freshnessWindowDays: { "pricing.amount": 30 }, authoritativeSourceIds: ["vendor.example"] },
  });
  return { clock, observations, service };
};

const request = {
  entity: { id: "ent:acme", name: "Acme CRM", type: "product" as const },
  attribute: "pricing.amount",
  dimensions: { plan: "team", billingPeriod: "monthly", currency: "USD" },
  baseline,
  jobId: "job-1",
};

test("research prepares a changed observation and commits inside a fence", async () => {
  const { observations, service } = setup();
  await observations.insertObservation({}, baseline, "ent:acme");
  const prepared = await service.prepare(request);
  assert.equal(prepared.outcome.verdict, "changed", JSON.stringify({
    reason: prepared.outcome.reason,
    comparison: prepared.outcome.comparison,
    attempts: prepared.outcome.run.attempts,
    current: prepared.outcome.current?.value,
    baseline: baseline.value,
  }));

  const ledger = new InMemoryJobLedger();
  const worker = new JobWorker<object>(ledger, [new ResearchJobHandler(service)], {
    workerId: "w", leaseRenewMs: 0, idleDelayMs: 0,
  });
  ledger.enqueue("research", {
    entity: request.entity, attribute: request.attribute, dimensions: request.dimensions, baseline,
  }, "research:job-1", { maxAttempts: 1 });
  const outcome = await worker.runOnce();
  assert.equal(outcome, "completed", JSON.stringify(ledger.jobs().map((j) => j.lastError)));

  assert.equal(observations.supersessionEdges().length, 1);
  assert.equal((await observations.capturesFor((await observations.latestFor("ent:acme", "pricing.amount"))!.id)).length, 1);
  assert.equal(observations.run("run:") === null, true, "run id is deterministic, not empty");
});

test("failed fetch records a capture but no observation", async () => {
  const { observations, service } = setup(search(["https://vendor.example/pricing"]), {
    get: async () => { throw new Error("fetch timed out"); },
  });
  const prepared = await service.prepare(request);
  assert.equal(prepared.captures[0]!.capture.outcome, "timeout");
  assert.equal(prepared.outcome.verdict, "insufficient_evidence");
  assert.equal(prepared.outcome.reason, "no_successful_attempt");
  await prepared.commit({});
  assert.equal((await observations.history("ent:acme", "pricing.amount")).length, 0);
});

test("disagreeing current sources abstain regardless of result order", async () => {
  const disagreeingExtractor: AttributeExtractor = {
    extract: async ({ url, dimensions }) => {
      const amountMinor = url.includes("alt") ? 7900 : 5900;
      return {
        value: {
          kind: "pricing.amount", amountMinor,
          currency: dimensions.currency ?? "USD",
          billingPeriod: dimensions.billingPeriod ?? "monthly",
          plan: dimensions.plan ?? "team",
        },
        rawValue: amountMinor,
        confidence: 0.9,
        fieldHashes: {},
        method: "api",
      };
    },
  };
  const urls = ["https://vendor.example/pricing", "https://vendor.example/alt-pricing"];

  for (const ordered of [urls, [...urls].reverse()]) {
    const { service } = setup(search(ordered), fetchHtml(HTML), disagreeingExtractor);
    const prepared = await service.prepare(request);
    assert.equal(prepared.outcome.verdict, "no_change_found");
    assert.equal(prepared.outcome.reason, "conflicting_unresolved");
    assert.equal(
      prepared.outcome.run.attempts.filter((a) => Boolean(a.conflictWith)).length,
      2,
      "each disagreeing attempt names the other observation",
    );
    assert.equal(
      new Set(prepared.captures.map((c) => c.observationId)).size,
      2,
      "both lineages are preserved",
    );
  }
});

test("each fetch attempt records its own fetchedAt, not the job start time", async () => {
  let tick = Date.parse("2026-11-20T00:00:00.000Z");
  const clock: Clock = { now: () => new Date((tick += 1000)) };
  const { service } = setup(
    search(["https://vendor.example/pricing", "https://vendor.example/team-pricing"]),
    fetchHtml(HTML),
    new SchemaAttributeExtractor(),
    clock,
  );
  const prepared = await service.prepare(request);
  const times = prepared.captures.map((c) => c.capture.fetchedAt);
  assert.ok(times.length >= 2);
  assert.equal(new Set(times).size, times.length, "no two attempts share a fetch timestamp");
});

test("observeUncommitted is explicit: outcome is not persisted", async () => {
  const { observations, service } = setup();
  const outcome = await service.observeUncommitted({
    entity: request.entity,
    attribute: request.attribute,
    dimensions: request.dimensions,
    baseline,
  });
  assert.equal(outcome.persisted, false);
  assert.equal((await observations.history("ent:acme", "pricing.amount")).length, 0);
});

test("a lost fence commits no research output", async () => {
  const { observations, service } = setup();
  const ledger = new InMemoryJobLedger();
  const worker = new JobWorker<object>(ledger, [new ResearchJobHandler(service)], {
    workerId: "w", leaseRenewMs: 0, idleDelayMs: 0,
  });
  ledger.enqueue("research", {
    entity: request.entity, attribute: request.attribute, dimensions: request.dimensions, baseline,
  }, "research:stale", { maxAttempts: 1 });
  ledger.failNextFence(1);
  assert.equal(await worker.runOnce(), "stale");
  assert.equal(observations.supersessionEdges().length, 0);
  assert.equal((await observations.history("ent:acme", "pricing.amount")).length, 0);
});
