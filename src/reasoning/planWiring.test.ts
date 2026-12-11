import { test } from "node:test";
import assert from "node:assert/strict";
import { fixedClock } from "../core/clock.js";
import type {
  ActiveAtFilter, ResearchOutcome, ResolutionDecision, ResolutionRequest, RetrievalQuery,
} from "../contracts/ports.js";
import type { PlanStep } from "../contracts/schemas.js";
import { executePlan } from "./executor.js";
import { flowHandlers } from "./flows.js";
import { buildPlan, routeQuery, stepsFor } from "./router.js";

const NOW = "2026-11-03T12:00:00.000Z";

test("validated plan fields become effective inputs for recall and retrieval", async () => {
  const retrievalCalls: RetrievalQuery[] = [];
  const filters: ActiveAtFilter[] = [];
  const mentions: string[] = [];
  const ranges: { from: Date; to: Date }[] = [];
  const plan = buildPlan({
    question: "What was our pricing before 3 November 2026?",
    class: "Q5",
    source: "llm",
    tz: "UTC",
    asOfValid: "2026-11-01T00:00:00.000Z",
    asOfTx: "2026-11-02T00:00:00.000Z",
    entities: ["ent:acme", "Beta"],
    predicates: ["pricing.amount"],
    hops: 2,
    timeRange: { date: "2026-11-03", tz: "UTC" },
    needsVerification: false,
    steps: stepsFor("Q5"),
    fallbackAttempts: 0,
  });
  const handlers = flowHandlers({
    episodes: {
      byOccurredRange: async (from: Date, to: Date) => { ranges.push({ from, to }); return []; },
    } as never,
    statements: {
      activeAt: async (filter: ActiveAtFilter) => { filters.push(filter); return []; },
    } as never,
    retrieval: {
      retrieve: async (query: RetrievalQuery) => {
        retrievalCalls.push(query);
        return {
          bundle: { statements: [], episodes: [], entities: [], scores: [], planHash: plan.planHash },
          unavailable: [], excluded: [], episodeHits: [], fusedPaths: [],
        };
      },
    } as never,
    resolution: {
      resolve: async (request: ResolutionRequest) => {
        mentions.push(request.mention.name);
        return {
          outcome: "matched", entityId: `ent:${request.mention.name.toLowerCase()}`,
          resolutionId: "res-stub", candidates: [], rationale: "stub",
        } satisfies ResolutionDecision;
      },
    } as never,
    research: {} as never,
    synthesizer: {} as never,
  }, { question: plan.question, tz: "UTC" }, plan);
  const stepCtx = { plan, step: plan.steps[0]!, results: new Map<string, unknown>() };

  await handlers.hybrid_retrieve({ text: plan.question }, stepCtx);
  assert.deepEqual(retrievalCalls[0]!.entities, ["ent:acme", "Beta"]);
  assert.deepEqual(retrievalCalls[0]!.predicates, ["pricing.amount"]);
  assert.equal(retrievalCalls[0]!.hops, 2);
  assert.equal(retrievalCalls[0]!.asOfValid!.toISOString(), "2026-11-01T00:00:00.000Z");
  assert.equal(retrievalCalls[0]!.asOfTx!.toISOString(), "2026-11-02T00:00:00.000Z");

  await handlers.statement_recall({}, stepCtx);
  assert.equal(filters[0]!.predicate, "pricing.amount");
  assert.equal(filters[0]!.asOfTx!.toISOString(), "2026-11-02T00:00:00.000Z");

  await handlers.entity_resolve({}, stepCtx);
  assert.deepEqual(mentions, ["ent:acme", "Beta"], "plan.entities resolve without static input.names");

  await handlers.episode_recall({}, stepCtx);
  assert.equal(ranges.length, 1);
  assert.ok(ranges[0]!.from < ranges[0]!.to, "plan.timeRange drives the episode window");
});

test("a research step consumes typed entity ids from its predecessor output", async () => {
  const requests: { name: string; id?: string; attribute: string }[] = [];
  const steps: PlanStep[] = [
    { id: "step-1", op: "entity_resolve", dependsOn: [], input: {} },
    {
      id: "step-2", op: "research", dependsOn: ["step-1"],
      input: { attributes: ["pricing.amount"] },
    },
  ];
  const plan = buildPlan({
    question: "Did pricing change for Acme and Beta?",
    class: "Q3",
    source: "llm",
    tz: "UTC",
    entities: ["Acme", "Beta"],
    predicates: [],
    hops: 1,
    needsVerification: true,
    steps,
    fallbackAttempts: 0,
  });
  const outcome = (name: string, attribute: string): ResearchOutcome => ({
    verdict: "no_change_found",
    reason: "no_successful_attempt",
    run: {
      id: "run-stub", entity: name, attribute, dimensions: {}, queries: [],
      startedAt: NOW, completedAt: NOW, attempts: [],
    },
    persisted: false,
  });
  const handlers = flowHandlers({
    episodes: {} as never,
    statements: {} as never,
    retrieval: {} as never,
    resolution: {
      resolve: async (request: ResolutionRequest) => ({
        outcome: "matched", entityId: `ent:${request.mention.name.toLowerCase()}`,
        resolutionId: "res-stub", candidates: [], rationale: "stub",
      } satisfies ResolutionDecision),
    } as never,
    research: {
      observeUncommitted: async (request: {
        entity: { name: string; id?: string }; attribute: string;
      }) => {
        requests.push({ name: request.entity.name, id: request.entity.id, attribute: request.attribute });
        return outcome(request.entity.name, request.attribute);
      },
    } as never,
    synthesizer: {} as never,
  }, { question: plan.question, tz: "UTC" }, plan);

  const execution = await executePlan(plan, { handlers, clock: fixedClock(new Date(NOW)) });
  assert.deepEqual(execution.steps.map((s) => s.status), ["ok", "ok"]);
  assert.deepEqual(requests, [
    { name: "Acme", id: "ent:acme", attribute: "pricing.amount" },
    { name: "Beta", id: "ent:beta", attribute: "pricing.amount" },
  ], "research uses the canonical mention name for discovery and the graph id only as identity");
});

test("an unresolved date reference surfaces ambiguity instead of searching a guessed day", async () => {
  const plan = buildPlan({
    question: "What did I ask on coming Monday?",
    class: "Q1",
    source: "llm",
    tz: "UTC",
    entities: [],
    predicates: [],
    hops: 1,
    timeRange: { date: "coming Monday", tz: "UTC" },
    needsVerification: false,
    steps: [{ id: "step-1", op: "episode_recall", dependsOn: [], input: {} }],
    fallbackAttempts: 0,
  });
  const handlers = flowHandlers({
    episodes: {
      byOccurredRange: async () => { throw new Error("must not search an ambiguous date"); },
    } as never,
    statements: {} as never,
    retrieval: {} as never,
    resolution: {} as never,
    research: {} as never,
    synthesizer: {} as never,
    clock: fixedClock(new Date("2026-11-04T12:00:00.000Z")),
  }, { question: plan.question, tz: "UTC" }, plan);
  const outcome = await handlers.episode_recall(
    {},
    { plan, step: plan.steps[0]!, results: new Map<string, unknown>() },
  );
  const output = outcome.output as {
    episodes: unknown[]; interpretedAs: unknown;
    ambiguity: { status: string; candidates: string[]; reason: string } | null;
  };
  assert.deepEqual(output.episodes, []);
  assert.equal(output.interpretedAs, null);
  assert.equal(output.ambiguity?.status, "ambiguous");
  assert.deepEqual(output.ambiguity?.candidates, ["2026-11-02", "2026-11-16"]);
  assert.deepEqual(outcome.evidenceRefs, []);
});

test("Q2 discovers shortlisted entities from semantic recall before research", async () => {
  const question = "Is the shortlist for them still correct?";
  const plan = routeQuery({ question });
  assert.equal(plan.class, "Q2");
  assert.deepEqual(plan.steps.map((s) => s.op), [
    "episode_recall", "statement_recall", "entity_resolve", "research", "compare", "synthesize",
  ]);

  const episode = { id: "ep-1", occurredAt: "2026-11-03T10:00:00.000Z", seq: 0 } as never;
  const statements = ["HubSpot", "Attio"].map((name, i) => ({
    id: `st-${i + 1}`, predicate: "shortlisted", modality: "shortlisted",
    objectKind: "literal", objectValue: name, polarity: "positive",
    predicateQualifier: { context: "CRM shortlist" },
  }) as never);
  const researched: string[] = [];
  const researchedNames: string[] = [];
  const outcome = (name: string): ResearchOutcome => ({
    verdict: "changed",
    run: {
      id: "run-stub", entity: name, attribute: "pricing.amount", dimensions: {}, queries: [],
      startedAt: NOW, completedAt: NOW, attempts: [],
    },
    persisted: false,
  });
  const handlers = flowHandlers({
    episodes: {
      search: async (term: string) => term === "shortlist" ? [episode] : [],
    } as never,
    statements: {
      activeAt: async (filter: ActiveAtFilter) => {
        assert.deepEqual(filter.episodeIds, ["ep-1"]);
        return statements;
      },
    } as never,
    retrieval: {} as never,
    resolution: {
      resolve: async (request: ResolutionRequest) => ({
        outcome: "matched", entityId: `ent:${request.mention.name.toLowerCase()}`,
        resolutionId: "res-stub", candidates: [], rationale: "stub",
      } satisfies ResolutionDecision),
    } as never,
    research: {
      observeUncommitted: async (request: { entity: { id?: string; name: string } }) => {
        researched.push(request.entity.id!);
        researchedNames.push(request.entity.name);
        return outcome(request.entity.name);
      },
    } as never,
    synthesizer: {
      synthesize: async () => ({
        status: "answered", partial: false, question,
        claims: [], uncitedClaims: [], conflicts: [], citations: [], insufficientEvidence: false,
      }),
    } as never,
  }, { question }, plan);

  const execution = await executePlan(plan, { handlers, clock: fixedClock(new Date(NOW)) });
  assert.ok(execution.steps.every((s) => s.status === "ok"), JSON.stringify(execution.failures));
  assert.deepEqual(researched, ["ent:hubspot", "ent:attio"]);
  assert.deepEqual(researchedNames, ["HubSpot", "Attio"]);
  const research = execution.outputs["step-4"] as {
    perEntity: { entityId: string; sourceStatementIds: string[]; context: string | null }[];
  };
  assert.deepEqual(research.perEntity.map((e) => e.sourceStatementIds), [["st-1"], ["st-2"]]);
  assert.deepEqual(research.perEntity.map((e) => e.context), ["CRM shortlist", "CRM shortlist"]);
});

const coverageScenario = (maxResearchCalls?: number) => {
  const plan = buildPlan({
    question: "Did pricing and releases change for five CRMs?",
    class: "Q3",
    source: "llm",
    tz: "UTC",
    entities: [],
    predicates: [],
    hops: 1,
    needsVerification: true,
    researchBudget: { maxCalls: 12, strategy: "cover_shortlist" },
    steps: [{ id: "step-1", op: "research", dependsOn: [], input: {} }],
    fallbackAttempts: 0,
  });
  const calls: string[] = [];
  const outcome = (name: string, attribute: string): ResearchOutcome => ({
    verdict: "changed",
    run: {
      id: "run-stub", entity: name, attribute, dimensions: {}, queries: [],
      startedAt: NOW, completedAt: NOW, attempts: [],
    },
    persisted: false,
  });
  const handlers = flowHandlers({
    episodes: {} as never,
    statements: {} as never,
    retrieval: {} as never,
    resolution: {} as never,
    research: {
      observeUncommitted: async (request: { entity: { id?: string }; attribute: string }) => {
        calls.push(`${request.entity.id}:${request.attribute}`);
        return outcome(request.entity.id!, request.attribute);
      },
    } as never,
    synthesizer: {} as never,
  }, { question: plan.question, tz: "UTC", limits: maxResearchCalls === undefined ? undefined : { maxResearchCalls } }, plan);
  return {
    plan,
    calls,
    handlers,
    stepCtx: {
      plan,
      step: plan.steps[0]!,
      results: new Map<string, unknown>(),
    },
  };
};

test("the default bounded budget covers five entities × two attributes", async () => {
  const { calls, handlers, stepCtx } = coverageScenario();
  const executed = await handlers.research(
    {
      entitiesFromStep: "resolved",
      attributes: ["pricing.amount", "software.version"],
    },
    {
      ...stepCtx,
      results: new Map([["resolved", {
        entities: ["ent:hubspot", "ent:attio", "ent:pagerduty", "ent:terraform", "ent:clickhouse"],
      }]]),
    },
  );
  const coverage = (executed.output as { researchCoverage: { requiredCalls: number; executedCalls: number; truncated: boolean } }).researchCoverage;
  assert.equal(coverage.requiredCalls, 10);
  assert.equal(coverage.executedCalls, 10);
  assert.equal(coverage.truncated, false);
  assert.equal(calls.length, 10);
});

test("a smaller explicit budget reports truncated coverage instead of full coverage", async () => {
  const { calls, handlers, stepCtx } = coverageScenario(8);
  const executed = await handlers.research(
    {
      entitiesFromStep: "resolved",
      attributes: ["pricing.amount", "software.version"],
    },
    {
      ...stepCtx,
      results: new Map([["resolved", {
        entities: ["ent:hubspot", "ent:attio", "ent:pagerduty", "ent:terraform", "ent:clickhouse"],
      }]]),
    },
  );
  const coverage = (executed.output as {
    researchCoverage: {
      requiredCalls: number; executedCalls: number; truncated: boolean;
      skipped: { entityId: string; attribute: string }[];
    };
  }).researchCoverage;
  assert.equal(coverage.requiredCalls, 10);
  assert.equal(coverage.executedCalls, 8);
  assert.equal(coverage.truncated, true);
  assert.equal(coverage.skipped.length, 2);
  assert.equal(calls.length, 8);
});
