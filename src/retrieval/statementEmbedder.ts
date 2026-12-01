import { ValidationError } from "../core/errors.js";
import type { EmbeddingProvider, StatementWrite, VectorIndexConfig } from "../contracts/ports.js";
import { validateEmbedding } from "./vectorConfig.js";

/**
 * Model-pinned statement embedding write path. Only constructed when a real
 * embedding provider AND an explicit model/dimension configuration are supplied;
 * there is no default production model and no fake fallback here.
 */
export class StatementEmbedder {
  constructor(
    private readonly provider: EmbeddingProvider,
    private readonly config: VectorIndexConfig,
  ) {}

  async embed(write: StatementWrite): Promise<StatementWrite> {
    const text = [
      write.statement.predicate,
      Object.values(write.statement.predicateQualifier ?? {}).join(" "),
      write.statement.objectValue === undefined ? "" : String(write.statement.objectValue),
    ].join(" ").trim();
    const vector = (await this.provider.embed([text]))[0];
    if (!vector) throw new ValidationError("embedding provider returned no vector");
    validateEmbedding(this.config, this.provider.model, vector);
    return {
      ...write,
      statement: {
        ...write.statement,
        embeddingModel: this.config.model,
        embeddingDimensions: this.config.dimensions,
        embedding: [...vector],
      },
    };
  }
}
