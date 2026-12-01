import { ValidationError } from "../core/errors.js";
import type { VectorIndexConfig } from "../contracts/ports.js";

/**
 * Explicit model identity + dimension. There is NO production default here:
 * an embedding model must be configured by the caller before the vector leg
 * can be used, and incompatible vectors are rejected rather than queried.
 */
export function validateEmbedding(
  config: VectorIndexConfig,
  providerModel: string,
  vector: readonly number[],
): void {
  if (config.model.length === 0 || config.dimensions <= 0) {
    throw new ValidationError("vector index configuration requires a model and positive dimensions");
  }
  if (providerModel !== config.model) {
    throw new ValidationError(
      `embedding model '${providerModel}' does not match configured model '${config.model}'`,
    );
  }
  if (vector.length !== config.dimensions) {
    throw new ValidationError(
      `embedding dimension ${vector.length} does not match configured dimension ${config.dimensions}`,
    );
  }
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}
