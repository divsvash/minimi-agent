import { z } from "zod";
import { ProviderError } from "../core/errors.js";
import type { EvidenceBundle, LLMProvider, Synthesizer } from "../contracts/ports.js";
import { ModalitySchema, type GroundedAnswer, type ResolvedEvidence } from "../contracts/schemas.js";
import { validateClaims } from "./validate.js";

/** Structured synthesis output. Nothing outside this schema reaches the answer. */
export const SynthesisOutputSchema = z.object({
  claims: z.array(z.object({
    text: z.string().min(1),
    modality: ModalitySchema.optional(),
    evidenceIds: z.array(z.string().min(1)),
  })),
});

export interface SynthesizerOptions {
  provider: LLMProvider;
  model?: string;
  maxTokens?: number;
}

/** Provider-injected synthesis. No model is hard-coded or silently faked. */
export class StructuredSynthesizer implements Synthesizer {
  constructor(private readonly options: SynthesizerOptions) {}

  async synthesize(input: {
    question: string;
    bundle: EvidenceBundle;
    evidence: ResolvedEvidence[];
  }): Promise<GroundedAnswer> {
    const { question, bundle, evidence } = input;
    const insufficient = (uncitedClaims: string[] = []): GroundedAnswer => ({
      status: "insufficient_evidence",
      partial: false,
      question,
      claims: [],
      uncitedClaims,
      conflicts: bundle.statements.filter((s) => s.status === "conflicted").map((s) => s.id),
      citations: [],
      insufficientEvidence: true,
    });

    if (evidence.length === 0) return insufficient();

    const prompt = {
      question,
      evidence: evidence.map((e) => ({
        evidenceId: e.evidence.id,
        statementId: e.statementId,
        quote: e.quote,
        episodeId: e.episode.id,
        exact: e.exact,
      })),
    };
    try {
      const response = await this.options.provider.complete({
        messages: [
          {
            role: "system",
            content: "Return JSON only: {\"claims\":[{\"text\",\"evidenceIds\":[...]}]}. Every factual claim MUST cite evidence ids supplied to you. Do not invent citations. Preserve modality.",
          },
          { role: "user", content: JSON.stringify(prompt) },
        ],
        model: this.options.model,
        temperature: 0,
        maxTokens: this.options.maxTokens ?? 800,
      });
      const parsed = SynthesisOutputSchema.safeParse(JSON.parse(response.text));
      if (!parsed.success) return insufficient();

      // Conservative structural/lexical validation only — NOT entailment.
      const validated = validateClaims(parsed.data.claims, evidence, bundle);
      const claims = validated.claims;
      if (claims.length === 0) return insufficient(validated.uncitedClaims);
      return {
        status: validated.uncitedClaims.length > 0 ? "partial" : "answered",
        partial: validated.uncitedClaims.length > 0,
        question,
        claims,
        uncitedClaims: validated.uncitedClaims,
        conflicts: bundle.statements.filter((s) => s.status === "conflicted").map((s) => s.id),
        citations: validated.citations,
        insufficientEvidence: false,
      };
    } catch (err) {
      if (err instanceof ProviderError) return insufficient();
      throw err;
    }
  }
}
