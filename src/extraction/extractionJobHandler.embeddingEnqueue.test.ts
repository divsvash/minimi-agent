import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { ExtractionJobHandler } from "./extractionJobHandler.js";
import { embeddingWorkPayload, embeddingWorkTarget } from "../jobs/embeddingWork.js";

const episode = {
  id: "ep-1",
  externalId: "ext-1",
  sessionId: "s1",
  seq: 0,
  role: "user" as const,
  text: "Acme supports invoice export.",
  occurredAt: "2026-11-01T00:00:00.000Z",
  precision: "second" as const,
  tz: "UTC",
  source: "chat" as const,
  createdAt: "2026-11-01T00:00:00.000Z",
};

const write = {
  statement: {
    id: "st-embed",
    subjectId: "ent:acme",
    predicate: "supports",
    objectKind: "literal" as const,
    objectValue: "invoice export",
    polarity: "positive" as const,
    modality: "asserted" as const,
    assertedBy: "user" as const,
    epistemicStatus: "user_asserted" as const,
    confidence: 0.9,
    validFrom: null,
    validTo: null,
    timePrecision: "unknown" as const,
    validity: "open_ended" as const,
    recordedAt: "2026-11-01T00:00:00.000Z",
  },
  evidence: [{
    id: "ev:embed",
    kind: "episode_span" as const,
    episodeId: "ep-1",
    messageExternalId: "ext-1",
    spanStart: 0,
    spanEnd: 10,
    quote: "invoice export",
  }],
  entities: [{
    id: "ent:acme",
    type: "product" as const,
    canonicalName: "Acme",
    aliases: [],
    status: "active" as const,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  }],
};

test("extraction enqueue constructs canonical per-statement payload/key per statement", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  const calls: { tx: unknown; statementId: string; config: { model: string; dimensions: number } }[] = [];
  const handler = new ExtractionJobHandler({
    episodes: { byId: async (id: string) => (id === episode.id ? episode : null) },
    extractor: {
      extractEpisode: async () => ({ accepted: [write], duplicateCandidates: 0, providerCalls: 1 }),
    } as any,
    statements,
    embedding: {
      config: { model: "model-a", dimensions: 2 },
      provider: "hosted",
      inputConstructionVersion: "statement-v1",
      enqueue: async (tx, statementId, config) => {
        calls.push({ tx, statementId, config });
      },
    },
  });

  const prepared = await handler.prepare({ id: "job-1", kind: "extract", payloadJson: JSON.stringify({ episodeId: "ep-1" }), claimGeneration: 1 } as any);
  const tx = { tx: true };
  await prepared.commit(tx as any);

  // Extraction path: one enqueue per statement, inside the same commit tx.
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.statementId, "st-embed");
  assert.deepEqual(calls[0]!.config, { model: "model-a", dimensions: 2 });
  assert.equal(calls[0]!.tx, tx);

  // The index.ts enqueue wiring constructs canonical work identity from provider/config.
  const extractionWork = embeddingWorkPayload(calls[0]!.statementId, embeddingWorkTarget({
    provider: "hosted",
    model: calls[0]!.config.model,
    modelRevision: "rev-1",
    dimensions: calls[0]!.config.dimensions,
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  }));
  assert.deepEqual(extractionWork.payload, {
    kind: "embed",
    identityVersion: "embed-work-v1",
    statementId: "st-embed",
    provider: "hosted",
    model: "model-a",
    modelRevision: "rev-1",
    dimensions: 2,
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  });
  assert.match(extractionWork.key, /^embed:[a-f0-9]{64}$/);
});

test("extraction and rebuild enqueue paths produce identical logical work identity for same statement/config", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  const extractionCalls: { statementId: string; config: { model: string; dimensions: number } }[] = [];
  const handler = new ExtractionJobHandler({
    episodes: { byId: async (id: string) => (id === episode.id ? episode : null) },
    extractor: {
      extractEpisode: async () => ({ accepted: [write], duplicateCandidates: 0, providerCalls: 1 }),
    } as any,
    statements,
    embedding: {
      config: { model: "model-a", dimensions: 2 },
      provider: "hosted",
      inputConstructionVersion: "statement-v1",
      enqueue: async (_tx, statementId, config) => {
        extractionCalls.push({ statementId, config });
      },
    },
  });
  const prepared = await handler.prepare({ id: "job-1", kind: "extract", payloadJson: JSON.stringify({ episodeId: "ep-1" }), claimGeneration: 1 } as any);
  await prepared.commit({} as any);

  const target = embeddingWorkTarget({
    provider: "hosted",
    model: "model-a",
    modelRevision: "rev-1",
    dimensions: 2,
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  });
  const extractionWork = embeddingWorkPayload(extractionCalls[0]!.statementId, embeddingWorkTarget({
    ...target,
    model: extractionCalls[0]!.config.model,
    dimensions: extractionCalls[0]!.config.dimensions,
  }));

  // Rebuild actual enqueue path.
  const statements2 = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await statements2.insert({}, write);
  const driver = { session: () => ({ run: async () => ({ records: [] }), executeWrite: async (fn: (tx: unknown) => Promise<unknown>) => fn({}), close: async () => {} }) } as any;
  const rebuildCalls: { payload: unknown; key: string }[] = [];
  const ledger = {
    enqueue: async (_kind: string, payload: unknown, key: string) => { rebuildCalls.push({ payload, key }); return "job"; },
    enqueueInTx: async (_tx: unknown, _kind: string, payload: unknown, key: string) => { rebuildCalls.push({ payload, key }); return "job"; },
  } as any;
  const { rebuildVectorIndexes } = await import("../memory/rebuildIndexes.js");
  await rebuildVectorIndexes({
    driver, statements: statements2, ledger,
    config: { model: "model-a", dimensions: 2 },
    provider: "hosted",
    modelRevision: "rev-1",
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  });

  assert.equal(extractionWork.key, rebuildCalls[0]!.key);
  assert.deepEqual(extractionWork.payload, rebuildCalls[0]!.payload);
});
