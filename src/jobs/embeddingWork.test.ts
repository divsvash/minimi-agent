import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canonicalEmbeddingWorkIdentity,
  embeddingWorkIdentity,
  embeddingWorkKey,
  embeddingWorkPayload,
  embeddingWorkTarget,
} from "./embeddingWork.js";

const baseTarget = () => embeddingWorkTarget({
  provider: "local",
  model: "model-a",
  modelRevision: "rev-1",
  dimensions: 384,
  normalization: "none",
  inputConstructionVersion: "statement-v1",
});

test("same Statement + same configuration produces identical key", () => {
  const a = embeddingWorkPayload("st-1", baseTarget());
  const b = embeddingWorkPayload("st-1", baseTarget());
  assert.equal(a.key, b.key);
  assert.deepEqual(a.payload, b.payload);
});

test("different Statement produces different key", () => {
  const a = embeddingWorkPayload("st-1", baseTarget());
  const b = embeddingWorkPayload("st-2", baseTarget());
  assert.notEqual(a.key, b.key);
});

test("different model produces different key", () => {
  const a = embeddingWorkPayload("st-1", baseTarget());
  const b = embeddingWorkPayload("st-1", embeddingWorkTarget({ ...baseTarget(), model: "model-b" }));
  assert.notEqual(a.key, b.key);
});

test("different provider produces different key", () => {
  const a = embeddingWorkPayload("st-1", baseTarget());
  const b = embeddingWorkPayload("st-1", embeddingWorkTarget({ ...baseTarget(), provider: "hosted" }));
  assert.notEqual(a.key, b.key);
});

test("different model revision produces different key", () => {
  const a = embeddingWorkPayload("st-1", baseTarget());
  const b = embeddingWorkPayload("st-1", embeddingWorkTarget({ ...baseTarget(), modelRevision: "rev-2" }));
  assert.notEqual(a.key, b.key);
});

test("different dimensions produce different key", () => {
  const a = embeddingWorkPayload("st-1", baseTarget());
  const b = embeddingWorkPayload("st-1", embeddingWorkTarget({ ...baseTarget(), dimensions: 1536 }));
  assert.notEqual(a.key, b.key);
});

test("different normalization produces different key", () => {
  const a = embeddingWorkPayload("st-1", baseTarget());
  const b = embeddingWorkPayload("st-1", embeddingWorkTarget({ ...baseTarget(), normalization: "l2" }));
  assert.notEqual(a.key, b.key);
});

test("different input-construction version produces different key", () => {
  const a = embeddingWorkPayload("st-1", baseTarget());
  const b = embeddingWorkPayload("st-1", embeddingWorkTarget({ ...baseTarget(), inputConstructionVersion: "statement-v2" }));
  assert.notEqual(a.key, b.key);
});

test("canonical serialization is independent of object property insertion order", () => {
  const target = baseTarget();
  const identity = embeddingWorkIdentity("st-1", target);
  const canonical = canonicalEmbeddingWorkIdentity(identity);
  const reordered = JSON.stringify({
    inputConstructionVersion: identity.inputConstructionVersion,
    modelRevision: identity.modelRevision,
    dimensions: identity.dimensions,
    statementId: identity.statementId,
    identityVersion: identity.identityVersion,
    normalization: identity.normalization,
    provider: identity.provider,
    model: identity.model,
  });
  assert.notEqual(reordered, canonical);
  // The helper produces canonical output regardless of source object construction order.
  const fromDifferentOrder = embeddingWorkIdentity("st-1", embeddingWorkTarget({
    inputConstructionVersion: "statement-v1",
    normalization: "none",
    dimensions: 384,
    modelRevision: "rev-1",
    model: "model-a",
    provider: "local",
  }));
  assert.equal(canonicalEmbeddingWorkIdentity(fromDifferentOrder), canonical);
  assert.equal(embeddingWorkKey(fromDifferentOrder), embeddingWorkKey(identity));
});

test("missing optional metadata is represented explicitly", () => {
  const target = embeddingWorkTarget({
    provider: "hosted",
    model: "model-x",
    dimensions: 1536,
  });
  assert.equal(target.modelRevision, null);
  assert.equal(target.normalization, "none");
  assert.equal(target.inputConstructionVersion, "statement-v1");
});
test("identical logical work requested through extraction and rebuild paths deduplicates", () => {
  // Extraction path (index.ts wiring) builds target from provider metadata/config.
  const extractionWork = embeddingWorkPayload("st-1", embeddingWorkTarget({
    provider: "hosted",
    model: "text-embedding-3-small",
    modelRevision: "2025-01",
    dimensions: 1536,
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  }));
  // Rebuild path builds same target from config/CLI inputs.
  const rebuildWork = embeddingWorkPayload("st-1", embeddingWorkTarget({
    provider: "hosted",
    model: "text-embedding-3-small",
    modelRevision: "2025-01",
    dimensions: 1536,
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  }));
  assert.equal(extractionWork.key, rebuildWork.key);
  assert.deepEqual(extractionWork.payload, rebuildWork.payload);
});
