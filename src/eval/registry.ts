import { z } from "zod";
import { dayRangeUtc } from "../core/time.js";
import { EpisodeSchema, type Episode } from "../contracts/schemas.js";
import { InMemoryEpisodeStore } from "../fakes/memoryEpisodeStore.js";
import { extractionEpisodeHandler } from "./extractionSut.js";
import { entityResolutionHandler } from "./entityResolutionSut.js";
import { temporalCorrectionHandler } from "./temporalCorrectionSut.js";
import { retrievalHandler } from "./retrievalSut.js";
import { researchHandler } from "./researchSut.js";
import { reasoningHandler } from "./reasoningSut.js";
import { monitoringHandler } from "./monitoringSut.js";
import type { SutRegistry } from "./harness.js";

/**
 * System-under-test handlers. Only what is actually built and verifiable offline
 * is registered. Each entry names the slice that delivered it; everything else
 * stays declarative (validated and drift-checked, reported as `pending`).
 */

const DayRangeInput = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), tz: z.string().min(1) });

const RecallInput = z.object({
  episodes: z.array(EpisodeSchema),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  tz: z.string().min(1),
  role: z.enum(["user", "assistant", "system", "tool"]).optional(),
});

const episodeSummary = (e: Episode) => ({
  id: e.id,
  sessionId: e.sessionId,
  seq: e.seq,
  role: e.role,
  text: e.text,
  occurredAt: e.occurredAt,
  precision: e.precision,
});

export const sutRegistry: SutRegistry = {
  /** Pure tz/day-boundary math (slice 1 primitive, reused verbatim). */
  "time.dayRange": async (input) => {
    const { date, tz } = DayRangeInput.parse(input);
    const { from, to } = dayRangeUtc(date, tz);
    return { fromUtc: from.toISOString(), toUtc: to.toISOString() };
  },

  /**
   * Verbatim day-scoped recall over an in-memory store — the offline twin of
   * Slice 1's /recall (dayRangeUtc + half-open range + occurredAt/seq order).
   * No extraction, retrieval, or synthesis involved (ADR-011/ADR-012 boundaries).
   */
  "episode.recall": async (input) => {
    const { episodes, date, tz, role } = RecallInput.parse(input);
    const store = new InMemoryEpisodeStore();
    store.seed(episodes);
    const { from, to } = dayRangeUtc(date, tz);
    const items = await store.byOccurredRange(from, to, role);
    return {
      interpretedAs: { date, tz, fromUtc: from.toISOString(), toUtc: to.toISOString() },
      episodes: items.map(episodeSummary),
    };
  },

  /**
   * Slice 3 extraction: episode -> provider -> validated candidates -> fenced
   * commit -> provenance-backed statements. Runs the real worker/handler/store
   * over a fake provider and an offline fence twin; every output is labelled
   * `provider: fake-llm-1` and `semanticQuality: not_measured`.
   */
  "extraction.episode": extractionEpisodeHandler,

  /**
   * Slice 4 entity resolution: real candidate generation + decision policy over
   * deterministic fakes. Similarity never authorizes a merge; merges/splits are
   * explicit operations with audit events. Scripted vectors are not semantics.
   */
  "entity.resolve": entityResolutionHandler,

  /**
   * Slice 5 bitemporal queries and append-only corrections. Real correction
   * service + worker over deterministic fakes; no model or semantic claim.
   */
  "temporal.correction": temporalCorrectionHandler,

  /**
   * Slice 6 hybrid retrieval + grounded synthesis. Real RRF/temporal/evidence
   * components over deterministic fakes; embeddings and synthesis are scripted.
   */
  "retrieval.answer": retrievalHandler,
  /** Slice 10 ablation runner: same SUT with explicit leg/budget controls. */
  "retrieval.ablation": retrievalHandler,

  /**
   * Slice 7 research: scripted discovery/fetch/extraction providers, but the
   * REAL normalization, comparison and verdict engines decide the outcome.
   */
  "research.observe": researchHandler,

  /**
   * Slice 8 flows: one shared planner/executor over existing retrieval,
   * research, temporal and synthesis services. Scripted providers only.
   */
  "reasoning.flow": reasoningHandler,

  /**
   * Slice 9 monitoring: real lifecycle/scheduler/run handlers and verdict engine,
   * with scripted research outcomes. Plumbing correctness only — no semantic
   * research quality is claimed.
   */
  "monitoring.flow": monitoringHandler,
};
