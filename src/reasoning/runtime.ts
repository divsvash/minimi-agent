import type { Driver, ManagedTransaction } from "neo4j-driver";
import { systemClock, type Clock } from "../core/clock.js";
import { ProviderError, ValidationError } from "../core/errors.js";
import { ids } from "../core/ids.js";
import { noopTelemetry, type Telemetry } from "../core/telemetry.js";
import type { JobLedger } from "../jobs/ledger.js";
import type { EmbeddingProvider, LLMProvider, VectorIndex } from "../contracts/ports.js";
import type { AnswerRecord, FlowResult, RetrievalPlan } from "../contracts/schemas.js";
import type { MonitoringRuntime } from "../monitoring/runtime.js";
import { Neo4jAnswerStore } from "../memory/answerStore.js";
import { EpisodeStore as RawEpisodeStore } from "../memory/episodeStore.js";
import { Neo4jEpisodePort } from "../memory/episodePort.js";
import { Neo4jStatementStore } from "../memory/statementStore.js";
import { Neo4jLifecycleStore } from "../memory/lifecycleStore.js";
import { Neo4jResolutionStore } from "../memory/resolutionStore.js";
import { Neo4jFullTextIndex } from "../memory/fullTextIndex.js";
import { Neo4jEvidenceResolver } from "../memory/evidenceResolver.js";
import { EntityResolutionService } from "../resolution/service.js";
import { RetrievalService } from "../retrieval/service.js";
import { StructuredSynthesizer } from "../synthesis/synthesizer.js";
import type { ResearchService } from "../research/service.js";
import { AnswerJobHandler } from "./answerJobHandler.js";
import { runFlow, type FlowDeps } from "./flows.js";
import { planQuestion } from "./planner.js";

export interface AnswerPersistence {
  answers: Neo4jAnswerStore;
  answerHandler: AnswerJobHandler<ManagedTransaction>;
}

/** Build the append-only answer store and its fenced job handler on one driver. */
export function buildAnswerPersistence(driver: Driver): AnswerPersistence {
  const answers = new Neo4jAnswerStore(driver);
  return { answers, answerHandler: new AnswerJobHandler(answers) };
}

export interface AnswerQuestionInput {
  question: string;
  tz?: string;
  entityNames?: string[];
  consistency?: "default" | "strong";
  limits?: { maxSteps?: number; maxResearchCalls?: number; deadlineMs?: number };
}

export interface AnswerQuestionResult {
  question: string;
  plan: RetrievalPlan;
  result: FlowResult;
  /** Queued receipt — the answer is NOT durable until the fenced worker commits. */
  persistence: {
    jobId: string;
    idempotencyKey: string;
    answerId: string;
    status: "queued";
    durable: false;
  } | null;
  /** Only a committed answer_store record is eligible as a verification baseline. */
  originalAnswerSource: "answer_store" | "none";
  plannerFallback: boolean;
  plannerAttempts: number;
  /** False when using deterministic fallback only; never presented as a real model. */
  llmConfigured: boolean;
}

export interface ReasoningRuntime extends AnswerPersistence {
  /** Every answer is persisted through the same fenced ledger as research output. */
  persist(record: AnswerRecord): Promise<{ jobId: string; idempotencyKey: string }>;
  byId(id: string): Promise<AnswerRecord | null>;
  /** Immutable original answer used as the baseline for verification. */
  forVerification(question: string): Promise<AnswerRecord | null>;
  /** Question → plan → execution → grounded answer → fenced durable record. */
  answerQuestion(input: AnswerQuestionInput): Promise<AnswerQuestionResult>;
}

export interface ReasoningRuntimeOptions {
  llm?: LLMProvider;
  clock?: Clock;
  telemetry?: Telemetry;
  model?: string;
  /** Only question-relevant monitor outcomes are injected into synthesis. */
  monitoring?: MonitoringRuntime<ManagedTransaction>;
  /** Production vector leg; absent until a real provider/index are configured. */
  vector?: { index: VectorIndex; provider: EmbeddingProvider };
  /** Offline seam for verifying the full question → durable record path. */
  flowDeps?: FlowDeps<ManagedTransaction>;
}

/** Honest default: no production LLM adapter is configured, so planners fall back. */
export const unconfiguredLlm: LLMProvider = {
  async complete() {
    throw new ProviderError("no LLM provider configured; deterministic fallback only");
  },
};

/** Production wiring for the complete reasoning and immutable-answer path. */
export function buildReasoningRuntime(
  driver: Driver,
  ledger: JobLedger,
  research: ResearchService<ManagedTransaction>,
  persistence: AnswerPersistence = buildAnswerPersistence(driver),
  options: ReasoningRuntimeOptions = {},
): ReasoningRuntime {
  const clock = options.clock ?? systemClock;
  const telemetry = options.telemetry ?? noopTelemetry;
  const llm = options.llm ?? unconfiguredLlm;
  const llmConfigured = options.llm !== undefined;
  const { answers } = persistence;
  const lifecycle = new Neo4jLifecycleStore(driver);
  const episodes = new Neo4jEpisodePort(new RawEpisodeStore(driver));
  const statements = new Neo4jStatementStore(driver, lifecycle);
  const resolutionStore = new Neo4jResolutionStore(driver);
  const deps: FlowDeps<ManagedTransaction> = options.flowDeps ?? {
    episodes,
    statements,
    resolution: new EntityResolutionService(resolutionStore, { clock }),
    retrieval: new RetrievalService<ManagedTransaction>({
      statements,
      episodes,
      resolution: resolutionStore,
      fullText: new Neo4jFullTextIndex(driver),
      ...(options.vector ? { vector: options.vector } : {}),
    }),
    research,
    synthesizer: new StructuredSynthesizer({ provider: llm, model: options.model }),
    evidenceResolver: new Neo4jEvidenceResolver(driver),
    clock,
  };

  const persist = async (record: AnswerRecord) => {
    const idempotencyKey = `answer:${record.id}`;
    const jobId = await ledger.enqueue("answer", { record }, idempotencyKey);
    return { jobId, idempotencyKey };
  };

  return {
    ...persistence,
    persist,
    byId: (id) => answers.byId(id),
    async forVerification(question) {
      const found = await answers.byQuestion(question);
      return found[0] ?? null;
    },
    async answerQuestion(input) {
      const question = input.question.trim();
      if (!question) throw new ValidationError("question is required");
      const tz = input.tz ?? "UTC";
      const planned = await planQuestion(
        { question, tz, now: clock.now(), consistency: input.consistency ?? "default" },
        { llm, telemetry, model: options.model, maxAttempts: 2 },
      );
      const original = planned.plan.needsVerification
        ? ((await answers.byQuestion(question))[0] ?? null)
        : null;
      const monitor = options.monitoring
        ? await options.monitoring.monitorEvidence(question)
        : undefined;
      const { result } = await runFlow(planned.plan, deps, {
        question,
        tz,
        ...(input.entityNames ? { entityNames: input.entityNames } : {}),
        ...(input.limits ? { limits: input.limits } : {}),
        ...(original ? { answerRecord: original } : {}),
        ...(monitor && monitor.facts.length > 0 ? { monitor } : {}),
      });
      const record = result.answerRecord;
      const job = record ? await persist(record) : null;
      return {
        question,
        plan: planned.plan,
        result,
        persistence: job
          ? { ...job, answerId: record!.id, status: "queued" as const, durable: false as const }
          : null,
        originalAnswerSource: original ? "answer_store" : "none",
        plannerFallback: planned.fallbackUsed,
        plannerAttempts: planned.attempts,
        llmConfigured,
      };
    },
  };
}

/** Deterministic answer id: repeated identical requests resolve to one record. */
export const answerId = (question: string, answeredAt: string, planHash: string): string =>
  `ans:${ids.sha256([question, answeredAt, planHash].join("|"))}`;
