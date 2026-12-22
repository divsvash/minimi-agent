import { test } from "node:test";
import assert from "node:assert/strict";
import type { Driver } from "neo4j-driver";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { rebuildVectorIndexes } from "./rebuildIndexes.js";
import type { StatementWrite } from "../contracts/ports.js";

const statement = (id: string): StatementWrite => ({
  statement: {
    id, subjectId: "ent:acme", predicate: "supports", objectKind: "literal",
    objectValue: id, polarity: "positive", modality: "asserted", assertedBy: "user",
    epistemicStatus: "user_asserted", confidence: 0.9,
    validFrom: null, validTo: null, timePrecision: "unknown", validity: "open_ended",
    recordedAt: "2026-11-01T00:00:00.000Z",
  },
  evidence: [{ id: `ev:${id}`, kind: "episode_span", episodeId: "ep", messageExternalId: "ext", spanStart: 0, spanEnd: 3, quote: "abc" }],
  entities: [{ id: "ent:acme", type: "product", canonicalName: "Acme", aliases: [], status: "active", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }],
});

function fakeDriver() {
  return { session: () => ({ run: async () => ({ records: [] }), executeWrite: async (fn: (tx: unknown) => Promise<unknown>) => fn({}), close: async () => {} }) } as unknown as Driver;
}

const config = { model: "model-a", dimensions: 2 };
const target = { provider: "local" as const, modelRevision: null, normalization: "none", inputConstructionVersion: "statement-v1" };

async function seedStore() {
  const store = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await store.insert({}, statement("st-a"));
  await store.insert({}, statement("st-b"));
  await store.insert({}, statement("st-c"));
  return store;
}

test("reconciliation is bounded and returns resumable cursor without skipping", async () => {
  const store = await seedStore();
  const ledger = new InMemoryJobLedger(() => new Date("2026-11-01T00:00:00.000Z"), 120_000, 0);
  const driver = fakeDriver();

  const r1 = await rebuildVectorIndexes({ driver, statements: store as any, ledger: ledger as any, config, ...target, maxInspected: 2, maxRepairs: 10, pageSize: 2 });
  assert.equal(r1.scanned, 2);
  assert.equal(r1.repaired, 2);
  assert.equal(r1.done, false);
  assert.equal(r1.nextAfterId, "st-b");

  const r2 = await rebuildVectorIndexes({ driver, statements: store as any, ledger: ledger as any, config, ...target, afterId: r1.nextAfterId ?? undefined, maxInspected: 2, maxRepairs: 10, pageSize: 2 });
  assert.equal(r2.scanned, 1);
  assert.equal(r2.repaired, 1);
  assert.equal(r2.done, true);
  assert.equal(r2.nextAfterId, "st-c");

  // all three got jobs (idempotent keys)
  const jobs = ledger.jobs();
  assert.equal(jobs.length, 3);
  assert.deepEqual(jobs.map(j => j.status).sort(), ["pending", "pending", "pending"]);
});

test("reconciliation is idempotent and does not duplicate active work", async () => {
  const store = await seedStore();
  const ledger = new InMemoryJobLedger(() => new Date("2026-11-01T00:00:00.000Z"), 120_000, 0);
  const driver = fakeDriver();

  const r1 = await rebuildVectorIndexes({ driver, statements: store as any, ledger: ledger as any, config, ...target, maxInspected: 10, maxRepairs: 10, pageSize: 2 });
  assert.equal(r1.repaired, 3);
  assert.equal(ledger.jobs().length, 3);

  // Second run: nothing to repair (jobs pending exist, but statements still missing embeddings => repair would be attempted; enqueue dedupes)
  const r2 = await rebuildVectorIndexes({ driver, statements: store as any, ledger: ledger as any, config, ...target, maxInspected: 10, maxRepairs: 10, pageSize: 2 });
  // statements are still pending (no embedding written), so reconciliation will try to repair again but enqueue is idempotent
  assert.equal(ledger.jobs().length, 3);
  assert.equal(r2.scanned, 3);
  // repaired count reflects it attempted repair; key dedupe prevented duplicate job
  assert.equal(r2.repaired, 3);
});

test("compatible available embedding is untouched by reconciliation", async () => {
  const store = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await store.insert({}, statement("st-ok"));
  await store.updateEmbedding({}, "st-ok", {
    status: "available", model: "model-a", dimensions: 2, embedding: [0.1, 0.2],
    provider: "local", modelRevision: "__none__", normalization: "none", inputConstructionVersion: "statement-v1",
  });
  const ledger = new InMemoryJobLedger(() => new Date("2026-11-01T00:00:00.000Z"), 120_000, 0);
  const driver = fakeDriver();

  const r = await rebuildVectorIndexes({ driver, statements: store as any, ledger: ledger as any, config, ...target, maxInspected: 10, maxRepairs: 10 });
  assert.equal(r.scanned, 1);
  assert.equal(r.repaired, 0);
  assert.equal(ledger.jobs().length, 0);
  const s = (await store.byId("st-ok"))!;
  assert.equal(s.embeddingStatus, "available");
  assert.deepEqual(s.embedding, [0.1, 0.2]);
});

test("incompatible/missing embedding is repaired (pending + enqueue) using shared Phase B rule", async () => {
  const store = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await store.insert({}, statement("st-missing"));
  await store.insert({}, statement("st-old"));
  await store.updateEmbedding({}, "st-old", {
    status: "available", model: "old-model", dimensions: 2, embedding: [0.1, 0.2],
    provider: "local", modelRevision: "__none__", normalization: "none", inputConstructionVersion: "statement-v1",
  });
  const ledger = new InMemoryJobLedger(() => new Date("2026-11-01T00:00:00.000Z"), 120_000, 0);
  const driver = fakeDriver();

  const r = await rebuildVectorIndexes({ driver, statements: store as any, ledger: ledger as any, config, ...target, maxInspected: 10, maxRepairs: 10 });
  assert.equal(r.repaired, 2);
  assert.equal((await store.byId("st-missing"))!.embeddingStatus, "pending");
  assert.equal((await store.byId("st-old"))!.embeddingStatus, "pending");
  assert.equal(ledger.jobs().length, 2);
});

test("reconciliation revives dead same-key job via conditional enqueue", async () => {
  const store = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await store.insert({}, statement("st-dead"));
  // mark as missing/pending so reconciliation will attempt repair
  await store.updateEmbedding({}, "st-dead", { status: "pending" });

  const ledger = new InMemoryJobLedger(() => new Date("2026-11-01T00:00:00.000Z"), 120_000, 0);
  const driver = fakeDriver();

  // Pre-create dead job with the same canonical key reconciliation will use.
  const { embeddingWorkPayload, embeddingWorkTarget } = await import("../jobs/embeddingWork.js");
  const work = embeddingWorkPayload("st-dead", embeddingWorkTarget({ provider: "local", model: "model-a", modelRevision: null, dimensions: 2, normalization: "none", inputConstructionVersion: "statement-v1" }));
  const id = ledger.enqueue("embed", work.payload, work.key, { maxAttempts: 1 });
  const c1 = (await ledger.claimNext("w1"))!;
  assert.equal(await ledger.fail(id, c1.claimGeneration, "w1", "dead"), "dead");

  const r = await rebuildVectorIndexes({ driver, statements: store as any, ledger: ledger as any, config, ...target, maxInspected: 10, maxRepairs: 10 });
  assert.equal(r.repaired, 1);
  const job = ledger.job(id)!;
  assert.equal(job.status, "pending");
  assert.equal(job.attempts, 0);
  assert.equal(ledger.jobs().length, 1);
});
test("maxRepairs bounds repairs independently from maxInspected", async () => {
  const store = await seedStore(); // st-a, st-b, st-c all missing
  const ledger = new InMemoryJobLedger(() => new Date("2026-11-01T00:00:00.000Z"), 120_000, 0);
  const driver = fakeDriver();

  const r = await rebuildVectorIndexes({ driver, statements: store as any, ledger: ledger as any, config, ...target, maxInspected: 10, maxRepairs: 1, pageSize: 10 });
  assert.equal(r.scanned, 1);
  assert.equal(r.repaired, 1);
  assert.equal(r.done, false);
  assert.equal(r.nextAfterId, "st-a");
  assert.equal(ledger.jobs().length, 1);
});
