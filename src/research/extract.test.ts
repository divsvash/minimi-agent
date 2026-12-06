import { test } from "node:test";
import assert from "node:assert/strict";
import { ValidationError } from "../core/errors.js";
import type { LLMProvider } from "../contracts/ports.js";
import {
  SchemaAttributeExtractor, SUPPORTED_EXTRACTION_DOMAINS,
} from "./extract.js";

const extractor = new SchemaAttributeExtractor();
const dims = { plan: "team", billingPeriod: "monthly", currency: "USD" };

const ld = (json: unknown) => `<html><script type="application/ld+json">${JSON.stringify(json)}</script></html>`;

test("supported domains are stated explicitly", () => {
  assert.deepEqual(Object.keys(SUPPORTED_EXTRACTION_DOMAINS).sort(), [
    "feature.availability", "hosting.cost", "pricing.amount", "software.version",
  ]);
});

test("pricing extraction keeps exact price, currency and billing period", async () => {
  const result = await extractor.extract({
    attribute: "pricing.amount",
    text: ld({ "@type": "Product", offers: { price: "49.00", priceCurrency: "USD", billingDuration: "month", name: "Team" } }),
    url: "https://vendor.example/pricing", dimensions: dims,
  });
  assert.deepEqual(result.value, {
    kind: "pricing.amount", amountMinor: 4900, currency: "USD", billingPeriod: "monthly", plan: "Team",
  });
  assert.equal(result.method, "api");
});

test("software version extraction preserves release date and explicit features", async () => {
  const result = await extractor.extract({
    attribute: "software.version",
    text: ld({
      "@type": "SoftwareApplication", softwareVersion: "2.4.0",
      datePublished: "2026-11-12T00:00:00.000Z", featureList: ["audit log", "sso"],
    }),
    url: "https://vendor.example/releases", dimensions: {},
  });
  assert.deepEqual(result.value, {
    kind: "software.version", version: "2.4.0", releasedAt: "2026-11-12T00:00:00.000Z",
    features: ["audit log", "sso"],
  });
});

test("hosting cost extraction requires explicit provider, plan, currency and unit", async () => {
  const result = await extractor.extract({
    attribute: "hosting.cost",
    text: ld({
      "@type": "Offer", price: "120.00", priceCurrency: "USD", provider: "Acme Cloud",
      instance: "standard-2", billingDuration: "monthly", cpu: "2 vCPU",
      memorySizeGb: 8, storageGb: 100, region: "us-east-1",
    }),
    url: "https://vendor.example/hosting", dimensions: {},
  });
  assert.deepEqual(result.value, {
    kind: "hosting.cost", amountMinor: 12000, currency: "USD",
    billingUnit: "monthly", provider: "Acme Cloud", plan: "standard-2",
    cpu: "2 vCPU", ramGb: 8, storageGb: 100, region: "us-east-1",
  });
  await assert.rejects(
    () => extractor.extract({
      attribute: "hosting.cost",
      text: ld({ price: "120.00", priceCurrency: "USD" }),
      url: "https://vendor.example/hosting", dimensions: {},
    }),
    ValidationError,
    "no provider/plan/billing unit means no typed observation",
  );
});

test("feature availability extraction preserves explicit availability and qualifications", async () => {
  const result = await extractor.extract({
    attribute: "feature.availability",
    text: ld({
      feature: "SSO", plan: "enterprise", available: true,
      qualifications: ["SAML only"],
    }),
    url: "https://vendor.example/features", dimensions: {},
  });
  assert.deepEqual(result.value, {
    kind: "feature.availability", feature: "SSO", plan: "enterprise",
    available: true, qualifications: ["SAML only"],
  });
});

test("unsupported domains and LLM-only structured domains fail explicitly", async () => {
  await assert.rejects(
    () => extractor.extract({ attribute: "anything", text: "x", url: "https://v.example", dimensions: {} }),
    (err: unknown) => err instanceof ValidationError && err.message.includes("unsupported attribute"),
  );
  const llm: LLMProvider = {
    complete: async () => ({ text: JSON.stringify({ value: "1.0", confidence: 0.8 }), model: "fake", usage: { inputTokens: 1, outputTokens: 1 } }),
  };
  const withLlm = new SchemaAttributeExtractor({ llm });
  await assert.rejects(
    () => withLlm.extract({
      attribute: "hosting.cost", text: "plain text", url: "https://v.example", dimensions: {},
    }),
    (err: unknown) => err instanceof ValidationError && err.message.includes("structured markup required"),
  );
  const scalar = await withLlm.extract({
    attribute: "software.version", text: "plain text", url: "https://v.example", dimensions: {},
  });
  assert.equal(scalar.method, "structured_llm");
  assert.deepEqual(scalar.value, {
    kind: "software.version", version: "1.0", releasedAt: null, features: [],
  });
});
