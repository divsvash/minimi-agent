import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { freshDatabase, closeDatabase, expireLease, type TestContext } from "./helpers.js";
import { newSession } from "../../src/interfaces/neo4j.js";
import { JobLedger } from "../../src/jobs/ledger.js";
import { FencingError } from "../../src/core/errors.js";
import { Neo4jLifecycleStore } from "../../src/memory/lifecycleStore.js";
import { Neo4jStatementStore } from "../../src/memory/statementStore.js";
import { EmbeddingJobHandler } from "../../src/jobs/embeddingJobHandler.js";
import { embeddingWorkPayload, embeddingWorkTarget } from "../../src/jobs/embeddingWork.js";
import type { EmbeddingProvider } from "../../src/contracts/ports.js";

let ctx: TestContext;
let ledger: JobLedger;
let statements: Neo4jStatementStore;

const config = { model: "model-a", dimensions: 2 };
const target = embeddingWorkTarget({
  provider: "scripted",
  model: "model-a",
  modelRevision: "rev-1",
  dimensions: 2,
  normalization: "none",
  inputConstructionVersion: "statement-v1",
});

const provider = (vector: number[]): EmbeddingProvider => ({
  model: "model-a",
  metadata: { provider: "scripted", dimensions: 2, normalization: "none", inputConstructionVersion: "statement-v1", modelRevision: "rev-1", available: true },
  embed: async (inputs) => inputs.map(() => vector),
});

before(async () => {
  ctx = await freshDatabase();
  ledger = new JobLedger(ctx.driver, { leaseSeconds: 120, sweepIntervalMs: 30_000 });
  statements = new Neo4jStatementStore(ctx.driver, new Neo4jLifecycleStore(ctx.driver));
});

after(async () => {
  await closeDatabase(ctx);
});

async function q<T = any>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
  const s = newSession(ctx.driver, "READ");
  try { const res = await s.run(cypher, params); return res.records.map(r => r.toObject() as T); }
  finally { await s.close(); }
}

async function createEpisode(id: string) {
  const s = newSession(ctx.driver, "WRITE");
  try {
    await s.run(`CREATE (e:Episode {id:$id, externalId:$ext, sessionId:$sessionId, seq:0, role:'user', text:'hello', occurredAt:datetime($at), precision:'second', tz:'UTC', source:'chat', createdAt:datetime($at)})`, { id, ext: `ext-${id}`, sessionId: `sess-${id}`, at: "2026-11-16T09:00:00.000Z" });
  } finally { await s.close(); }
}

async function seedStatement(id: string) {
  await createEpisode(`ep-${id}`);
  const s = newSession(ctx.driver, "WRITE");
  try {
    await s.executeWrite(async (tx) => {
      await statements.insert(tx as any, {
        statement: {
          id, subjectId: "ent:acme", predicate: "supports", objectKind: "literal", objectValue: "invoice export",
          polarity: "positive", modality: "asserted", assertedBy: "user", epistemicStatus: "user_asserted", confidence: 0.9,
          validFrom: null, validTo: null, timePrecision: "unknown", validity: "open_ended",
          recordedAt: "2026-11-16T09:00:00.000Z",
        },
        evidence: [{ id: `ev:${id}`, kind: "episode_span", episodeId: `ep-${id}`, messageExternalId: `ext-ep-${id}`, spanStart: 0, spanEnd: 5, quote: "hello" }],
        entities: [{ id: "ent:acme", type: "product", canonicalName: "Acme", aliases: [], status: "active", createdAt: "2026-11-16T09:00:00.000Z", updatedAt: "2026-11-16T09:00:00.000Z" }],
      } as any);
    });
  } finally { await s.close(); }
}

async function enqueueEmbedJob(statementId: string, key: string) {
  const work = embeddingWorkPayload(statementId, target);
  return ledger.enqueue("embed", work.payload, key ?? work.key, { maxAttempts: 3 });
}

async function readEmbedding(id: string) {
  const rows = await q<any>(`MATCH (s:Statement {id:$id}) RETURN s.embeddingStatus AS status, s.embeddingModel AS model, s.embeddingDimensions AS dimensions, s.embedding AS embedding, s.embeddingProvider AS provider, s.embeddingModelRevision AS modelRevision, s.embeddingNormalization AS normalization, s.embeddingInputConstructionVersion AS inputConstructionVersion`, { id });
  return rows[0];
}

test("D4.1 stale worker cannot persist embedding after reclaim; owner can", async () => {
  await seedStatement("st-d4-1");
  const work = embeddingWorkPayload("st-d4-1", target);
  const jobId = await ledger.enqueue("embed", work.payload, work.key, { maxAttempts: 3 });

  const a = (await ledger.claimNext("worker-a"))!;
  assert.equal(a.id, jobId);
  const handlerA = new EmbeddingJobHandler({ statements: statements as any, provider: provider([0.1, 0.2]), config });
  const preparedA = await handlerA.prepare({ id: jobId, kind: "embed", payloadJson: JSON.stringify(work.payload), claimGeneration: a.claimGeneration } as any);

  await expireLease(ctx, jobId);
  await ledger.sweep();
  const b = (await ledger.claimNext("worker-b"))!;
  assert.equal(b.claimGeneration, a.claimGeneration + 1);

  // Stale A attempts to commit prepared embedding.
  await assert.rejects(
    () => ledger.commitFencedOutput(jobId, a.claimGeneration, "worker-a", (tx) => preparedA.commit(tx as any)),
    (err: unknown) => err instanceof FencingError,
  );

  const afterStale = await readEmbedding("st-d4-1");
  assert.notEqual(afterStale.status, "available");
  assert.equal(afterStale.embedding ?? null, null);

  // Current owner B commits successfully.
  const handlerB = new EmbeddingJobHandler({ statements: statements as any, provider: provider([0.3, 0.4]), config });
  const preparedB = await handlerB.prepare({ id: jobId, kind: "embed", payloadJson: JSON.stringify(work.payload), claimGeneration: b.claimGeneration } as any);
  await ledger.commitFencedOutput(jobId, b.claimGeneration, "worker-b", (tx) => preparedB.commit(tx as any));
  assert.equal(await ledger.complete(jobId, b.claimGeneration, "worker-b"), true);

  const afterOwner = await readEmbedding("st-d4-1");
  assert.equal(afterOwner.status, "available");
  assert.deepEqual(afterOwner.embedding, [0.3, 0.4]);
  assert.equal(afterOwner.model, "model-a");
  assert.equal(afterOwner.provider, "scripted");
  assert.equal(afterOwner.modelRevision, "rev-1");
  assert.equal(afterOwner.normalization, "none");
  assert.equal(afterOwner.inputConstructionVersion, "statement-v1");
});

test("D4.2 reclaim-first: stale generation cannot persist embedding (transaction ordering B)", async () => {
  await seedStatement("st-d4-2");
  const work = embeddingWorkPayload("st-d4-2", target);
  const jobId = await ledger.enqueue("embed", work.payload, "d4.2:" + work.key, { maxAttempts: 3 });
  const a = (await ledger.claimNext("worker-a"))!;
  const handler = new EmbeddingJobHandler({ statements: statements as any, provider: provider([0.9, 0.9]), config });
  const prepared = await handler.prepare({ id: jobId, kind: "embed", payloadJson: JSON.stringify(work.payload), claimGeneration: a.claimGeneration } as any);

  await expireLease(ctx, jobId);
  await ledger.sweep();
  await ledger.claimNext("worker-b"); // B becomes authoritative

  await assert.rejects(
    () => ledger.commitFencedOutput(jobId, a.claimGeneration, "worker-a", (tx) => prepared.commit(tx as any)),
    (err: unknown) => err instanceof FencingError,
  );
  const st = await readEmbedding("st-d4-2");
  assert.notEqual(st.status, "available");
  assert.equal(st.embedding ?? null, null);
});

test("D4.3 guarded update does not overwrite a newer compatible available embedding", async () => {
  await seedStatement("st-d4-3");
  // Simulate newer compatible result already present.
  const s = newSession(ctx.driver, "WRITE");
  try {
    await s.executeWrite(async (tx) => {
      await statements.updateEmbedding(tx as any, "st-d4-3", {
        status: "available", model: "model-a", dimensions: 2, embedding: [0.5, 0.6],
        provider: "scripted", modelRevision: "rev-1", normalization: "none", inputConstructionVersion: "statement-v1",
      }, { onlyIfNotCompatibleAvailableWith: target });
    });
  } finally { await s.close(); }

  // Older/stale worker tries to write different vector but same target identity through guarded path.
  const work = embeddingWorkPayload("st-d4-3", target);
  const handler = new EmbeddingJobHandler({ statements: statements as any, provider: provider([0.1, 0.1]), config });
  const prepared = await handler.prepare({ id: "fake-job", kind: "embed", payloadJson: JSON.stringify(work.payload), claimGeneration: 1 } as any);
  const s2 = newSession(ctx.driver, "WRITE");
  try {
    await s2.executeWrite(async (tx) => { await prepared.commit(tx as any); });
  } finally { await s2.close(); }

  const after = await readEmbedding("st-d4-3");
  assert.equal(after.status, "available");
  assert.deepEqual(after.embedding, [0.5, 0.6], "newer/compatible available embedding must not be overwritten");
});
