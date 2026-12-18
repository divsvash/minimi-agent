import { z } from "zod";
import { ValidationError } from "../core/errors.js";
import type { EmbeddingProvider, StatementStore, VectorIndexConfig } from "../contracts/ports.js";
import type { JobHandler, PreparedJob, WorkerJob } from "./worker.js";
import { statementEmbeddingInput, STATEMENT_EMBEDDING_INPUT_VERSION } from "../retrieval/embeddingInput.js";
import { validateEmbedding } from "../retrieval/vectorConfig.js";

const EmbedPayloadSchema = z.object({
  statementIds: z.array(z.string().min(1)).min(1).max(256),
  model: z.string().min(1),
  dimensions: z.number().int().positive(),
  inputConstructionVersion: z.string().min(1).default(STATEMENT_EMBEDDING_INPUT_VERSION),
});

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
    const payload = this.parse(job);
    const { statementIds } = payload;
    const statements = await Promise.all(statementIds.map((id) => this.deps.statements.byId(id)));
    const existing = statements.filter((s): s is NonNullable<typeof s> => Boolean(s));
    if (existing.length === 0) return { summary: "no statements to embed", commit: async () => {} };

    if (this.incompatible(payload)) {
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
    if (vectors.length !== existing.length) throw new ValidationError("embedding provider returned the wrong vector count");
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

  private incompatible(payload: z.infer<typeof EmbedPayloadSchema>): boolean {
    const meta = this.deps.provider.metadata;
    return this.deps.provider.model !== payload.model
      || this.deps.config.model !== payload.model
      || this.deps.config.dimensions !== payload.dimensions
      || Boolean(meta && !meta.available)
      || Boolean(meta?.dimensions && meta.dimensions !== payload.dimensions)
      || Boolean(meta?.inputConstructionVersion
        && meta.inputConstructionVersion !== payload.inputConstructionVersion);
  }

  private parse(job: WorkerJob): z.infer<typeof EmbedPayloadSchema> {
    let raw: unknown;
    try { raw = JSON.parse(job.payloadJson); }
    catch { throw new ValidationError("embed job payload is not valid JSON"); }
    const parsed = EmbedPayloadSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError("embed job payload is invalid", parsed.error.issues);
    return parsed.data;
  }
}
