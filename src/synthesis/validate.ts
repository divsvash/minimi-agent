import type { EvidenceBundle } from "../contracts/ports.js";
import type {
  GroundedClaim, Modality, Polarity, ResolvedEvidence, Statement,
} from "../contracts/schemas.js";

const normalize = (value: string) =>
  value.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

const NEGATION = /\b(?:not|no|never|none|without|avoid|reject(?:ed|s)?|don't|doesn't|didn't|shouldn't|cannot|can't|mustn't|won't|wouldn't)\b/i;
const DECIDED_CUE = /\b(?:decided|selected|chose|accepted|agreed|settled)\b/i;
const NONCOMMITTAL_CUE = /\b(?:might|maybe|perhaps|if|would|could|proposed|proposal|considered|asked|question)\b/i;
const NEGATION_TOKENS = new Set(["not", "never", "none", "without", "avoid", "rejected"]);

/**
 * CONSERVATIVE STRUCTURAL/LEXICAL BOUNDARY — not natural-language entailment.
 * This rejects obvious reversals (negation, quantifier scope, modality,
 * predicate mismatch, conflicts) but cannot prove that a quote logically
 * entails a claim. Claims that pass are still only as trustworthy as this
 * boundary; do not describe them as semantically entailed.
 */

/** Preliminary lexical check only — never sufficient on its own. */
export function claimSupportedBySpan(text: string, quote: string): boolean {
  if (!quote.trim()) return false;
  const tokens = normalize(text).split(" ").filter((t) => t.length > 2);
  const haystack = normalize(quote);
  return tokens.length > 0 && tokens.every((token) => haystack.includes(token));
}

const claimPolarity = (text: string): Polarity => (NEGATION.test(text) ? "negative" : "positive");

const claimModalityHint = (text: string): "decided" | "noncommittal" | null => {
  if (DECIDED_CUE.test(text)) return "decided";
  if (NONCOMMITTAL_CUE.test(text)) return "noncommittal";
  return null;
};

/**
 * Coarse quantifier/scope signature. "Not all" and "all" are different scopes
 * even though their lexical tokens largely overlap.
 */
export function quantifiers(text: string): string[] {
  const norm = normalize(text);
  const found = new Set<string>();
  if (/\bnot\s+(?:all|every|each)\b/.test(norm)) found.add("not_all");
  else if (/\b(?:all|every|each)\b/.test(norm)) found.add("all");
  if (/\b(?:none|no)\b/.test(norm)) found.add("none");
  if (/\b(?:some|many|few)\b/.test(norm)) found.add("some");
  if (/\bmost\b/.test(norm)) found.add("most");
  return [...found].sort();
}

export function quantifiersAgree(claim: string, quote: string): boolean {
  const a = quantifiers(claim);
  const b = quantifiers(quote);
  return a.length === b.length && a.every((q, i) => q === b[i]);
}

const predicateTokens = (statement: Statement): string[] =>
  statement.predicate
    .split(/[_\s-]+/)
    .map((token) => normalize(token))
    .filter((token) => token.length > 2 && !NEGATION_TOKENS.has(token));

const signature = (statement: Statement): string =>
  [
    normalize(statement.predicate),
    statement.polarity,
    statement.modality,
    normalize(String(statement.objectValue ?? statement.objectId ?? "")),
  ].join("|");

/**
 * Structural/lexical support check. A claim is accepted only when the cited
 * statement's predicate, polarity, modality, quantifier scope and conflict
 * state agree. This is a conservative filter, not semantic entailment: when
 * support cannot be established the claim is rejected.
 */
function supported(claimText: string, resolved: ResolvedEvidence, statement: Statement): boolean {
  if (statement.status === "conflicted") return false;
  if (claimPolarity(claimText) !== statement.polarity) return false;

  const hint = claimModalityHint(claimText);
  if (hint === "decided" && statement.modality !== "decided") return false;
  if (hint === "noncommittal" && statement.modality === "decided") return false;

  if (!claimSupportedBySpan(claimText, resolved.quote)) return false;
  // A scope/quantifier reversal is unsupported even when the words overlap.
  if (!quantifiersAgree(claimText, resolved.quote)) return false;
  const claimNorm = normalize(claimText);
  const tokens = predicateTokens(statement);
  return tokens.length === 0 || tokens.every((token) => claimNorm.includes(token));
}

export interface ClaimInput {
  text: string;
  modality?: Modality;
  evidenceIds: string[];
}

/**
 * Claim-level citation validation. Evidence IDs are necessary but never
 * sufficient: each citation must belong to a retrieved statement whose
 * semantics authorise the claim, and all citations for a claim must agree.
 */
export function validateClaims(
  raw: readonly ClaimInput[],
  evidence: readonly ResolvedEvidence[],
  bundle: EvidenceBundle,
): { claims: GroundedClaim[]; uncitedClaims: string[]; citations: string[] } {
  const byId = new Map(evidence.map((e) => [e.evidence.id, e]));
  const statements = new Map(bundle.statements.map((s) => [s.id, s]));
  const claims: GroundedClaim[] = [];
  const uncitedClaims: string[] = [];
  const citations: string[] = [];

  for (const claim of raw) {
    const valid = claim.evidenceIds.flatMap((id) => {
      const resolved = byId.get(id);
      const statement = resolved ? statements.get(resolved.statementId) : undefined;
      if (!resolved || !statement || !resolved.exact) return [];
      return supported(claim.text, resolved, statement) ? [{ id, statement }] : [];
    });

    // A claim combining facts from unrelated statements is not a supported fact.
    if (valid.length === 0 || new Set(valid.map((v) => signature(v.statement))).size > 1) {
      uncitedClaims.push(claim.text);
      continue;
    }

    const source = valid[0]!.statement;
    claims.push({
      text: claim.text,
      polarity: source.polarity,
      modality: source.modality,
      epistemicStatus: source.epistemicStatus,
      evidenceIds: valid.map((v) => v.id),
      supported: true,
    });
    for (const { id } of valid) if (!citations.includes(id)) citations.push(id);
  }

  return { claims, uncitedClaims, citations };
}
