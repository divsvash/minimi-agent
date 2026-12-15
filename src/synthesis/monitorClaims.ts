import type { MonitorEvidenceInput } from "../contracts/ports.js";
import type { GroundedClaim } from "../contracts/schemas.js";
import { claimSupportedBySpan } from "./validate.js";

const established = new Set(["confirmed_change", "verified_unchanged", "baseline_established"]);

/** Deterministic, scoped claims from relevant monitor outcomes. */
export function buildMonitorClaims(input: MonitorEvidenceInput): {
  claims: GroundedClaim[];
  citations: string[];
  partialReasons: string[];
} {
  const claims: GroundedClaim[] = [];
  const citations: string[] = [];
  const partialReasons: string[] = [];
  for (const fact of input.facts) {
    const confirmed = established.has(fact.classification) && fact.certainty === "established";
    const text = `${fact.subjectId} ${fact.attribute}: ${fact.classification}${fact.reason ? ` (${fact.reason})` : ""}`;
    const evidenceText = [
      fact.subjectId, fact.attribute, fact.classification, fact.reason ?? "",
      ...fact.uncertaintyReasons, ...fact.evidenceRefs, ...fact.priorRefs,
    ].join(" ");
    if (!claimSupportedBySpan(text, evidenceText)) continue;
    const evidenceIds = [...new Set([...fact.evidenceRefs, ...fact.priorRefs])];
    claims.push({
      text,
      polarity: "positive",
      modality: confirmed ? "asserted" : "uncertain",
      epistemicStatus: confirmed ? "externally_verified" : "model_inferred",
      evidenceIds,
      supported: confirmed && evidenceIds.length > 0,
    });
    for (const id of evidenceIds) if (!citations.includes(id)) citations.push(id);
    if (!confirmed) partialReasons.push(...fact.uncertaintyReasons, fact.classification);
  }
  return { claims, citations, partialReasons: [...new Set(partialReasons)] };
}
