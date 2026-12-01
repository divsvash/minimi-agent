import type { EvidenceBundle } from "../contracts/ports.js";
import type { GroundedClaim, Modality, ResolvedEvidence } from "../contracts/schemas.js";

const normalize = (value: string) =>
  value.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

/** Deterministic grounding check: claim words must be present in the cited span. */
export function claimSupportedBySpan(text: string, quote: string): boolean {
  if (!quote.trim()) return false;
  const tokens = normalize(text).split(" ").filter((t) => t.length > 2);
  const haystack = normalize(quote);
  return tokens.length > 0 && tokens.every((token) => haystack.includes(token));
}

export interface ClaimInput {
  text: string;
  modality?: Modality;
  evidenceIds: string[];
}

/**
 * Claim-level citation validation. A valid Evidence ID is necessary but not
 * sufficient: it must belong to a retrieved statement, the span must still
 * match its episode, and the span must actually contain the claim.
 */
export function validateClaims(
  raw: readonly ClaimInput[],
  evidence: readonly ResolvedEvidence[],
  bundle: EvidenceBundle,
): { claims: GroundedClaim[]; uncitedClaims: string[]; citations: string[] } {
  const byId = new Map(evidence.map((e) => [e.evidence.id, e]));
  const statementModality = new Map(bundle.statements.map((s) => [s.id, s.modality]));
  const claims: GroundedClaim[] = [];
  const uncitedClaims: string[] = [];
  const citations: string[] = [];

  for (const claim of raw) {
    const validIds = claim.evidenceIds.filter((id) => {
      const resolved = byId.get(id);
      if (!resolved || !resolved.exact) return false;
      if (!statementModality.has(resolved.statementId)) return false;
      return claimSupportedBySpan(claim.text, resolved.quote);
    });
    if (validIds.length === 0) {
      uncitedClaims.push(claim.text);
      continue;
    }
    // Never let a generated modality override what the retrieved statement says.
    const sourceModality = statementModality.get(byId.get(validIds[0]!)!.statementId);
    claims.push({
      text: claim.text,
      modality: sourceModality ?? claim.modality,
      evidenceIds: validIds,
      supported: true,
    });
    for (const id of validIds) if (!citations.includes(id)) citations.push(id);
  }

  return { claims, uncitedClaims, citations };
}
