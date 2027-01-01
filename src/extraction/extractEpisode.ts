import { systemClock, type Clock } from "../core/clock.js";
import { ProviderError, ProviderTimeoutError, ValidationError } from "../core/errors.js";
import { ExtractResultSchema, type CandidateStatement, type Episode } from "../contracts/schemas.js";
import type { LLMProvider, LLMRequest, LLMResponse, StatementWrite } from "../contracts/ports.js";
import {
  EXTRACTION_PROMPT_HASH, EXTRACTION_PROMPT_VERSION, buildExtractionMessages,
} from "./prompt.js";
import {
  EXTRACTION_SCHEMA_VERSION, validateCandidates, type RejectedCandidate,
} from "./validate.js";

export interface ExtractionServiceOptions {
  provider: LLMProvider;
  /** Optional configured model id; the response's model id is what gets recorded. */
  model?: string;
  /** Per-provider-call deadline. 0 disables the local deadline (tests only). */
  timeoutMs?: number;
  /** Retryable provider failures are retried this many times in total. */
  maxProviderAttempts?: number;
  /**
   * Bounded repair rounds for validation failures (parse/schema/validator):
   * the rejection errors are fed back to the model once per round and the
   * corrected output goes through the SAME parser and validator — repairs
   * can never bypass validation or weaken all-or-nothing persistence.
   * Default 1; 0 disables repair.
   */
  maxRepairAttempts?: number;
  clock?: Clock;
}

export interface ExtractionResult {
  episodeId: string;
  extractionModel: string;
  extractionPromptHash: string;
  extractionVersion: string;
  accepted: StatementWrite[];
  /** Source candidates behind `accepted`, index-aligned with it. */
  acceptedCandidates: CandidateStatement[];
  rejected: RejectedCandidate[];
  duplicateCandidates: number;
  providerCalls: number;
}

/**
 * A ValidationError whose message carries the structured issues. Job `lastError`
 * stores only `message`, so the details must be inside it for a dead job to remain
 * inspectable (Slice 3: "record structured validation details in the job error state").
 */
function validationError(message: string, issues: unknown): ValidationError {
  let detail: string;
  try {
    detail = JSON.stringify(issues);
  } catch {
    detail = String(issues);
  }
  return new ValidationError(`${message}: ${detail}`, issues);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProviderTimeoutError(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline < 0) return trimmed;
  const body = trimmed.slice(firstNewline + 1);
  const end = body.lastIndexOf("```");
  return (end >= 0 ? body.slice(0, end) : body).trim();
}

export function parseExtractionResponse(text: string): ReturnType<typeof ExtractResultSchema.parse> {
  let raw: unknown;
  try {
    raw = JSON.parse(stripCodeFence(text));
  } catch (err) {
    throw validationError("extraction response is not valid JSON", {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  const parsed = ExtractResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw validationError("extraction response failed schema validation", parsed.error.issues);
  }
  return parsed.data;
}

export class ExtractionService {
  private readonly provider: LLMProvider;
  private readonly model?: string;
  private readonly timeoutMs: number;
  private readonly maxProviderAttempts: number;
  private readonly maxRepairAttempts: number;
  private readonly clock: Clock;

  constructor(options: ExtractionServiceOptions) {
    this.provider = options.provider;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxProviderAttempts = Math.max(1, options.maxProviderAttempts ?? 2);
    this.maxRepairAttempts = Math.max(0, options.maxRepairAttempts ?? 1);
    this.clock = options.clock ?? systemClock;
  }

  private async complete(
    messages: LLMRequest["messages"],
  ): Promise<{ response: LLMResponse; attempts: number }> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxProviderAttempts; attempt++) {
      try {
        const response = await withTimeout(
          this.provider.complete({
            messages,
            model: this.model,
            temperature: 0,
            maxTokens: 2000,
          }),
          this.timeoutMs,
          "extraction provider call",
        );
        return { response, attempts: attempt };
      } catch (err) {
        lastError = err;
        const retryable = err instanceof ProviderError && err.retryable;
        if (!retryable || attempt >= this.maxProviderAttempts) throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new ProviderError("extraction provider failed");
  }

  async extractEpisode(episode: Episode): Promise<ExtractionResult> {
    const recordedAt = this.clock.now().toISOString();
    const baseMessages: LLMRequest["messages"] = buildExtractionMessages(episode);
    let messages: LLMRequest["messages"] = baseMessages;
    let providerCalls = 0;
    for (let repair = 0; ; repair++) {
      const { response, attempts } = await this.complete(messages);
      providerCalls += attempts;
      try {
        const parsed = parseExtractionResponse(response.text);
        const extractionVersion = `${response.model}|${EXTRACTION_PROMPT_VERSION}|${EXTRACTION_PROMPT_HASH}|${EXTRACTION_SCHEMA_VERSION}`;
        const mapped = validateCandidates({
          episode,
          candidates: parsed.candidates,
          extractionModel: response.model,
          extractionPromptHash: EXTRACTION_PROMPT_HASH,
          extractionVersion,
          recordedAt,
        });

        // All-or-nothing per episode: a single malformed candidate fails the whole
        // extraction so that no partial set of statements is ever persisted. The job
        // retries and then dead-letters with these details in `lastError`.
        if (mapped.rejected.length > 0) {
          const issues = mapped.rejected.map((r) => ({ index: r.index, errors: r.errors }));
          throw validationError(
            `extraction rejected: ${mapped.rejected.length} of ${mapped.accepted.length + mapped.rejected.length} candidate(s) failed validation; no statements will be persisted`,
            issues,
          );
        }

        return {
          episodeId: episode.id,
          extractionModel: response.model,
          extractionPromptHash: EXTRACTION_PROMPT_HASH,
          extractionVersion,
          accepted: mapped.accepted,
          acceptedCandidates: mapped.acceptedCandidates,
          rejected: mapped.rejected,
          duplicateCandidates: mapped.duplicateCandidates,
          providerCalls,
        };
      } catch (err) {
        // Bounded targeted repair: validation failures (bad JSON, schema,
        // exact-span/temporal/coherence rejections) are fed back verbatim and
        // the corrected output must pass the identical parser + validator.
        // Provider failures are handled by complete()'s retry policy above.
        if (!(err instanceof ValidationError) || repair >= this.maxRepairAttempts) throw err;
        messages = [
          ...baseMessages,
          { role: "assistant" as const, content: response.text },
          {
            role: "user" as const,
            content: `Your previous output was rejected by validation and nothing was persisted. Errors:\n${err.message}\nReturn ONLY corrected JSON {"candidates":[...]} fixing every listed error. Quotes must be copied exactly from the episode text; predicates must come from the allowed vocabulary.`,
          },
        ];
      }
    }
  }
}
