import { ProviderError } from "../core/errors.js";
import type { EmbeddingProvider } from "../contracts/ports.js";

export type EmbeddingProviderKind = "none" | "hosted" | "local";

export interface EmbeddingConfig {
  kind: EmbeddingProviderKind;
  endpoint: string;
  model: string;
  dimensions: number;
  apiKey?: string;
  modelRevision?: string;
  normalization: string;
  inputConstructionVersion: string;
  timeoutMs: number;
}

const positiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
};

/** No model or dimension is inferred. Provider identity and deployment are separate decisions. */
export function embeddingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EmbeddingConfig | null {
  const kind = (env.EMBEDDING_PROVIDER ?? "none").toLowerCase() as EmbeddingProviderKind;
  if (!["none", "hosted", "local"].includes(kind)) {
    throw new Error(`unknown EMBEDDING_PROVIDER: ${kind}`);
  }
  if (kind === "none") return null;
  const model = env.EMBEDDING_MODEL ?? "";
  const dimensions = Number(env.EMBEDDING_DIMENSIONS ?? 0);
  if (!model || !Number.isInteger(dimensions) || dimensions <= 0) {
    throw new Error("EMBEDDING_MODEL and positive integer EMBEDDING_DIMENSIONS are required");
  }
  if (kind === "hosted" && !env.EMBEDDING_API_KEY) {
    throw new Error("EMBEDDING_API_KEY is required for hosted embeddings");
  }
  return {
    kind,
    endpoint: env.EMBEDDING_ENDPOINT
      ?? (kind === "hosted" ? "https://api.openai.com/v1" : "http://localhost:11434"),
    model,
    dimensions,
    ...(env.EMBEDDING_API_KEY ? { apiKey: env.EMBEDDING_API_KEY } : {}),
    ...(env.EMBEDDING_MODEL_REVISION ? { modelRevision: env.EMBEDDING_MODEL_REVISION } : {}),
    normalization: env.EMBEDDING_NORMALIZATION ?? "none",
    inputConstructionVersion: env.EMBEDDING_INPUT_VERSION ?? "statement-v1",
    timeoutMs: positiveInt(env.EMBEDDING_TIMEOUT_MS, 8_000),
  };
}

function metadata(config: EmbeddingConfig, provider: "hosted" | "local") {
  return {
    provider,
    dimensions: config.dimensions,
    normalization: config.normalization,
    inputConstructionVersion: config.inputConstructionVersion,
    ...(config.modelRevision ? { modelRevision: config.modelRevision } : {}),
    available: true,
  };
}

class HostedEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly metadata: NonNullable<EmbeddingProvider["metadata"]>;

  constructor(private readonly config: EmbeddingConfig) {
    this.model = config.model;
    this.metadata = metadata(config, "hosted");
  }

  async embed(texts: string[]): Promise<number[][]> {
    const response = await fetch(`${this.config.endpoint.replace(/\/$/, "")}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.config.apiKey ?? ""}`,
      },
      body: JSON.stringify({
        model: this.model,
        input: texts,
        encoding_format: "float",
        dimensions: this.config.dimensions,
      }),
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });
    if (!response.ok) throw new ProviderError(`hosted embedding provider returned HTTP ${response.status}`, response.status === 429 || response.status >= 500);
    let body: { data?: { index?: number; embedding?: number[] }[] };
    try {
      body = await response.json() as typeof body;
    } catch {
      throw new ProviderError("hosted embedding provider returned an unreadable response body", true);
    }
    const rows = (body.data ?? []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (rows.length !== texts.length) throw new ProviderError("hosted embedding provider returned the wrong number of vectors");
    return rows.map((row) => {
      if (!Array.isArray(row.embedding) || row.embedding.length !== this.config.dimensions) {
        throw new ProviderError("hosted embedding provider returned an incompatible vector");
      }
      return row.embedding;
    });
  }
}

class LocalEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly metadata: NonNullable<EmbeddingProvider["metadata"]>;

  constructor(private readonly config: EmbeddingConfig) {
    this.model = config.model;
    this.metadata = metadata(config, "local");
  }

  async embed(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (const text of texts) {
      const response = await fetch(`${this.config.endpoint.replace(/\/$/, "")}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.model, input: text }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      if (!response.ok) throw new ProviderError(`local embedding provider returned HTTP ${response.status}`);
      const body = await response.json() as { embeddings?: number[][] };
      const vector = body.embeddings?.[0];
      if (!Array.isArray(vector) || vector.length !== this.config.dimensions) {
        throw new ProviderError("local embedding provider returned an incompatible vector");
      }
      out.push(vector);
    }
    return out;
  }
}

/** Returns null when embedding generation is disabled; no fake default is created. */
export function createEmbeddingProvider(config: EmbeddingConfig | null): EmbeddingProvider | null {
  if (!config) return null;
  return config.kind === "hosted"
    ? new HostedEmbeddingProvider(config)
    : new LocalEmbeddingProvider(config);
}
