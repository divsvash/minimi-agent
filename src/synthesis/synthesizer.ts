import { z } from "zod";
import { ProviderError } from "../core/errors.js";
import type { EvidenceBundle, LLMProvider, Synthesizer } from "../contracts/ports.js";
import { ModalitySchema, type GroundedAnswer, type ResolvedEvidence } from "../contracts/schemas.js";
import { buildMonitorClaims } from "./monitorClaims.js";
import { buildResearchClaims } from "./researchClaims.js";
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
    research?: Parameters<Synthesizer["synthesize"]>[0]["research"];
    monitor?: Parameters<Synthesizer["synthesize"]>[0]["monitor"];
  }): Promise<GroundedAnswer> {
    const { question, bundle, evidence, research, monitor } = input;
    const conflicts = bundle.statements.filter((s) => s.status === "conflicted").map((s) => s.id);
    const current = research ? buildResearchClaims(research) : {
      claims: [], uncitedClaims: [], citations: [], truncated: false,
    };
    const monitored = monitor ? buildMonitorClaims(monitor) : {
      claims: [], citations: [], partialReasons: [],
    };
    const insufficient = (extra: string[] = []): GroundedAnswer => ({
      status: "insufficient_evidence",
      partial: false,
      question,
      claims: [],
      uncitedClaims: [...extra, ...current.uncitedClaims],
      conflicts,
      citations: [],
      insufficientEvidence: true,
    });

    let fromMemory: { claims: GroundedAnswer["claims"]; uncitedClaims: string[]; citations: string[] } = {
      claims: [], uncitedClaims: [], citations: [],
    };
    if (evidence.length > 0) {
      const prompt = {
        question,
        evidence: evidence.map((e) => ({
          evidenceId: e.evidence.id,
          statementId: e.statementId,
          quote: e.quote,
          episodeId: e.episode.id,
          exact: e.exact,
        })),
        // Current research is converted into cited claims below; include it here
        // so the language model does not answer from memory alone.
        research: research ?? null,
      };
      try {
        const response = await this.options.provider.complete({
          messages: [
            {
              role: "system",
              content: "Return JSON only: {\"claims\":[{\"text\",\"evidenceIds\":[...]}]}. Cite only historical evidence ids supplied to you. Current research findings are added separately with their own citations. Preserve modality. Phrase each claim using the cited statement's own predicate wording (e.g. 'is priced at', 'is hosted in', 'supports', 'integrates with') and use only words that appear in the cited quote for factual content — do not add dates, numbers, or names that are not in the quote. Mirror the statement's predicate and the quote's exact numbers/names together (e.g. 'Acme CRM is priced at 39 dollars per user per month'). Only claim facts that answer the question; omit supported-but-irrelevant facts.",
            },
            { role: "user", content: JSON.stringify(prompt) },
          ],
          model: this.options.model,
          temperature: 0,
          maxTokens: this.options.maxTokens ?? 800,
        });
        // Malformed model output is an abstention, not a crash: unparseable
        // or schema-invalid synthesis yields zero claims -> insufficient path.
        let parsed: ReturnType<typeof SynthesisOutputSchema.safeParse> | null = null;
        try {
          parsed = SynthesisOutputSchema.safeParse(JSON.parse(response.text));
        } catch {
          parsed = null;
        }
        if (parsed?.success) {
          fromMemory = validateClaims(parsed.data.claims, evidence, bundle);
        }
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
      }
    }

    const seenText = new Set<string>();
    const claims = [...fromMemory.claims, ...current.claims, ...monitored.claims].filter((claim) => {
      if (seenText.has(claim.text)) return false;
      seenText.add(claim.text);
      return true;
    });
    const uncitedClaims = [...fromMemory.uncitedClaims, ...current.uncitedClaims];
    const citations = [...new Set([...fromMemory.citations, ...current.citations, ...monitored.citations])];
    if (claims.length === 0) return insufficient(fromMemory.uncitedClaims);

    const incomplete = uncitedClaims.length > 0
      || current.truncated
      || current.claims.some((claim) => !claim.supported)
      || monitored.partialReasons.length > 0
      || monitored.claims.some((claim) => !claim.supported);
    return {
      status: incomplete ? "partial" : "answered",
      partial: incomplete,
      question,
      claims,
      uncitedClaims,
      conflicts,
      citations,
      insufficientEvidence: false,
    };
  }
}
