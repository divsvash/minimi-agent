import type { ComparisonOutcome, Observation } from "../contracts/schemas.js";
import { canonicalJson, normalizeDimensionValue, normalizeDimensions } from "./normalize.js";

/**
 * Deterministic, provider- and LLM-independent comparison. It never converts
 * currencies, infers missing dimensions, or averages disagreeing values.
 */
export function compare(a: Observation, b: Observation): ComparisonOutcome {
  if (a.obsNormVersion !== b.obsNormVersion) {
    return {
      verdict: "normalization_mismatch",
      normVersionA: a.obsNormVersion,
      normVersionB: b.obsNormVersion,
    };
  }
  const leftDims = normalizeDimensions(a.dimensions);
  const rightDims = normalizeDimensions(b.dimensions);
  const mismatchedKeys: string[] = [];
  if (a.attribute !== b.attribute) mismatchedKeys.push("attribute");
  for (const key of new Set([...Object.keys(leftDims), ...Object.keys(rightDims)])) {
    const left = leftDims[key];
    const right = rightDims[key];
    if (left === undefined && right === undefined) continue;
    const normalizedLeft = left === undefined ? undefined : normalizeDimensionValue(key, left);
    const normalizedRight = right === undefined ? undefined : normalizeDimensionValue(key, right);
    if (normalizedLeft !== normalizedRight) {
      const display = key === "billingperiod" ? "billingPeriod"
        : key === "billingunit" ? "billingUnit" : key;
      if (!mismatchedKeys.includes(display)) mismatchedKeys.push(display);
    }
  }
  if (mismatchedKeys.length > 0) {
    return { verdict: "dimension_mismatch", mismatchedKeys: mismatchedKeys.sort() };
  }
  return { verdict: "comparable", valueEqual: canonicalJson(a.value) === canonicalJson(b.value) };
}
