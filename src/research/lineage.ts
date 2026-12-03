import type { Observation } from "../contracts/schemas.js";

export interface SupersessionRequest {
  previous: Observation;
  successor: Observation;
  /** Explicit withdrawal/deprecation permits supersession even without a newer date. */
  explicitlyDeprecated?: boolean;
}

/**
 * ADR-005: same-lineage genuine replacement only. A newer fetch alone is NOT a
 * newer fact. Cross-lineage disagreement is a conflict, never a supersession.
 */
export function canSupersede(request: SupersessionRequest): boolean {
  const { previous, successor } = request;
  if (previous.sourceId !== successor.sourceId) return false;
  if (previous.attribute !== successor.attribute) return false;

  const previousEffective = previous.sourceEffectiveAt ? Date.parse(previous.sourceEffectiveAt) : null;
  const successorEffective = successor.sourceEffectiveAt ? Date.parse(successor.sourceEffectiveAt) : null;
  const notOlder = successorEffective !== null
    && (previousEffective === null || successorEffective >= previousEffective);
  if (!notOlder && !request.explicitlyDeprecated) return false;

  const sameValue = JSON.stringify(previous.value) === JSON.stringify(successor.value);
  return !sameValue || Boolean(request.explicitlyDeprecated);
}
