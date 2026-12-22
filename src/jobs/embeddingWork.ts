import { ids } from "../core/ids.js";
import { STATEMENT_EMBEDDING_INPUT_VERSION } from "../retrieval/embeddingInput.js";

export const EMBEDDING_WORK_IDENTITY_VERSION = "embed-work-v1" as const;

export interface EmbeddingWorkTarget {
  provider: string;
  model: string;
  modelRevision: string | null;
  dimensions: number;
  normalization: string;
  inputConstructionVersion: string;
}

export interface EmbeddingWorkIdentity extends EmbeddingWorkTarget {
  identityVersion: typeof EMBEDDING_WORK_IDENTITY_VERSION;
  statementId: string;
}

export interface EmbeddingWorkPayload extends EmbeddingWorkIdentity {
  kind: "embed";
}

/** Missing optional metadata is represented explicitly; never inferred. */
export function embeddingWorkTarget(input: {
  provider: string;
  model: string;
  modelRevision?: string | null;
  dimensions: number;
  normalization?: string | null;
  inputConstructionVersion?: string | null;
}): EmbeddingWorkTarget {
  if (!input.provider || input.provider === "unknown") {
    throw new Error("embedding work provider identity must be an explicit configured provider");
  }
  if (!input.model) throw new Error("embedding work model is required");
  if (!Number.isInteger(input.dimensions) || input.dimensions <= 0) {
    throw new Error("embedding work dimensions must be a positive integer");
  }
  return {
    provider: input.provider,
    model: input.model,
    modelRevision: input.modelRevision ?? null,
    dimensions: input.dimensions,
    normalization: input.normalization ?? "none",
    inputConstructionVersion: input.inputConstructionVersion ?? STATEMENT_EMBEDDING_INPUT_VERSION,
  };
}

export function embeddingWorkIdentity(
  statementId: string,
  target: EmbeddingWorkTarget,
): EmbeddingWorkIdentity {
  if (!statementId) throw new Error("embedding work statementId is required");
  return {
    identityVersion: EMBEDDING_WORK_IDENTITY_VERSION,
    statementId,
    provider: target.provider,
    model: target.model,
    modelRevision: target.modelRevision,
    dimensions: target.dimensions,
    normalization: target.normalization,
    inputConstructionVersion: target.inputConstructionVersion,
  };
}

/** Canonical JSON with fixed key order; independent of input object insertion order. */
export function canonicalEmbeddingWorkIdentity(identity: EmbeddingWorkIdentity): string {
  return JSON.stringify({
    identityVersion: identity.identityVersion,
    statementId: identity.statementId,
    provider: identity.provider,
    model: identity.model,
    modelRevision: identity.modelRevision,
    dimensions: identity.dimensions,
    normalization: identity.normalization,
    inputConstructionVersion: identity.inputConstructionVersion,
  });
}

export function embeddingWorkKey(identity: EmbeddingWorkIdentity): string {
  return `embed:${ids.sha256(canonicalEmbeddingWorkIdentity(identity))}`;
}

export function embeddingWorkPayload(
  statementId: string,
  target: EmbeddingWorkTarget,
): { payload: EmbeddingWorkPayload; key: string; identity: EmbeddingWorkIdentity } {
  const identity = embeddingWorkIdentity(statementId, target);
  return {
    identity,
    key: embeddingWorkKey(identity),
    payload: { kind: "embed", ...identity },
  };
}

export interface LegacyEmbeddingWorkPayload {
  statementIds: string[];
  model: string;
  dimensions: number;
  inputConstructionVersion: string;
}

export function isLegacyEmbeddingWorkPayload(value: unknown): value is LegacyEmbeddingWorkPayload {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return Array.isArray(v.statementIds)
    && typeof v.model === "string"
    && typeof v.dimensions === "number"
    && !("statementId" in v);
}
