import { z } from "zod";
import { ValidationError } from "../core/errors.js";
import type { EmbeddingProvider, StatementStore, VectorIndexConfig } from "../contracts/ports.js";
import type { JobHandler, PreparedJob, WorkerJob } from "./worker.js";
import { statementEmbeddingInput } from "../retrieval/embeddingInput.js";
import { validateEmbedding } from "../retrieval/vectorConfig.js";
import {
  EMBEDDING_WORK_IDENTITY_VERSION,
  embeddingWorkTarget,
  isLegacyEmbeddingWorkPayload,
  type EmbeddingWorkTarget,
  type LegacyEmbeddingWorkPayload,
} from "./embeddingWork.js";

const CanonicalEmbedPayloadSchema = z.object({
  kind: z.literal("embed"),
  identityVersion: z.literal(EMBEDDING_WORK_IDENTITY_VERSION),
  statementId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  modelRevision: z.string().min(1).nullable(),
  dimensions: z.number().int().positive(),
  normalization: z.string().min(1),
  inputConstructionVersion: z.string().min(1),
});

const LegacyEmbedPayloadSchema = z.object({
  statementIds: z.array(z.string().min(1)).min(1).max(256),
  model: z.string().min(1),
  dimensions: z.number().int().positive(),
  inputConstructionVersion: z.string().min(1).default("statement-v1"),
});

type CanonicalEmbedPayload = z.infer<typeof CanonicalEmbedPayloadSchema>;
type ParsedEmbedPayload =
  | { shape: "canonical"; payload: CanonicalEmbedPayload; statementIds: [string] }
  | { shape: "legacy"; payload: LegacyEmbeddingWorkPayload; statementIds: string[] };

export interface EmbeddingJobHandlerDeps<TX extends object> {
  statements: StatementStore<TX>;
  provider: EmbeddingProvider;
  config: VectorIndexConfig;
}

/** kind="embed": derived vector metadata is written outside ingestion's fence. */
export class EmbeddingJobHandler<TX extends object> implements JobHandler<TX> {
  readonly kind = "embed";

  constructor(private readonly deps: EmbeddingJobHandlerDeps<TX>) {}

  async prepare(job: WorkerJob): Promise<PreparedJob<TX>> {
    const parsed = this.parse(job);
    const { statementIds } = parsed;
    const statements = await Promise.all(statementIds.map((id) => this.deps.statements.byId(id)));
    const existing = statements.filter((s): s is NonNullable<typeof s> => Boolean(s));
    if (existing.length === 0) {
      return { summary: "no statements to embed", commit: async () => {} };
    }
    const guardTarget: EmbeddingWorkTarget | undefined = parsed.shape === "canonical"
      ? embeddingWorkTarget({
          provider: parsed.payload.provider,
          model: parsed.payload.model,
          modelRevision: parsed.payload.modelRevision,
          dimensions: parsed.payload.dimensions,
          normalization: parsed.payload.normalization,
          inputConstructionVersion: parsed.payload.inputConstructionVersion,
        })
      : undefined;

    if (this.incompatible(parsed)) {
      return {
        summary: "embedding configuration incompatible",
        commit: async (tx) => {
          for (const id of statementIds) {
            await this.deps.statements.updateEmbedding(tx, id, {
              status: "incompatible_model_or_dimension",
            }, guardTarget ? { onlyIfNotCompatibleAvailableWith: guardTarget } : undefined);
          }
        },
      };
    }

    let vectors: number[][];
    try {
      vectors = await this.deps.provider.embed(existing.map(statementEmbeddingInput));
    } catch (err) {
      if (err instanceof ValidationError) {
        return {
          summary: "embedding input incompatible",
          commit: async (tx) => {
            for (const id of statementIds) {
              await this.deps.statements.updateEmbedding(tx, id, {
                status: "incompatible_model_or_dimension",
              }, guardTarget ? { onlyIfNotCompatibleAvailableWith: guardTarget } : undefined);
            }
          },
        };
      }
      throw err; // provider failures remain retryable job-ledger state
    }
    if (vectors.length !== existing.length) {
      throw new ValidationError("embedding provider returned the wrong vector count");
    }
    for (const vector of vectors) validateEmbedding(this.deps.config, this.deps.provider.model, vector);

    return {
      summary: `embedded ${existing.length} statements`,
      commit: async (tx) => {
        for (let i = 0; i < existing.length; i++) {
          const target = guardTarget ?? (() => {
            const provider = this.deps.provider.metadata?.provider;
            if (provider !== "hosted" && provider !== "local") return undefined;
            return embeddingWorkTarget({
              provider,
              model: this.deps.config.model,
              modelRevision: this.deps.provider.metadata?.modelRevision ?? null,
              dimensions: this.deps.config.dimensions,
              normalization: this.deps.provider.metadata?.normalization ?? "none",
              inputConstructionVersion: parsed.payload.inputConstructionVersion,
            });
          })();
          await this.deps.statements.updateEmbedding(tx, existing[i]!.id, {
            status: "available",
            model: this.deps.config.model,
            dimensions: this.deps.config.dimensions,
            embedding: vectors[i]!,
            ...(parsed.shape === "canonical" ? {
              provider: parsed.payload.provider,
              // Explicit sentinel so "no revision" is distinguishable from "unknown/missing".
              modelRevision: parsed.payload.modelRevision ?? "__none__",
              normalization: parsed.payload.normalization,
              inputConstructionVersion: parsed.payload.inputConstructionVersion,
            } : {
              // Legacy payloads do not carry provider/modelRevision/normalization.
              inputConstructionVersion: parsed.payload.inputConstructionVersion,
            }),
          }, target ? { onlyIfNotCompatibleAvailableWith: target } : undefined);
        }
      },
    };
  }

  async onTerminalFailure(job: WorkerJob, error: string, tx: TX): Promise<void> {
    const parsed = this.parse(job);
    const guardTarget: EmbeddingWorkTarget | undefined = parsed.shape === "canonical"
      ? embeddingWorkTarget({
          provider: parsed.payload.provider,
          model: parsed.payload.model,
          modelRevision: parsed.payload.modelRevision,
          dimensions: parsed.payload.dimensions,
          normalization: parsed.payload.normalization,
          inputConstructionVersion: parsed.payload.inputConstructionVersion,
        })
      : undefined;
    for (const id of parsed.statementIds) {
      await this.deps.statements.updateEmbedding(tx, id, { status: "failed" }, guardTarget ? { onlyIfNotCompatibleAvailableWith: guardTarget } : undefined);
    }
    void error;
  }

  private incompatible(parsed: ParsedEmbedPayload): boolean {
    const meta = this.deps.provider.metadata;
    if (this.deps.provider.model !== parsed.payload.model) return true;
    if (this.deps.config.model !== parsed.payload.model) return true;
    if (this.deps.config.dimensions !== parsed.payload.dimensions) return true;
    if (meta && !meta.available) return true;
    if (meta?.dimensions !== undefined && meta.dimensions !== parsed.payload.dimensions) return true;
    if (meta?.inputConstructionVersion !== undefined
      && meta.inputConstructionVersion !== parsed.payload.inputConstructionVersion) return true;

    if (parsed.shape === "canonical") {
      // Provider identity must be explicit at runtime; missing identity cannot be treated as compatible.
      const runtimeProvider = meta?.provider;
      if (!runtimeProvider || parsed.payload.provider !== runtimeProvider) return true;
      // Model revision is explicit (null when unavailable). Payload must match runtime exactly.
      const runtimeRevision = meta?.modelRevision ?? null;
      if (parsed.payload.modelRevision !== runtimeRevision) return true;
      const runtimeNormalization = meta?.normalization ?? "none";
      if (parsed.payload.normalization !== runtimeNormalization) return true;
    }

    return false;
  }

  private parse(job: WorkerJob): ParsedEmbedPayload {
    let raw: unknown;
    try {
      raw = JSON.parse(job.payloadJson);
    } catch {
      throw new ValidationError("embed job payload is not valid JSON");
    }

    if (isLegacyEmbeddingWorkPayload(raw)) {
      const parsed = LegacyEmbedPayloadSchema.safeParse(raw);
      if (!parsed.success) {
        throw new ValidationError("embed job payload is invalid", parsed.error.issues);
      }
      return {
        shape: "legacy",
        payload: parsed.data,
        statementIds: parsed.data.statementIds,
      };
    }

    const parsed = CanonicalEmbedPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ValidationError("embed job payload is invalid", parsed.error.issues);
    }
    return {
      shape: "canonical",
      payload: parsed.data,
      statementIds: [parsed.data.statementId],
    };
  }
}
