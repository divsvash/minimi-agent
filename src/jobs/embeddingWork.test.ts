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
test("missing provider identity cannot produce a valid canonical work key", () => {
  assert.throws(() => embeddingWorkTarget({
    provider: "",
    model: "model-a",
    dimensions: 2,
  }), /explicit configured provider/);
  assert.throws(() => embeddingWorkTarget({
    provider: "unknown",
    model: "model-a",
    dimensions: 2,
  }), /explicit configured provider/);
});

test("two distinct provider configurations produce different rebuild enqueue keys", async () => {
  const { InMemoryLifecycleStore } = await import("../fakes/memoryLifecycleStore.js");
  const { InMemoryStatementStore } = await import("../fakes/memoryStatementStore.js");
  const { rebuildVectorIndexes } = await import("../memory/rebuildIndexes.js");
  const write = {
    statement: { id: "st-missing", subjectId: "ent:acme", predicate: "supports", objectKind: "literal" as const, objectValue: "x", polarity: "positive" as const, modality: "asserted" as const, assertedBy: "user" as const, epistemicStatus: "user_asserted" as const, confidence: 0.9, validFrom: null, validTo: null, timePrecision: "unknown" as const, validity: "open_ended" as const, recordedAt: "2026-11-01T00:00:00.000Z" },
    evidence: [{ id: "ev:st-missing", kind: "episode_span" as const, episodeId: "ep", messageExternalId: "ext", spanStart: 0, spanEnd: 1, quote: "x" }],
    entities: [{ id: "ent:acme", type: "product" as const, canonicalName: "Acme", aliases: [], status: "active" as const, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }],
  };
  const mk = async (provider: string) => {
    const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
    await statements.insert({}, write);
    const driver = { session: () => ({ run: async () => ({ records: [] }), executeWrite: async (fn: (tx: unknown) => Promise<unknown>) => fn({}), close: async () => {} }) } as any;
    const calls: { key: string }[] = [];
    const ledger = {
      enqueue: async (_kind: string, _payload: unknown, key: string) => { calls.push({ key }); return "job"; },
      enqueueInTx: async (_tx: unknown, _kind: string, _payload: unknown, key: string) => { calls.push({ key }); return "job"; },
    } as any;
    await rebuildVectorIndexes({ driver, statements, ledger, config: { model: "model-a", dimensions: 2 }, provider, modelRevision: null, normalization: "none", inputConstructionVersion: "statement-v1" });
    return calls[0]!.key;
  };
  assert.notEqual(await mk("hosted"), await mk("local"));
});
