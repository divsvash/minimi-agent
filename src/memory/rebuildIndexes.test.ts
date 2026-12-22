import { test } from "node:test";
import assert from "node:assert/strict";
import type { Driver } from "neo4j-driver";
import type { JobLedger } from "../jobs/ledger.js";
import type { StatementWrite } from "../contracts/ports.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { rebuildVectorIndexes } from "./rebuildIndexes.js";

function fakeDriver() {
  return {
    session: () => ({
      run: async () => ({ records: [] }),
      executeWrite: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
      close: async () => {},
    }),
  } as unknown as Driver;
}

const statement = (id: string): StatementWrite => ({
  statement: {
    id, subjectId: "ent:acme", predicate: "supports", objectKind: "literal",
    objectValue: id, polarity: "positive", modality: "asserted", assertedBy: "user",
    epistemicStatus: "user_asserted", confidence: 0.9,
    validFrom: null, validTo: null, timePrecision: "unknown", validity: "open_ended",
    recordedAt: "2026-11-01T00:00:00.000Z",
  },
  evidence: [{
    id: `ev:${id}`, kind: "episode_span", episodeId: "ep", messageExternalId: "ext",
    spanStart: 0, spanEnd: 3, quote: "abc",
  }],
  entities: [{
    id: "ent:acme", type: "product", canonicalName: "Acme", aliases: [], status: "active",
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
  }],
});

test("rebuild re-enqueues only missing or incompatible embeddings", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await statements.insert({}, statement("st-ok"));
  await statements.insert({}, statement("st-missing"));
  await statements.updateEmbedding({}, "st-ok", {
    status: "available", model: "model-a", dimensions: 2, embedding: [0.1, 0.2],
    provider: "local", modelRevision: "__none__", normalization: "none", inputConstructionVersion: "statement-v1",
  });

  const driver = fakeDriver();
  const calls: { kind: string; payload: unknown; key: string }[] = [];
  const ledger = {
    enqueue: async (kind: string, payload: unknown, key: string) => {
      calls.push({ kind, payload, key });
      return "job";
    },
    enqueueInTx: async (_tx: unknown, kind: string, payload: unknown, key: string) => {
      calls.push({ kind, payload, key });
      return "job";
    },
  } as unknown as JobLedger;

  const result = await rebuildVectorIndexes({
    driver, statements, ledger,
    config: { model: "model-a", dimensions: 2 },
    provider: "local",
    modelRevision: null,
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  });
  assert.equal(result.scanned, 2);
  assert.equal(result.enqueued, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.kind, "embed");
  assert.match(calls[0]!.key, /^embed:/);
  const payload = calls[0]!.payload as Record<string, unknown>;
  assert.equal(payload.statementId, "st-missing");
  assert.equal(payload.provider, "local");
  assert.equal(payload.model, "model-a");
  assert.equal(payload.dimensions, 2);
  assert.equal(payload.inputConstructionVersion, "statement-v1");
  assert.equal("statementIds" in payload, false);
});
test("rebuild uses canonical embedding work identity (dedupes with identical logical work)", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await statements.insert({}, statement("st-missing"));
  const driver = fakeDriver();
  const calls: { kind: string; payload: unknown; key: string }[] = [];
  const ledger = {
    enqueue: async (kind: string, payload: unknown, key: string) => {
      calls.push({ kind, payload, key });
      return "job";
    },
    enqueueInTx: async (_tx: unknown, kind: string, payload: unknown, key: string) => {
      calls.push({ kind, payload, key });
      return "job";
    },
  } as unknown as JobLedger;

  await rebuildVectorIndexes({
    driver, statements, ledger,
    config: { model: "model-a", dimensions: 2 },
    provider: "local",
    modelRevision: "rev-1",
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  });

  const { embeddingWorkPayload, embeddingWorkTarget } = await import("../jobs/embeddingWork.js");
  const work = embeddingWorkPayload("st-missing", embeddingWorkTarget({
    provider: "local", model: "model-a", modelRevision: "rev-1", dimensions: 2, normalization: "none", inputConstructionVersion: "statement-v1",
  }));
  assert.equal(calls[0]!.key, work.key);
  assert.deepEqual(calls[0]!.payload, work.payload);
});

test("different configurations do not deduplicate", async () => {
  const { embeddingWorkPayload, embeddingWorkTarget } = await import("../jobs/embeddingWork.js");
  const a = embeddingWorkPayload("st-1", embeddingWorkTarget({ provider: "local", model: "model-a", modelRevision: null, dimensions: 2, normalization: "none", inputConstructionVersion: "statement-v1" }));
  const b = embeddingWorkPayload("st-1", embeddingWorkTarget({ provider: "local", model: "model-b", modelRevision: null, dimensions: 2, normalization: "none", inputConstructionVersion: "statement-v1" }));
  assert.notEqual(a.key, b.key);
});
