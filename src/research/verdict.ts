import type { ResearchAttempt, ResearchReason, Verdict } from "../contracts/ports.js";
import type { ComparisonOutcome, Observation } from "../contracts/schemas.js";
import { compare } from "./compare.js";
import { valueHash } from "./normalize.js";

/** Versioned, explicit policy. Authority is never inferred from ranking or confidence. */
export interface FreshnessPolicy {
  version: string;
  freshnessWindowDays: Record<string, number>;
  authoritativeSourceIds: string[];
}

export interface VerdictInput {
  entityResolved: boolean;
  baseline: Observation | null;
  current: Observation | null;
  attempts: readonly ResearchAttempt[];
  now: Date;
  policy: FreshnessPolicy;
  conflicts?: readonly string[];
  /** True when eligible CURRENT sources on the same dimensions disagree. */
  currentConflict?: boolean;
}

export interface VerdictResult {
  verdict: Verdict;
  reason?: ResearchReason;
  comparison?: ComparisonOutcome;
}

const DAY = 24 * 60 * 60 * 1000;

/** Freshness comes ONLY from source-declared dates, never from fetch time. */
export function freshEnough(observation: Observation, attribute: string, policy: FreshnessPolicy, now: Date): boolean {
  const basis = observation.sourceEffectiveAt ?? observation.sourcePublishedAt;
  if (!basis) return false;
  const windowDays = policy.freshnessWindowDays[attribute] ?? 30;
  const age = now.getTime() - new Date(basis).getTime();
  return age >= -DAY && age <= windowDays * DAY;
}

/**
 * Four-rung verdict ladder (architecture §6.4 / ADR-009). Pure and deterministic.
 * A first successful observation without a baseline is NEVER changed or unchanged.
 */
export function decideVerdict(input: VerdictInput): VerdictResult {
  const ok = input.attempts.filter((a) => a.outcome === "ok");

  // Rung 1: the evidence base cannot be established at all.
  if (!input.entityResolved) return { verdict: "insufficient_evidence", reason: "entity_resolution_failed" };
  if (ok.length === 0) return { verdict: "insufficient_evidence", reason: "no_successful_attempt" };
  if (!input.baseline) return { verdict: "insufficient_evidence", reason: "no_baseline" };

  // A baseline exists but there is no current comparable value: rung 4 only.
  if (!input.current) {
    if (ok.some((a) => a.dimsComparable === false)) {
      return { verdict: "no_change_found", reason: "dimension_mismatch", comparison: undefined };
    }
    if (!ok.some((a) => a.relevant !== false)) {
      return { verdict: "no_change_found", reason: "no_relevant_source" };
    }
    if (!ok.some((a) => a.attributeExtracted === true)) {
      return { verdict: "no_change_found", reason: "attribute_not_extracted" };
    }
    return { verdict: "no_change_found", reason: "attribute_not_extracted" };
  }

  const current = input.current;
  const comparison = compare(input.baseline, current);
  if (comparison.verdict === "normalization_mismatch") {
    return { verdict: "no_change_found", reason: "normalization_mismatch", comparison };
  }
  if (comparison.verdict === "dimension_mismatch") {
    return { verdict: "no_change_found", reason: "dimension_mismatch", comparison };
  }
  // Disagreeing current sources cannot support a single conclusion. Both are
  // preserved in the bundle; choosing one by order would be a silent winner.
  if (input.currentConflict) {
    return { verdict: "no_change_found", reason: "conflicting_unresolved", comparison };
  }

  // Authority is a property of the evidence selected for THIS comparison, never
  // of an unrelated successful attempt. The attempt must be linked to the
  // current observation, have extracted the attribute with comparable dims, and
  // agree with the value being evaluated.
  const currentHash = valueHash(current.value);
  const currentAttempts = ok.filter(
    (a) => a.observationId === current.id && a.attributeExtracted === true && a.dimsComparable !== false,
  );
  const authoritative = currentAttempts.some(
    (a) => a.relevant !== false
      && input.policy.authoritativeSourceIds.includes(a.sourceId ?? "")
      && (a.valueHash === undefined || a.valueHash === currentHash),
  );
  const fresh = freshEnough(current, current.attribute, input.policy, input.now);
  const conflicted = (input.conflicts?.length ?? 0) > 0 || ok.some((a) => Boolean(a.conflictWith));

  if (comparison.valueEqual) {
    // Rung 3: every gate must hold, including no unresolved conflict.
    if (authoritative && fresh && !conflicted) return { verdict: "verified_unchanged", comparison };
    if (conflicted) return { verdict: "no_change_found", reason: "conflicting_unresolved", comparison };
    if (!fresh) return { verdict: "no_change_found", reason: "stale_source", comparison };
    return { verdict: "no_change_found", reason: "source_not_authoritative", comparison };
  }

  // Rung 2: changed requires authoritative AND fresh evidence; conflicts stay visible.
  if (authoritative && fresh) return { verdict: "changed", comparison };
  if (!fresh) return { verdict: "no_change_found", reason: "stale_source", comparison };
  return { verdict: "no_change_found", reason: "source_not_authoritative", comparison };
}
