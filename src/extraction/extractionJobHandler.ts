import { z } from "zod";
import { noopTelemetry, type Telemetry } from "../core/telemetry.js";
import { systemClock, type Clock } from "../core/clock.js";
import { ids } from "../core/ids.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type {
  EntityResolver, ResolutionStore, StatementStore, VectorIndexConfig,
} from "../contracts/ports.js";
import type { ResolutionOutcome, Statement } from "../contracts/schemas.js";
import type { EpisodeReader } from "../memory/episodeReader.js";
import type { JobHandler, PreparedJob, WorkerJob } from "../jobs/worker.js";
import type { ExtractionService } from "./extractEpisode.js";
import type { StatementEmbedder } from "../retrieval/statementEmbedder.js";

const ExtractPayloadSchema = z.object({ episodeId: z.string().min(1) });

interface EmbeddingTarget {
  provider: string;
  model: string;
  modelRevision: string | null;
  dimensions: number;
  normalization: string;
  inputConstructionVersion: string;
}

function isCompatibleAvailableEmbedding(
  statement: Statement | null,
  target: EmbeddingTarget,
): boolean {
  if (!statement) return false;
  if (statement.embeddingStatus !== "available") return false;
  if (!Array.isArray(statement.embedding) || statement.embedding.length !== target.dimensions) return false;
  if (statement.embeddingModel !== target.model) return false;
  if (statement.embeddingDimensions !== target.dimensions) return false;
  // Missing/unknown provider identity cannot be considered compatible.
  if (!target.provider || target.provider === "unknown") return false;
  if (!statement.embeddingProvider || statement.embeddingProvider === "unknown") return false;
  if (statement.embeddingProvider !== target.provider) return false;
  // Missing metadata is not proof of compatibility (do not invent certainty).
  if (statement.embeddingNormalization === undefined) return false;
  if (statement.embeddingNormalization !== target.normalization) return false;
  if (statement.embeddingInputConstructionVersion === undefined) return false;
  if (statement.embeddingInputConstructionVersion !== target.inputConstructionVersion) return false;
  // Model revision: stored value must be explicitly present to prove compatibility.
  // "__none__" is the explicit "no revision reported" sentinel.
  const targetRevision = target.modelRevision ?? "__none__";
  if (statement.embeddingModelRevision === undefined) return false;
  if (statement.embeddingModelRevision !== targetRevision) return false;
  return true;
}

export interface ExtractionJobHandlerDeps<TX extends object> {
  episodes: EpisodeReader;
  extractor: ExtractionService;
  statements: StatementStore<TX>;
  telemetry?: Telemetry;
  /** Slice 4: optional, injected together. Without both, Slice 3 behavior is unchanged. */
  resolver?: EntityResolver;
  resolutions?: ResolutionStore<TX>;
  /** Slice 6: optional, model-pinned. Without it no embedding is written. */
  embedder?: StatementEmbedder;
  /** Slice 10: derived embeddings requested asynchronously inside the same fence. */
  embedding?: {
    config: VectorIndexConfig;
    provider: string;
    modelRevision?: string | null;
    normalization?: string | null;
    inputConstructionVersion?: string;
    enqueue(tx: TX, statementId: string, config: VectorIndexConfig): Promise<void>;
  };
  clock?: Clock;
}

/**
 * The only job handler shipped in Slice 3: episode -> validated candidates.
 *
 * Generic over the store transaction handle so the SAME handler runs against
 * Neo4j (`ManagedTransaction`) in integration tests and against the offline
 * in-memory store (`object`) in unit tests and evaluation.
 */
export class ExtractionJobHandler<TX extends object> implements JobHandler<TX> {
  readonly kind = "extract";
  private readonly telemetry: Telemetry;

  constructor(private readonly deps: ExtractionJobHandlerDeps<TX>) {
    this.telemetry = deps.telemetry ?? noopTelemetry;
  }

  async prepare(job: WorkerJob): Promise<PreparedJob<TX>> {
    let payload: unknown;
    try {
      payload = JSON.parse(job.payloadJson);
    } catch {
      throw new ValidationError("extract job payload is not valid JSON");
    }
    const parsed = ExtractPayloadSchema.safeParse(payload);
    if (!parsed.success) throw new ValidationError("extract job payload requires episodeId", parsed.error.issues);

    const episode = await this.deps.episodes.byId(parsed.data.episodeId);
    if (!episode) throw new NotFoundError(`episode ${parsed.data.episodeId} does not exist`);

    const result = await this.deps.extractor.extractEpisode(episode);
    this.telemetry.incr("extraction.provider_calls", result.providerCalls);
    this.telemetry.incr("extraction.candidates.accepted", result.accepted.length);
    this.telemetry.incr("extraction.candidates.duplicate", result.duplicateCandidates);
    // Rejections never reach this line: ExtractionService throws all-or-nothing,
    // and the worker records the structured details on the job instead.

    // Slice 6: embeddings are derived OUTSIDE the fence when a model-pinned
    // embedder is injected. Without one, no embedding is written at all.
    const writes = this.deps.embedder
      ? await Promise.all(result.accepted.map((write) => this.deps.embedder!.embed(write)))
      : result.accepted;

    // Slice 4 integration: resolve each extracted mention but never rewrite the
    // accepted candidates or the episode. Outcomes are audit data inside the
    // same fence; a `matched` decision only records an explicit alias on the
    // existing entity — no implicit merge, no mutation of statement ids.
    const recordedAt = (this.deps.clock ?? systemClock).now().toISOString();
    const resolutionOutcomes: ResolutionOutcome[] = [];
    if (this.deps.resolver && this.deps.resolutions) {
      for (const write of writes) {
        const mentioned = [
          write.entities.find((e) => e.id === write.statement.subjectId),
          write.statement.objectKind === "entity"
            ? write.entities.find((e) => e.id === write.statement.objectId)
            : undefined,
        ].filter((e): e is NonNullable<typeof e> => e !== undefined);
        for (const entity of mentioned) {
          const decision = await this.deps.resolver.resolve({
            mention: { name: entity.canonicalName, type: entity.type },
            context: episode.text,
            episodeId: episode.id,
          });
          resolutionOutcomes.push({
            id: `resout:${ids.sha256([episode.id, write.statement.id, decision.resolutionId, entity.id].join("|"))}`,
            resolutionId: decision.resolutionId,
            episodeId: episode.id,
            statementId: write.statement.id,
            mentionName: entity.canonicalName,
            mentionType: entity.type,
            outcome: decision.outcome,
            fromEntityId: entity.id,
            entityId: "entityId" in decision ? decision.entityId : undefined,
            createdEntity: decision.outcome === "new_entity" && "entityId" in decision
              ? {
                ...structuredClone(entity),
                id: decision.entityId,
                status: "active",
                createdAt: recordedAt,
                updatedAt: recordedAt,
              }
              : undefined,
            candidates: decision.candidates,
            rationale: decision.rationale,
            recordedAt,
          });
        }
      }
    }

    return {
      summary: `${result.accepted.length} candidate(s) accepted`,
      commit: async (tx) => {
        for (const write of writes) await this.deps.statements.insert(tx, write);
        if (this.deps.embedding && !this.deps.embedder) {
          const target = {
            provider: this.deps.embedding.provider,
            model: this.deps.embedding.config.model,
            modelRevision: this.deps.embedding.modelRevision ?? null,
            dimensions: this.deps.embedding.config.dimensions,
            normalization: this.deps.embedding.normalization ?? "none",
            inputConstructionVersion: this.deps.embedding.inputConstructionVersion ?? "statement-v1",
          };
          for (const write of writes) {
            const id = write.statement.id;
            const existing = await this.deps.statements.byId(id);
            if (isCompatibleAvailableEmbedding(existing, target)) continue;
            await this.deps.statements.updateEmbedding(tx, id, { status: "pending" });
            await this.deps.embedding.enqueue(tx, id, this.deps.embedding.config);
          }
        }
        if (this.deps.resolutions) {
          for (const outcome of resolutionOutcomes) {
            await this.deps.resolutions.putOutcome(tx, outcome);
            // A `new_entity` decision's generated id must exist in the graph, not
            // only in the audit record.
            if (outcome.outcome === "new_entity" && outcome.createdEntity) {
              await this.deps.resolutions.putEntity(tx, outcome.createdEntity);
            }
            const applied = outcome.outcome === "matched" || outcome.outcome === "new_entity";
            if (applied && outcome.entityId && outcome.statementId && outcome.fromEntityId
              && outcome.entityId !== outcome.fromEntityId) {
              if (outcome.outcome === "matched") {
                await this.deps.resolutions.addAlias(tx, outcome.entityId, [outcome.mentionName]);
              }
              // Re-point SUBJECT/OBJECT to the resolved identity. The statement
              // id, its evidence, and its immutable properties stay as extracted.
              await this.deps.resolutions.applyResolution(tx, {
                statementId: outcome.statementId,
                fromEntityId: outcome.fromEntityId,
                toEntityId: outcome.entityId,
              });
            }
          }
        }
      },
    };
  }
}
