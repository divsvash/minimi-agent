/**
 * Honest status of the production vector leg. The eval leg uses scripted fake
 * vectors and proves plumbing only; it is NOT a working Neo4j semantic leg.
 */
export const VECTOR_PRODUCTION_STATUS = {
  implemented: false,
  reason:
    "production vector leg is not implemented: no embedding model is configured in the running application; embeddings are written only when a model-pinned StatementEmbedder is injected",
} as const;
