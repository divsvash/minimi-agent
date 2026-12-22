import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { ExtractionJobHandler } from "./extractionJobHandler.js";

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

const makeWrite = (id: string, value: string) => ({
  statement: {
    id,
    subjectId: "ent:acme",
    predicate: "supports",
    objectKind: "literal" as const,
    objectValue: value,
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
    id: `ev:${id}`,
    kind: "episode_span" as const,
    episodeId: "ep-1",
    messageExternalId: "ext-1",
    spanStart: 0,
    spanEnd: 10,
    quote: value,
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
});

const targetConfig = { model: "model-a", dimensions: 2 };
const embeddingDep = (enqueue: (tx: unknown, statementId: string, config: { model: string; dimensions: number }) => Promise<void>) => ({
  config: targetConfig,
  provider: "hosted",
  modelRevision: "rev-1",
  normalization: "none",
  inputConstructionVersion: "statement-v1",
  enqueue,
});

async function runExtract(statements: InMemoryStatementStore, accepted: any[], enqueueCalls: string[]) {
  const handler = new ExtractionJobHandler({
    episodes: { byId: async (id: string) => (id === episode.id ? episode : null) },
    extractor: { extractEpisode: async () => ({ accepted, duplicateCandidates: 0, providerCalls: 1 }) } as any,
    statements,
    embedding: embeddingDep(async (_tx, statementId) => { enqueueCalls.push(statementId); }),
  });
  const prepared = await handler.prepare({ id: "job-1", kind: "extract", payloadJson: JSON.stringify({ episodeId: "ep-1" }), claimGeneration: 1 } as any);
  await prepared.commit({} as any);
}

test("repeated extraction preserves compatible available embedding and does not enqueue", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  const write = makeWrite("st-1", "invoice export");
  await statements.insert({}, write);
  await statements.updateEmbedding({}, "st-1", {
    status: "available",
    model: "model-a",
    dimensions: 2,
    embedding: [0.1, 0.2],
    provider: "hosted",
    modelRevision: "__none__", // stored sentinel for explicit no-revision? no - target below uses rev-1
  });
  // Make it compatible with target (rev-1)
  await statements.updateEmbedding({}, "st-1", {
    status: "available",
    model: "model-a",
    dimensions: 2,
    embedding: [0.1, 0.2],
    provider: "hosted",
    modelRevision: "rev-1",
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  });
  const enqueued: string[] = [];
  await runExtract(statements, [write], enqueued);

  const stored = (await statements.byId("st-1"))!;
  assert.equal(stored.embeddingStatus, "available");
  assert.deepEqual(stored.embedding, [0.1, 0.2]);
  assert.deepEqual(enqueued, []);
});

test("incompatible existing embedding is refreshed", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  const write = makeWrite("st-1", "invoice export");
  await statements.insert({}, write);
  await statements.updateEmbedding({}, "st-1", {
    status: "available",
    model: "old-model",
    dimensions: 2,
    embedding: [0.1, 0.2],
    provider: "hosted",
    modelRevision: "rev-1",
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  });
  const enqueued: string[] = [];
  await runExtract(statements, [write], enqueued);

  const stored = (await statements.byId("st-1"))!;
  assert.equal(stored.embeddingStatus, "pending");
  assert.deepEqual(enqueued, ["st-1"]);
});

test("missing provider/metadata cannot be considered compatible", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  const write = makeWrite("st-1", "invoice export");
  await statements.insert({}, write);
  // Old-style available embedding without provider/normalization/inputConstructionVersion metadata.
  await statements.updateEmbedding({}, "st-1", {
    status: "available",
    model: "model-a",
    dimensions: 2,
    embedding: [0.1, 0.2],
  });
  const enqueued: string[] = [];
  await runExtract(statements, [write], enqueued);

  const stored = (await statements.byId("st-1"))!;
  assert.equal(stored.embeddingStatus, "pending");
  assert.deepEqual(enqueued, ["st-1"]);
});

test("mixed compatible and new statements enqueue only required work", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  const existing = makeWrite("st-existing", "invoice export");
  const fresh = makeWrite("st-new", "new fact");
  await statements.insert({}, existing);
  await statements.updateEmbedding({}, "st-existing", {
    status: "available",
    model: "model-a",
    dimensions: 2,
    embedding: [0.1, 0.2],
    provider: "hosted",
    modelRevision: "rev-1",
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  });
  const enqueued: string[] = [];
  await runExtract(statements, [existing, fresh], enqueued);

  assert.equal((await statements.byId("st-existing"))!.embeddingStatus, "available");
  assert.deepEqual((await statements.byId("st-existing"))!.embedding, [0.1, 0.2]);
  assert.equal((await statements.byId("st-new"))!.embeddingStatus, "pending");
  assert.deepEqual(enqueued, ["st-new"]);
});

test("zero accepted writes produce zero embedding jobs", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  const enqueued: string[] = [];
  await runExtract(statements, [], enqueued);
  assert.deepEqual(enqueued, []);
});
test("unknown stored provider identity cannot be considered compatible", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  const write = makeWrite("st-1", "invoice export");
  await statements.insert({}, write);
  await statements.updateEmbedding({}, "st-1", {
    status: "available",
    model: "model-a",
    dimensions: 2,
    embedding: [0.1, 0.2],
    provider: "unknown",
    modelRevision: "rev-1",
    normalization: "none",
    inputConstructionVersion: "statement-v1",
  });
  const enqueued: string[] = [];
  await runExtract(statements, [write], enqueued);
  assert.equal((await statements.byId("st-1"))!.embeddingStatus, "pending");
  assert.deepEqual(enqueued, ["st-1"]);
});
