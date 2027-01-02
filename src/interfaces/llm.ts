import { ProviderError, ProviderTimeoutError } from "../core/errors.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../contracts/ports.js";

/**
 * Real LLM provider adapter speaking the OpenAI-compatible chat-completions
 * wire format. One adapter covers hosted APIs (OpenAI-compatible endpoints)
 * and local servers exposing the same surface (e.g. Ollama at
 * `http://localhost:11434/v1`). Configuration is explicit: no model is
 * inferred, and a missing key for a non-local endpoint fails fast at startup
 * rather than at first spend.
 */

export type LlmProviderKind = "none" | "openai-compatible" | "ollama";

export interface LlmConfig {
  kind: Exclude<LlmProviderKind, "none">;
  endpoint: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
  /** USD per million tokens; only set when explicitly configured. */
  priceInputPerMTok?: number;
  priceOutputPerMTok?: number;
}

/** USD cost of one completion under the configured prices (0 when unpriced/local). */
export function llmUsageCostUsd(config: LlmConfig, usage: { inputTokens: number; outputTokens: number }): number {
  const input = (usage.inputTokens / 1_000_000) * (config.priceInputPerMTok ?? 0);
  const output = (usage.outputTokens / 1_000_000) * (config.priceOutputPerMTok ?? 0);
  return input + output;
}

const positivePrice = (value: string | undefined): number | undefined => {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};

const positiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
};

const isLocalEndpoint = (endpoint: string): boolean => {
  try {
    const host = new URL(endpoint).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]"
      || host === "host.docker.internal" || host === "gateway.docker.internal"
      || host === "host.containers.internal";
  } catch {
    return false;
  }
};

/** Returns null when no real LLM is configured; callers keep the explicit unconfigured fallback. */
export function llmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const kind = (env.LLM_PROVIDER ?? "none").toLowerCase() as LlmProviderKind;
  if (!["none", "openai-compatible", "ollama"].includes(kind)) {
    throw new Error(`unknown LLM_PROVIDER: ${kind}`);
  }
  if (kind === "none") return null;
  const model = env.LLM_MODEL ?? "";
  if (!model) throw new Error("LLM_MODEL is required when LLM_PROVIDER is set");
  const endpoint = env.LLM_ENDPOINT
    ?? (kind === "ollama" ? "http://localhost:11434/v1" : "https://api.openai.com/v1");
  const apiKey = env.LLM_API_KEY ?? "";
  if (!apiKey && !isLocalEndpoint(endpoint)) {
    throw new Error("LLM_API_KEY is required for non-local LLM endpoints");
  }
  const priceInputPerMTok = positivePrice(env.LLM_PRICE_INPUT_PER_MTOK);
  const priceOutputPerMTok = positivePrice(env.LLM_PRICE_OUTPUT_PER_MTOK);
  return {
    kind,
    endpoint: endpoint.replace(/\/+$/, ""),
    model,
    ...(apiKey ? { apiKey } : {}),
    timeoutMs: positiveInt(env.LLM_TIMEOUT_MS, 120_000),
    ...(priceInputPerMTok !== undefined ? { priceInputPerMTok } : {}),
    ...(priceOutputPerMTok !== undefined ? { priceOutputPerMTok } : {}),
  };
}

class OpenAiCompatibleLlmProvider implements LLMProvider {
  constructor(private readonly config: LlmConfig) {}

  async complete(request: LLMRequest): Promise<LLMResponse> {
    let response: Response;
    try {
      response = await fetch(`${this.config.endpoint}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: request.model ?? this.config.model,
          messages: request.messages,
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new ProviderTimeoutError(`LLM provider timed out after ${this.config.timeoutMs}ms`);
      }
      throw new ProviderError(
        `LLM provider unreachable: ${err instanceof Error ? err.message : String(err)}`,
        true,
      );
    }
    if (!response.ok) {
      throw new ProviderError(
        `LLM provider returned HTTP ${response.status}`,
        response.status === 429 || response.status >= 500,
      );
    }
    let body: {
      model?: string;
      choices?: { message?: { content?: string | { type: string; text?: string }[] }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try {
      body = await response.json() as typeof body;
    } catch {
      throw new ProviderError("LLM provider returned an unreadable response body", true);
    }
    const choice = body.choices?.[0];
    const content = choice?.message?.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
        : "";
    if (!choice || text.trim() === "") {
      throw new ProviderError("LLM provider returned no message content", true);
    }
    return {
      text,
      model: body.model ?? this.config.model,
      usage: {
        inputTokens: body.usage?.prompt_tokens ?? 0,
        outputTokens: body.usage?.completion_tokens ?? 0,
      },
      ...(choice.finish_reason ? { finishReason: choice.finish_reason } : {}),
    };
  }
}

/** Returns null when no real LLM is configured; no fake default is created. */
export function createLLMProvider(config: LlmConfig | null): LLMProvider | null {
  if (!config) return null;
  return new OpenAiCompatibleLlmProvider(config);
}
