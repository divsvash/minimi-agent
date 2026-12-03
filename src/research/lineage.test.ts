import { test } from "node:test";
import assert from "node:assert/strict";
import type { Observation } from "../contracts/schemas.js";
import { canSupersede } from "./lineage.js";
import { resolveSourceId, type SourceIdentityConfig } from "./sourceIdentity.js";

const obs = (over: Partial<Observation> = {}): Observation => ({
  id: "o", obsKey: "k", sourceId: "vendor.example", attribute: "pricing.amount",
  dimensions: { plan: "team" }, value: 4900,
  sourceEffectiveAt: "2026-11-01T00:00:00.000Z", sourcePublishedAt: null,
  recordedAt: "2026-11-19T00:00:00.000Z",
  source: { url: "https://vendor.example/pricing", title: "P", publisher: "Vendor", accessedAt: "2026-11-19T00:00:00.000Z" },
  extractionMethod: "selector", extractionConfidence: 0.9, obsNormVersion: 1,
  ...over,
});

test("source identity is explicit, not inferred from a URL alias", () => {
  const config: SourceIdentityConfig = { configuredByHost: { "vendor.example": "vendor-official" } };
  assert.equal(resolveSourceId({ url: "https://vendor.example/pricing" }, config), "vendor-official");
  assert.equal(resolveSourceId({ url: "https://vendor.example/pricing" }), "vendor.example");
  assert.equal(resolveSourceId({ url: "https://redirect.example/x", explicitSourceId: "vendor-official" }, config), "vendor-official");
});

test("same lineage requires a genuine replacement, not just a newer fetch", () => {
  const previous = obs();
  const sameValueNewerFetch = obs({ id: "b", recordedAt: "2026-11-20T00:00:00.000Z" });
  assert.equal(canSupersede({ previous, successor: sameValueNewerFetch }), false);

  const changedNewerEffective = obs({
    id: "c", value: 5900, sourceEffectiveAt: "2026-11-15T00:00:00.000Z",
  });
  assert.equal(canSupersede({ previous, successor: changedNewerEffective }), true);

  const changedOlderEffective = obs({ id: "d", value: 5900, sourceEffectiveAt: "2026-10-01T00:00:00.000Z" });
  assert.equal(canSupersede({ previous, successor: changedOlderEffective }), false);

  const crossLineage = obs({ id: "e", value: 5900, sourceId: "other.example" });
  assert.equal(canSupersede({ previous, successor: crossLineage }), false);

  const deprecated = obs({ id: "f", value: 4900, sourceEffectiveAt: "2026-10-01T00:00:00.000Z" });
  assert.equal(canSupersede({ previous, successor: deprecated, explicitlyDeprecated: true }), true);
});
