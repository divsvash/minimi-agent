import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { embeddingWorkTarget } from "../jobs/embeddingWork.js";
import type { StatementWrite } from "../contracts/ports.js";

const write: StatementWrite = {
  statement: {
    id: "st-guard", subjectId: "ent:acme", predicate: "supports", objectKind: "literal",
    objectValue: "invoice export", polarity: "positive", modality: "asserted",
    assertedBy: "user", epistemicStatus: "user_asserted", confidence: 0.9,
    validFrom: null, validTo: null, timePrecision: "unknown", validity: "open_ended",
    recordedAt: "2026-11-01T00:00:00.000Z",
  },
  evidence: [{ id: "ev:guard", kind: "episode_span", episodeId: "ep", messageExternalId: "ext", spanStart: 0, spanEnd: 3, quote: "abc" }],
  entities: [{ id: "ent:acme", type: "product", canonicalName: "Acme", aliases: [], status: "active", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }],
};

const targetV2 = embeddingWorkTarget({ provider: "local", model: "model-v2", modelRevision: "rev2", dimensions: 2, normalization: "none", inputConstructionVersion: "statement-v1" });
const targetV1 = embeddingWorkTarget({ provider: "local", model: "model-v1", modelRevision: "rev1", dimensions: 2, normalization: "none", inputConstructionVersion: "statement-v1" });

test("older embedding result cannot overwrite newer compatible-available result", async () => {
  const store = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await store.insert({}, write);

  await store.updateEmbedding({}, "st-guard", {
    status: "available", model: "model-v2", dimensions: 2, embedding: [0.2, 0.3],
    provider: "local", modelRevision: "rev2", normalization: "none", inputConstructionVersion: "statement-v1",
  }, { onlyIfNotCompatibleAvailableWith: targetV2 });

  // Older worker attempts to write v1 result.
  await store.updateEmbedding({}, "st-guard", {
    status: "available", model: "model-v1", dimensions: 2, embedding: [0.1, 0.1],
    provider: "local", modelRevision: "rev1", normalization: "none", inputConstructionVersion: "statement-v1",
  }, { onlyIfNotCompatibleAvailableWith: targetV1 });

  const s = (await store.byId("st-guard"))!;
  assert.equal(s.embeddingStatus, "available");
  assert.equal(s.embeddingModel, "model-v2");
  assert.deepEqual(s.embedding, [0.2, 0.3]);
});

test("stale failed/pending write cannot downgrade compatible-available result", async () => {
  const store = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await store.insert({}, write);
  await store.updateEmbedding({}, "st-guard", {
    status: "available", model: "model-v2", dimensions: 2, embedding: [0.2, 0.3],
    provider: "local", modelRevision: "rev2", normalization: "none", inputConstructionVersion: "statement-v1",
  }, { onlyIfNotCompatibleAvailableWith: targetV2 });

  await store.updateEmbedding({}, "st-guard", { status: "pending" }, { onlyIfNotCompatibleAvailableWith: targetV2 });
  await store.updateEmbedding({}, "st-guard", { status: "failed" }, { onlyIfNotCompatibleAvailableWith: targetV2 });

  const s = (await store.byId("st-guard"))!;
  assert.equal(s.embeddingStatus, "available");
  assert.deepEqual(s.embedding, [0.2, 0.3]);
});
