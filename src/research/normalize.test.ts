import { test } from "node:test";
import assert from "node:assert/strict";
import type { NormalizedValue } from "../contracts/schemas.js";
import {
  canonicalJson, canonicalUrl, dimHash, normalizeBillingPeriod, normalizeCurrency,
  normalizeDimensions, obsKey, toMinorUnits, valueHash,
} from "./normalize.js";

const base = {
  subjectId: "ent:acme",
  attribute: "pricing.amount",
  dimensions: { plan: "Team", billingPeriod: "monthly", currency: "usd" },
  canonicalSourceUrl: "https://acme.example/pricing",
  sourceEffectiveAt: "2026-11-01T00:00:00.000Z",
  sourcePublishedAt: null,
  value: 4900 as NormalizedValue,
};

test("URL canonicalization removes tracking, fragments, default ports and normalizes params", () => {
  assert.equal(
    canonicalUrl("https://ACME.example:443/pricing/?utm_source=x&b=2&a=1#section"),
    "https://acme.example/pricing?a=1&b=2",
  );
  assert.equal(canonicalUrl("https://acme.example/pricing/"), "https://acme.example/pricing");
  assert.equal(canonicalUrl("https://acme.example/"), "https://acme.example/");
});

test("equivalent representations normalize identically, distinct values stay distinct", () => {
  assert.equal(normalizeCurrency("usd"), normalizeCurrency("USD"));
  assert.equal(normalizeBillingPeriod("month"), normalizeBillingPeriod("monthly"));
  assert.equal(normalizeBillingPeriod("annual"), "annual");
  assert.notEqual(normalizeBillingPeriod("monthly"), normalizeBillingPeriod("annual"));
  assert.notEqual(normalizeCurrency("USD"), normalizeCurrency("EUR"));
  assert.deepEqual(normalizeDimensions({ Plan: "Team", currency: "usd" }), { currency: "USD", plan: "team" });
  assert.notEqual(dimHash({ plan: "team" }), dimHash({ plan: "enterprise" }));
});

test("absent source dates hash as empty fields, never as capture time", () => {
  const absent = obsKey(base);
  const stated = obsKey({ ...base, sourcePublishedAt: "2026-11-02T00:00:00.000Z" });
  assert.notEqual(absent, stated);
  assert.equal(absent, obsKey({ ...base }));
});

test("value hashing handles typed structured values deterministically", () => {
  const structured: NormalizedValue = {
    kind: "pricing.amount", amountMinor: 4900, currency: "USD", billingPeriod: "monthly", plan: "team",
  };
  assert.equal(valueHash(structured), valueHash({
    plan: "team", currency: "USD", billingPeriod: "monthly", amountMinor: 4900, kind: "pricing.amount",
  } as NormalizedValue));
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(toMinorUnits("49.00"), 4900);
  assert.equal(toMinorUnits("1,234.5"), 123450);
});

test("obs-norm/1 fuzz: equivalent URL/space variations keep one observation key", () => {
  let seed = 12345;
  const next = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 1000);
  const keys = new Set<string>();
  for (let i = 0; i < 60; i++) {
    const tracking = next() % 2 === 0 ? `&utm_source=s${i}` : "";
    const fragment = next() % 3 === 0 ? `#frag-${i}` : "";
    const trailing = next() % 2 === 0 ? "/" : "";
    const host = next() % 2 === 0 ? "ACME.example" : "acme.example";
    keys.add(obsKey({
      ...base,
      canonicalSourceUrl: `https://${host}:443/pricing${trailing}?b=2&a=1${tracking}${fragment}`,
      dimensions: i % 2 === 0
        ? { plan: "Team", billingPeriod: "monthly", currency: "usd" }
        : { billingPeriod: "month", currency: "USD", plan: "team" },
    }));
  }
  assert.equal(keys.size, 1, "equivalent representations must not fork observation identity");
});
