import { test } from "node:test";
import assert from "node:assert/strict";
import type { Observation } from "../contracts/schemas.js";
import { compare } from "./compare.js";

const obs = (over: Partial<Observation> = {}): Observation => ({
  id: "obs-a",
  obsKey: "key-a",
  sourceId: "vendor.example",
  attribute: "pricing.amount",
  dimensions: { plan: "team", billingPeriod: "monthly", currency: "USD" },
  value: 4900,
  sourceEffectiveAt: "2026-11-01T00:00:00.000Z",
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

test("comparable equal values", () => {
  assert.deepEqual(compare(obs(), obs({ id: "obs-b" })), { verdict: "comparable", valueEqual: true });
});

test("monthly vs annual is a dimension mismatch and never differenced", () => {
  const outcome = compare(obs(), obs({ dimensions: { plan: "team", billingPeriod: "annual", currency: "USD" } }));
  assert.equal(outcome.verdict, "dimension_mismatch");
  if (outcome.verdict === "dimension_mismatch") assert.ok(outcome.mismatchedKeys.includes("billingPeriod"));
});

test("edition, plan, currency and region mismatches are preserved", () => {
  for (const { key, value } of [
    { key: "edition", value: "cloud" }, { key: "plan", value: "enterprise" },
    { key: "currency", value: "EUR" }, { key: "region", value: "EU" },
  ]) {
    const outcome = compare(obs(), obs({ dimensions: { ...obs().dimensions, [key]: value } }));
    assert.equal(outcome.verdict, "dimension_mismatch", `${key} mismatch`);
    if (outcome.verdict === "dimension_mismatch") assert.ok(outcome.mismatchedKeys.includes(key));
  }
});

test("equivalent dimension spellings remain comparable; distinct values differ", () => {
  const equivalent = obs({ dimensions: { plan: "Team", billingPeriod: "mo", currency: "usd" } });
  assert.deepEqual(compare(obs(), equivalent), { verdict: "comparable", valueEqual: true });
  assert.deepEqual(compare(obs(), obs({ value: 5900 })), { verdict: "comparable", valueEqual: false });
});

test("different normalization versions are reported, never silently compared", () => {
  assert.deepEqual(compare(obs(), obs({ obsNormVersion: 2 })), {
    verdict: "normalization_mismatch", normVersionA: 1, normVersionB: 2,
  });
});

test("structured values compare deterministically", () => {
  const structured: Observation["value"] = {
    kind: "pricing.amount", amountMinor: 4900, currency: "USD", billingPeriod: "monthly", plan: "team",
  };
  assert.deepEqual(compare(obs({ value: structured }), obs({ value: structured, id: "obs-b" })), {
    verdict: "comparable", valueEqual: true,
  });
});
