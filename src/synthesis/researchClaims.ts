import type { ResearchSynthesisInput } from "../contracts/ports.js";
import type { GroundedClaim } from "../contracts/schemas.js";
import { claimSupportedBySpan } from "./validate.js";

const format = (value: unknown): string => {
  if (value === null || value === undefined) return "unknown";
  if (typeof value !== "object") return String(value);
  const record = value as Record<string, unknown>;
  const parts = [
    record.version ?? record.amountMinor ?? record.value ?? record.number,
    record.currency,
    record.billingPeriod,
    record.plan,
    record.releasedAt,
  ].filter((p) => p !== undefined && p !== null && p !== "");
  return parts.length > 0 ? parts.map(String).join(" ") : JSON.stringify(value);
};

/**
 * Deterministic, conservative claims derived from current research outputs.
 * Every claim cites ids that came from the research run (observation, capture,
 * or the source statement that discovered the entity); nothing is invented.
 */
export function buildResearchClaims(input: ResearchSynthesisInput): {
  claims: GroundedClaim[];
  uncitedClaims: string[];
  citations: string[];
  truncated: boolean;
} {
  const claims: GroundedClaim[] = [];
  const uncitedClaims: string[] = [];
  const citations: string[] = [];

  for (const entry of input.perEntity) {
    const details = [
      `baseline ${format(entry.baselineValue)}`,
      `current ${format(entry.currentValue)}`,
      entry.comparisonVerdict ? `comparison ${entry.comparisonVerdict}` : "",
      entry.reason ?? "",
      ...entry.sources,
    ].filter(Boolean).join(" ");
    const name = entry.entityName ?? entry.entityId;
    const inconclusive = entry.verdict === "insufficient_evidence" || entry.verdict === "no_change_found";
    const text = inconclusive
      ? `${name} ${entry.attribute}: could not establish a change (${entry.verdict})`
      : `${name} ${entry.attribute} ${entry.verdict}${details ? `: ${details}` : ""}`;
    const evidenceText = [
      name,
      entry.entityId,
      entry.attribute.replace(/[._-]+/g, " "),
      entry.verdict,
      inconclusive ? "could not establish a change" : "",
      details,
      ...entry.evidenceIds,
    ].join(" ");
    const evidenceIds = [...new Set(entry.evidenceIds)].filter(Boolean);
    if (evidenceIds.length === 0 || !claimSupportedBySpan(text, evidenceText)) {
      uncitedClaims.push(text);
      continue;
    }
    claims.push({
      text,
      polarity: "positive",
      modality: inconclusive ? "uncertain" : "asserted",
      epistemicStatus: inconclusive ? "model_inferred" : "externally_verified",
      evidenceIds,
      supported: !inconclusive,
    });
    for (const id of evidenceIds) if (!citations.includes(id)) citations.push(id);
  }

  for (const name of input.unresolved) {
    const text = `Unresolved entity mention ${name}`;
    if (!claimSupportedBySpan(text, `unresolved entity mention ${name}`)) continue;
    claims.push({
      text,
      polarity: "positive",
      modality: "uncertain",
      epistemicStatus: "model_inferred",
      evidenceIds: [],
      supported: false,
    });
    uncitedClaims.push(text);
  }

  if (input.coverage?.truncated) {
    uncitedClaims.push(
      `Research coverage incomplete: ${input.coverage.executedCalls} of ${input.coverage.requiredCalls} checks executed`,
    );
  }

  return { claims, uncitedClaims, citations, truncated: Boolean(input.coverage?.truncated) };
}
