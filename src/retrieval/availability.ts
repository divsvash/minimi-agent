/**
 * Status of the production vector leg. The adapter and index lifecycle are
 * implemented in Slice 10; availability still depends on explicit provider and
 * index configuration. Evaluations with scripted vectors remain labelled
 * `scripted_fake` and do not measure semantic retrieval quality.
 */
export const VECTOR_PRODUCTION_STATUS = {
  implemented: true,
  reason:
    "production vector leg is implemented but only active when EMBEDDING_PROVIDER is configured and the matching Neo4j vector index is available",
} as const;
