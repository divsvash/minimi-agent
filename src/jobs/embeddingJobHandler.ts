import { z } from "zod";
import { ValidationError } from "../core/errors.js";
import type { EmbeddingProvider, StatementStore, VectorIndexConfig } from "../contracts/ports.js";
import type { JobHandler, PreparedJob, WorkerJob } from "./worker.js";
import { statementEmbeddingInput } from "../retrieval/embeddingInput.js";
import { validateEmbedding } from "../retrieval/vectorConfig.js";
import {
  EMBEDDING_WORK_IDENTITY_VERSION,
  isLegacyEmbeddingWorkPayload,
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

    if (this.incompatible(parsed)) {
      return {
        summary: "embedding configuration incompatible",
        commit: async (tx) => {
          for (const id of statementIds) {
            await this.deps.statements.updateEmbedding(tx, id, {
              status: "incompatible_model_or_dimension",
            });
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
              });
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
          await this.deps.statements.updateEmbedding(tx, existing[i]!.id, {
            status: "available",
            model: this.deps.config.model,
            dimensions: this.deps.config.dimensions,
            embedding: vectors[i]!,
          });
        }
      },
    };
  }

  async onTerminalFailure(job: WorkerJob, error: string, tx: TX): Promise<void> {
    const { statementIds } = this.parse(job);
    for (const id of statementIds) {
      await this.deps.statements.updateEmbedding(tx, id, { status: "failed" });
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
      const expectedProvider = meta?.provider ?? this.deps.provider.model; // fallback not used; see below
      // Provider identity must match the runtime provider identity.
      const runtimeProvider = meta?.provider ?? "unknown";
      if (parsed.payload.provider !== runtimeProvider) return true;
      // Model revision is explicit (null when unavailable). If payload carries a
      // revision, it must match the runtime revision; if runtime reports a revision,
      // it must match the payload revision.
      const runtimeRevision = meta?.modelRevision ?? null;
      if (parsed.payload.modelRevision !== runtimeRevision) return true;
      const runtimeNormalization = meta?.normalization ?? "none";
      if (parsed.payload.normalization !== runtimeNormalization) return true;
      void expectedProvider;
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
