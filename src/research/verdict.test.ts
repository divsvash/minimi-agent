import { test } from "node:test";
import assert from "node:assert/strict";
import type { ResearchAttempt } from "../contracts/ports.js";
import type { Observation } from "../contracts/schemas.js";
import { valueHash } from "./normalize.js";
import {
  decideVerdict, freshEnough, type FreshnessPolicy, type VerdictInput, type VerdictResult,
} from "./verdict.js";

const NOW = new Date("2026-11-20T00:00:00.000Z");
const POLICY: FreshnessPolicy = {
  version: "policy/1",
  freshnessWindowDays: { "pricing.amount": 30 },
  authoritativeSourceIds: ["vendor.example"],
};

const obs = (over: Partial<Observation> = {}): Observation => ({
  id: "obs-a",
  obsKey: "key-a",
  sourceId: "vendor.example",
  attribute: "pricing.amount",
  dimensions: { plan: "team", billingPeriod: "monthly", currency: "USD" },
  value: 4900,
  sourceEffectiveAt: "2026-11-15T00:00:00.000Z",
  sourcePublishedAt: null,
  recordedAt: "2026-11-19T00:00:00.000Z",
  source: {
    url: "https://vendor.example/pricing", title: "Pricing", publisher: "Vendor",
    publishedAt: null, accessedAt: "2026-11-19T00:00:00.000Z",
  },
  extractionMethod: "selector",
  extractionConfidence: 0.9,
  obsNormVersion: 1,
  ...over,
});

const ok: ResearchAttempt = {
  outcome: "ok", url: "https://vendor.example/pricing", sourceId: "vendor.example",
  relevant: true, accessible: true, attributeExtracted: true, dimsComparable: true,
  observationId: "current", captureId: "cap-1", valueHash: valueHash(4900),
  value: 4900, sourceEffectiveAt: "2026-11-15T00:00:00.000Z", authoritative: true, fresh: true,
};

const okFor = (value: string | number | boolean, observationId = "current"): ResearchAttempt => ({
  ...ok, value, valueHash: valueHash(value), observationId,
});

const input = (over: Partial<VerdictInput> = {}): VerdictInput => ({
  entityResolved: true,
  baseline: obs({ id: "baseline" }),
  current: obs({ id: "current" }),
  attempts: [ok],
  now: NOW,
  policy: POLICY,
  ...over,
});

const verdict = (over: Partial<VerdictInput> = {}): VerdictResult => decideVerdict(input(over));

test("genuine price increase and decrease are changed", () => {
  assert.equal(verdict({ current: obs({ id: "current", value: 5900 }), attempts: [okFor(5900)] }).verdict, "changed");
  assert.equal(verdict({ current: obs({ id: "current", value: 3900 }), attempts: [okFor(3900)] }).verdict, "changed");
});

test("fresh authoritative equal values are verified_unchanged", () => {
  assert.equal(verdict().verdict, "verified_unchanged");
});

test("no baseline is insufficient_evidence with reason no_baseline", () => {
  const result = verdict({ baseline: null });
  assert.equal(result.verdict, "insufficient_evidence");
  assert.equal(result.reason, "no_baseline");
});

test("unresolvable entity and zero successful attempts are insufficient_evidence", () => {
  const unresolved = verdict({ entityResolved: false });
  assert.equal(unresolved.verdict, "insufficient_evidence");
  assert.equal(unresolved.reason, "entity_resolution_failed");
  for (const outcome of ["timeout", "http_error", "blocked", "parse_error"] as const) {
    const result = verdict({ attempts: [{ ...ok, outcome }] });
    assert.equal(result.verdict, "insufficient_evidence");
    assert.equal(result.reason, "no_successful_attempt");
  }
});

test("dimension mismatches are no_change_found and never changed or unchanged", () => {
  const cases = [
    { plan: "team", billingPeriod: "annual", currency: "USD" },
    { plan: "enterprise", billingPeriod: "monthly", currency: "USD" },
    { plan: "team", billingPeriod: "monthly", currency: "EUR" },
  ];
  for (const dimensions of cases) {
    const result = verdict({ current: obs({ dimensions, value: 5900 }) });
    assert.equal(result.verdict, "no_change_found");
    assert.equal(result.reason, "dimension_mismatch");
    assert.equal(result.comparison?.verdict, "dimension_mismatch");
  }
});

test("different normalization versions report normalization_mismatch", () => {
  const result = verdict({ current: obs({ obsNormVersion: 2 }) });
  assert.equal(result.verdict, "no_change_found");
  assert.equal(result.reason, "normalization_mismatch");
});

test("stale and non-authoritative sources cannot authorize a verdict", () => {
  const stale = verdict({ current: obs({ sourceEffectiveAt: "2026-09-01T00:00:00.000Z" }) });
  assert.equal(stale.verdict, "no_change_found");
  assert.equal(stale.reason, "stale_source");
  const nonAuthoritative = verdict({ attempts: [{ ...ok, sourceId: "other.example" }] });
  assert.equal(nonAuthoritative.verdict, "no_change_found");
  assert.equal(nonAuthoritative.reason, "source_not_authoritative");
});

test("missing source date is not fresh even with a recent fetch", () => {
  const missing = verdict({ current: obs({ sourceEffectiveAt: null, sourcePublishedAt: null }) });
  assert.equal(missing.reason, "stale_source");
  assert.equal(freshEnough(obs({ sourceEffectiveAt: null, sourcePublishedAt: null }), "pricing.amount", POLICY, NOW), false);
});

test("a recent fetch does not override an older source-effective date", () => {
  const oldSource = obs({
    sourceEffectiveAt: "2026-10-01T00:00:00.000Z",
    recordedAt: "2026-11-20T00:00:00.000Z",
  });
  assert.equal(freshEnough(oldSource, "pricing.amount", POLICY, NOW), false);
});

test("no relevant source and attribute extraction failure are honest", () => {
  const irrelevant = verdict({
    current: null,
    attempts: [{ ...ok, relevant: false, attributeExtracted: false, value: undefined }],
  });
  assert.equal(irrelevant.verdict, "no_change_found");
  assert.equal(irrelevant.reason, "no_relevant_source");
  const missingAttribute = verdict({
    current: null,
    attempts: [{ ...ok, attributeExtracted: false, value: undefined }],
  });
  assert.equal(missingAttribute.reason, "attribute_not_extracted");
});

test("conflicting evidence is never verified_unchanged", () => {
  const equal = verdict({ conflicts: ["obs-x"] });
  assert.equal(equal.verdict, "no_change_found");
  assert.equal(equal.reason, "conflicting_unresolved");
  const different = verdict({
    current: obs({ id: "current", value: 5900 }),
    conflicts: ["obs-x"],
    attempts: [okFor(5900), { ...okFor(5900), conflictWith: "obs-x" }],
  });
  assert.equal(different.verdict, "changed", "a genuine change stands while conflicts are shown");
});

test("multiple agreeing and disagreeing authoritative sources", () => {
  const agreeing = verdict({ attempts: [ok, { ...ok, sourceId: "vendor.example", value: 4900 }] });
  assert.equal(agreeing.verdict, "verified_unchanged");
  const disagreeing = verdict({
    attempts: [ok, { ...ok, sourceId: "vendor.example", value: 5900, conflictWith: "obs-b" }],
  });
  assert.notEqual(disagreeing.verdict, "verified_unchanged");
});

test("a first successful observation never becomes changed or verified_unchanged", () => {
  const result = verdict({ baseline: null, current: obs({ value: 5900 }) });
  assert.equal(result.verdict, "insufficient_evidence");
  assert.equal(result.reason, "no_baseline");
});

test("authority from an unrelated attempt cannot authorize a different observation", () => {
  const unrelatedAuthoritative = { ...ok, observationId: "other-observation", valueHash: valueHash(5900) };
  const nonAuthoritativeCurrent = {
    ...ok, sourceId: "other.example", authoritative: false, observationId: "current", valueHash: valueHash(4900),
  };
  const result = verdict({ attempts: [unrelatedAuthoritative, nonAuthoritativeCurrent] });
  assert.equal(result.verdict, "no_change_found");
  assert.equal(result.reason, "source_not_authoritative");
});

test("duplicate replay of the same verdict input is idempotent", () => {
  assert.deepEqual(verdict(), verdict());
});

test("a supersession chain compares the predecessor against its successor", () => {
  const baseline = obs({ id: "old", value: 4900, sourceEffectiveAt: "2026-11-01T00:00:00.000Z" });
  const current = obs({ id: "new", value: 5900, sourceEffectiveAt: "2026-11-15T00:00:00.000Z" });
  assert.equal(verdict({ baseline, current, attempts: [okFor(5900, "new")] }).verdict, "changed");
  assert.equal(
    verdict({
      baseline,
      current: obs({ ...current, value: 4900 }),
      attempts: [okFor(4900, "new")],
    }).verdict,
    "verified_unchanged",
  );
});
