import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderError } from "../core/errors.js";
import type { EmbeddingProvider, StatementWrite } from "../contracts/ports.js";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { statementContentHash } from "../memory/statementContent.js";
import { EmbeddingJobHandler } from "./embeddingJobHandler.js";
import { JobWorker } from "./worker.js";

const write: StatementWrite = {
  statement: {
    id: "st-embed", subjectId: "ent:acme", predicate: "supports", objectKind: "literal",
    objectValue: "invoice export", polarity: "positive", modality: "asserted",
    assertedBy: "user", epistemicStatus: "user_asserted", confidence: 0.9,
    validFrom: null, validTo: null, timePrecision: "unknown", validity: "open_ended",
    recordedAt: "2026-11-01T00:00:00.000Z",
  },
  evidence: [{
    id: "ev:embed", kind: "episode_span", episodeId: "ep-embed", messageExternalId: "ext",
    spanStart: 0, spanEnd: 10, quote: "invoice export",
  }],
  entities: [{
    id: "ent:acme", type: "product", canonicalName: "Acme", aliases: [], status: "active",
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
  }],
};

const config = { model: "model-a", dimensions: 2 };

const provider = (vectors: number[][], meta?: Partial<NonNullable<EmbeddingProvider["metadata"]>>): EmbeddingProvider => ({
  model: "model-a",
  metadata: {
    provider: "scripted", dimensions: 2, normalization: "none",
    inputConstructionVersion: "statement-v1", available: true, ...meta,
  },
  embed: async () => vectors,
});

async function seeded() {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await statements.insert({}, write);
  const originalHash = statementContentHash(write.statement);
  return { statements, originalHash };
}

async function runJob(statements: InMemoryStatementStore, embeddingProvider: EmbeddingProvider) {
  const ledger = new InMemoryJobLedger(() => new Date("2026-11-01T01:00:00.000Z"), 120_000, 0);
  const handler = new EmbeddingJobHandler({
    statements, provider: embeddingProvider, config,
  });
  const worker = new JobWorker(ledger, [handler], { workerId: "embed-worker", leaseRenewMs: 0 });
  ledger.enqueue("embed", {
    statementIds: ["st-embed"], model: config.model, dimensions: config.dimensions,
    inputConstructionVersion: "statement-v1",
  }, "embed:st-embed", { maxAttempts: 1 });
  return { outcome: await worker.runOnce(), statements };
}

test("successful embedding writes derived metadata without changing immutable content", async () => {
  const { statements, originalHash } = await seeded();
  const result = await runJob(statements, provider([[0.1, 0.2]]));
  assert.equal(result.outcome, "completed");
  const stored = (await statements.byId("st-embed"))!;
  assert.equal(stored.embeddingStatus, "available");
  assert.deepEqual(stored.embedding, [0.1, 0.2]);
  assert.equal(stored.embeddingModel, "model-a");
  assert.equal(stored.embeddingDimensions, 2);
  assert.equal(statementContentHash(stored), originalHash);
});

test("provider failure leaves the statement retrievable with failed status", async () => {
  const { statements, originalHash } = await seeded();
  const failing: EmbeddingProvider = {
    model: "model-a",
    embed: async () => { throw new ProviderError("provider down", true); },
  };
  const result = await runJob(statements, failing);
  assert.equal(result.outcome, "dead");
  const stored = (await statements.byId("st-embed"))!;
  assert.equal(stored.embeddingStatus, "failed");
  assert.equal(stored.embedding, undefined);
  assert.equal(statementContentHash(stored), originalHash);
});

test("model or input-version mismatch is incompatible without retry", async () => {
  const { statements } = await seeded();
  const incompatible = provider([[0.1, 0.2]], {
    inputConstructionVersion: "statement-v2",
  });
  const result = await runJob(statements, incompatible);
  assert.equal(result.outcome, "completed");
  assert.equal((await statements.byId("st-embed"))!.embeddingStatus, "incompatible_model_or_dimension");
});
test("canonical per-statement payload processes only the target statement", async () => {
  const { statements } = await seeded();
  // Add a second statement that must remain untouched.
  await statements.insert({}, { ...write, statement: { ...write.statement, id: "st-other" }, evidence: [{ ...write.evidence[0]!, id: "ev:other", kind: "episode_span" as const }] });

  const ledger = new InMemoryJobLedger(() => new Date("2026-11-01T01:00:00.000Z"), 120_000, 0);
  const handler = new EmbeddingJobHandler({ statements, provider: provider([[0.1, 0.2]]), config });
  const worker = new JobWorker(ledger, [handler], { workerId: "embed-worker", leaseRenewMs: 0 });
  const { embeddingWorkPayload, embeddingWorkTarget } = await import("./embeddingWork.js");
  const target = embeddingWorkTarget({ provider: "scripted", model: config.model, modelRevision: null, dimensions: config.dimensions, normalization: "none", inputConstructionVersion: "statement-v1" });
  const work = embeddingWorkPayload("st-embed", target);
  ledger.enqueue("embed", work.payload, work.key, { maxAttempts: 1 });

  const outcome = await worker.runOnce();
  assert.equal(outcome, "completed");
  assert.equal((await statements.byId("st-embed"))!.embeddingStatus, "available");
  assert.notEqual((await statements.byId("st-other"))!.embeddingStatus, "failed"); assert.notEqual((await statements.byId("st-other"))!.embeddingStatus, "available");
});

test("terminal failure affects only the target Statement for canonical payload", async () => {
  const { statements } = await seeded();
  await statements.insert({}, { ...write, statement: { ...write.statement, id: "st-other" }, evidence: [{ ...write.evidence[0]!, id: "ev:other", kind: "episode_span" as const }] });

  const failing: EmbeddingProvider = { model: "model-a", metadata: { provider: "scripted", dimensions: 2, normalization: "none", inputConstructionVersion: "statement-v1", modelRevision: undefined, available: true }, embed: async () => { throw new ProviderError("provider down", true); } };
  const ledger = new InMemoryJobLedger(() => new Date("2026-11-01T01:00:00.000Z"), 120_000, 0);
  const handler = new EmbeddingJobHandler({ statements, provider: failing, config });
  const worker = new JobWorker(ledger, [handler], { workerId: "embed-worker", leaseRenewMs: 0 });
  const { embeddingWorkPayload, embeddingWorkTarget } = await import("./embeddingWork.js");
  const target = embeddingWorkTarget({ provider: "scripted", model: config.model, modelRevision: null, dimensions: config.dimensions, normalization: "none", inputConstructionVersion: "statement-v1" });
  const work = embeddingWorkPayload("st-embed", target);
  ledger.enqueue("embed", work.payload, work.key, { maxAttempts: 1 });

  const outcome = await worker.runOnce();
  assert.equal(outcome, "dead");
  assert.equal((await statements.byId("st-embed"))!.embeddingStatus, "failed");
  assert.notEqual((await statements.byId("st-other"))!.embeddingStatus, "failed"); assert.notEqual((await statements.byId("st-other"))!.embeddingStatus, "available");
});

test("legacy batch payload remains processable", async () => {
  const { statements } = await seeded();
  const result = await runJob(statements, provider([[0.1, 0.2]]));
  assert.equal(result.outcome, "completed");
  assert.equal((await statements.byId("st-embed"))!.embeddingStatus, "available");
});

test("canonical embedding persists provider/modelRevision/normalization/inputConstructionVersion metadata", async () => {
  const { statements } = await seeded();
  const ledger = new InMemoryJobLedger(() => new Date("2026-11-01T01:00:00.000Z"), 120_000, 0);
  const handler = new EmbeddingJobHandler({ statements, provider: provider([[0.1, 0.2]], { provider: "scripted", modelRevision: "rev-9", normalization: "l2", inputConstructionVersion: "statement-v1" }), config });
  const worker = new JobWorker(ledger, [handler], { workerId: "embed-worker", leaseRenewMs: 0 });
  const { embeddingWorkPayload, embeddingWorkTarget } = await import("./embeddingWork.js");
  const target = embeddingWorkTarget({ provider: "scripted", model: config.model, modelRevision: "rev-9", dimensions: config.dimensions, normalization: "l2", inputConstructionVersion: "statement-v1" });
  const work = embeddingWorkPayload("st-embed", target);
  ledger.enqueue("embed", work.payload, work.key, { maxAttempts: 1 });

  const outcome = await worker.runOnce();
  assert.equal(outcome, "completed");
  const stored = (await statements.byId("st-embed"))!;
  assert.equal(stored.embeddingStatus, "available");
  assert.equal(stored.embeddingProvider, "scripted");
  assert.equal(stored.embeddingModelRevision, "rev-9");
  assert.equal(stored.embeddingNormalization, "l2");
  assert.equal(stored.embeddingInputConstructionVersion, "statement-v1");
});
