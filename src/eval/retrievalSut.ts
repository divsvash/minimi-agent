import { z } from "zod";
import { fixedClock } from "../core/clock.js";
import {
  EntitySchema, EpisodeSchema, EpisodePrecisionSchema, LifecycleEventSchema,
  ModalitySchema, PolaritySchema, ValiditySchema,
} from "../contracts/schemas.js";
import type { StatementWrite } from "../contracts/ports.js";
import { InMemoryEpisodeStore } from "../fakes/memoryEpisodeStore.js";
import { InMemoryEvidenceResolver } from "../fakes/memoryEvidenceResolver.js";
import { InMemoryFullTextIndex } from "../fakes/memoryFullTextIndex.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryResolutionStore } from "../fakes/memoryResolutionStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { InMemoryVectorIndex } from "../fakes/memoryVectorIndex.js";
import { FAKE_LLM_PRICE, FakeLLMProvider, llmCostUsd } from "../fakes/providers.js";
import { ScriptedEmbeddingProvider } from "../fakes/scriptedEmbeddingProvider.js";
import { RetrievalService } from "../retrieval/service.js";
import { VECTOR_PRODUCTION_STATUS } from "../retrieval/availability.js";
import { StructuredSynthesizer } from "../synthesis/synthesizer.js";
import type { SutHandler } from "./harness.js";

/** Slice 6 SUT: real retrieval pipeline over deterministic fixtures. */

const SimpleStatementSchema = z.object({
  id: z.string().min(1),
  subjectId: z.string().min(1),
  predicate: z.string().min(1),
  objectValue: z.string().default("value"),
  objectId: z.string().optional(),
  modality: ModalitySchema.default("asserted"),
  polarity: PolaritySchema.default("positive"),
  recordedAt: z.string(),
  validFrom: z.string().nullable().default(null),
  validTo: z.string().nullable().default(null),
  timePrecision: EpisodePrecisionSchema.default("day"),
  validity: ValiditySchema.default("open_ended"),
  validTimeZone: z.string().optional(),
  episodeId: z.string().min(1),
  quote: z.string().min(1),
});

const RetrievalInput = z.object({
  mode: z.enum(["retrieve", "answer"]).default("retrieve"),
  question: z.string().min(1),
  episodes: z.array(EpisodeSchema).default([]),
  statements: z.array(SimpleStatementSchema).default([]),
  events: z.array(LifecycleEventSchema).default([]),
  entities: z.array(EntitySchema).default([]),
  vectors: z.record(z.array(z.number())).default({}),
  /** Query-text embeddings for the scripted provider; separate from index vectors. */
  queryVectors: z.record(z.array(z.number())).default({}),
  embedding: z.object({ model: z.string().min(1), dimensions: z.number().int().positive() }).optional(),
  synthesis: z.object({
    claims: z.array(z.object({
      text: z.string().min(1),
      evidenceIds: z.array(z.string().min(1)),
    })),
  }).optional(),
  query: z.object({
    asOfValid: z.string().optional(),
    asOfTx: z.string().optional(),
    entityIds: z.array(z.string()).default([]),
    predicates: z.array(z.string()).default([]),
    hops: z.number().int().min(1).max(2).default(1),
    consistency: z.enum(["default", "strong"]).default("default"),
  }).default({}),
  limit: z.number().int().min(1).max(20).default(8),
  poolSize: z.number().int().min(1).max(50).default(20),
  legs: z.array(z.enum(["graph", "fulltext", "vector"])).optional(),
  perLegCandidateBudget: z.number().int().min(1).max(50).optional(),
  totalRetrievalBudget: z.number().int().min(1).max(100).optional(),
});

function toWrite(s: z.infer<typeof SimpleStatementSchema>): StatementWrite {
  return {
    statement: {
      id: s.id, subjectId: s.subjectId, predicate: s.predicate,
      ...(s.objectId
        ? { objectKind: "entity" as const, objectId: s.objectId }
        : { objectKind: "literal" as const, objectValue: s.objectValue }),
      polarity: s.polarity, modality: s.modality, assertedBy: "user",
      epistemicStatus: "user_asserted", confidence: 0.9,
      validFrom: s.validFrom, validTo: s.validTo, timePrecision: s.timePrecision, validity: s.validity,
      ...(s.validTimeZone ? { validTimeZone: s.validTimeZone } : {}),
      recordedAt: s.recordedAt,
    },
    evidence: [{
      id: `ev:${s.id}`, kind: "episode_span", episodeId: s.episodeId,
      messageExternalId: `ext-${s.episodeId}`, spanStart: 0, spanEnd: s.quote.length, quote: s.quote,
    }],
    entities: [
      {
        id: s.subjectId, type: "product", canonicalName: "Entity", aliases: [],
        status: "active", createdAt: s.recordedAt, updatedAt: s.recordedAt,
      },
      ...(s.objectId ? [{
        id: s.objectId, type: "product" as const, canonicalName: "Entity", aliases: [],
        status: "active" as const, createdAt: s.recordedAt, updatedAt: s.recordedAt,
      }] : []),
    ],
  };
}

export const retrievalHandler: SutHandler = async (input, usage, scores) => {
  const cfg = RetrievalInput.parse(input);
  const clock = fixedClock(new Date("2026-11-20T00:00:00.000Z"));
  const lifecycle = new InMemoryLifecycleStore();
  const statements = new InMemoryStatementStore(lifecycle);
  const episodes = new InMemoryEpisodeStore();
  episodes.seed(cfg.episodes);
  const resolution = new InMemoryResolutionStore(statements, clock);

  for (const entity of cfg.entities) await resolution.putEntity({}, entity);
  for (const simple of cfg.statements) await statements.insert({}, toWrite(simple));
  for (const event of cfg.events) await lifecycle.putEvent({}, event);

  const vectorConfig = cfg.embedding;
  const vector = vectorConfig
    ? {
      index: new InMemoryVectorIndex(vectorConfig, cfg.vectors),
      provider: new ScriptedEmbeddingProvider({ ...cfg.vectors, ...cfg.queryVectors }, vectorConfig.model),
    }
    : undefined;

  const result = await new RetrievalService({
    statements, episodes, resolution,
    fullText: new InMemoryFullTextIndex(statements),
    vector,
  }).retrieve({
    text: cfg.question,
    asOfValid: cfg.query.asOfValid ? new Date(cfg.query.asOfValid) : undefined,
    asOfTx: cfg.query.asOfTx ? new Date(cfg.query.asOfTx) : undefined,
    entities: cfg.query.entityIds,
    predicates: cfg.query.predicates,
    hops: cfg.query.hops,
    consistency: cfg.query.consistency,
    limit: cfg.limit,
    poolSize: cfg.poolSize,
    ...(cfg.legs ? { legs: cfg.legs } : {}),
    ...(cfg.perLegCandidateBudget ? { perLegCandidateBudget: cfg.perLegCandidateBudget } : {}),
    ...(cfg.totalRetrievalBudget ? { totalRetrievalBudget: cfg.totalRetrievalBudget } : {}),
  });

  const evidence = await new InMemoryEvidenceResolver(statements, episodes)
    .resolve(result.bundle.statements.map((s) => s.id));

  let answer: unknown = null;
  if (cfg.mode === "answer") {
    const provider = new FakeLLMProvider(() => {
      const res = {
        text: JSON.stringify({ claims: cfg.synthesis?.claims ?? [] }),
        model: FAKE_LLM_PRICE.model,
        usage: { inputTokens: 100, outputTokens: 100 },
        finishReason: "stop",
      };
      usage.record(`llm:${res.model}`, llmCostUsd(res.model, res.usage));
      return res;
    });
    answer = await new StructuredSynthesizer({ provider }).synthesize({
      question: cfg.question, bundle: result.bundle, evidence,
    });
  }

  scores.record("retrieval_candidates", result.bundle.statements.length);
  scores.record("retrieval_excluded", result.excluded.length);
  scores.record("retrieval_evidence", evidence.length);
  scores.record("retrieval_raw_candidates", result.trace.actual.rawCandidates);
  scores.record("retrieval_unique_candidates_before_gate", result.trace.actual.uniqueCandidatesBeforeGate);
  scores.record("retrieval_admitted_candidates", result.trace.actual.admittedCandidates);
  scores.record("retrieval_fused_candidates", result.trace.actual.fusedCandidates);
  scores.record("retrieval_final_candidates", result.trace.actual.finalCandidates);
  // Exact source-span match fraction (deterministic). This is evidence-span validity, NOT citation precision/support.
  // Null/omitted when no evidence resolved (denominator would be zero) per metric definition.
  if (evidence.length > 0) {
    const evidenceSpanValidity = evidence.filter((e) => e.exact).length / evidence.length;
    scores.record("evidence_span_validity", evidenceSpanValidity);
    scores.record("citation_validity", evidenceSpanValidity); // backward-compat name; see evidence_span_validity
  }

  return {
    status: "ok",
    question: cfg.question,
    provider: cfg.mode === "answer" ? FAKE_LLM_PRICE.model : null,
    vectorBasis: cfg.embedding ? "scripted_fake" : "not_measured",
    productionVectorImplemented: VECTOR_PRODUCTION_STATUS.implemented,
    semanticQuality: "not_measured",
    retrievalTrace: {
      legs: result.trace.legs,
      budgets: result.trace.budgets,
      actual: result.trace.actual,
      fused: result.trace.fused.map((hit) => ({ id: hit.id, rrf: hit.rrf, paths: hit.paths, ranks: hit.ranks })),
      final: result.trace.final,
    },
    retrieval: {
      statements: result.bundle.statements.map((s) => {
        const score = result.bundle.scores.find((row) => row.id === s.id)!;
        return {
          id: s.id, predicate: s.predicate, status: s.status, modality: s.modality,
          rrf: score.rrf, paths: score.paths, ranks: score.ranks, temporal: score.temporal,
        };
      }),
      excluded: result.excluded,
      unavailable: result.unavailable,
      episodeHits: result.episodeHits,
      fusedPaths: result.fusedPaths,
      planHash: result.bundle.planHash,
      evidence: evidence.map((e) => ({
        statementId: e.statementId, evidenceId: e.evidence.id,
        episodeId: e.episode.id, quote: e.quote, exact: e.exact,
        spanStart: e.evidence.spanStart ?? null, spanEnd: e.evidence.spanEnd ?? null,
      })),
    },
    answer,
  };
};
