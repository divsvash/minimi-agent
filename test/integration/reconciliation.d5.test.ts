import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { freshDatabase, closeDatabase, type TestContext } from "./helpers.js";
import { newSession } from "../../src/interfaces/neo4j.js";
import { JobLedger } from "../../src/jobs/ledger.js";
import { Neo4jLifecycleStore } from "../../src/memory/lifecycleStore.js";
import { Neo4jStatementStore } from "../../src/memory/statementStore.js";
import { rebuildVectorIndexes } from "../../src/memory/rebuildIndexes.js";

let ctx: TestContext;
let ledger: JobLedger;
let statements: Neo4jStatementStore;
const config = { model: "model-a", dimensions: 2 };
const target = { provider: "local" as const, modelRevision: null, normalization: "none", inputConstructionVersion: "statement-v1" };

before(async () => {
  ctx = await freshDatabase();
  ledger = new JobLedger(ctx.driver, { leaseSeconds: 120, sweepIntervalMs: 30_000 });
  statements = new Neo4jStatementStore(ctx.driver, new Neo4jLifecycleStore(ctx.driver));
});
after(async () => { await closeDatabase(ctx); });

async function q<T = any>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
  const s = newSession(ctx.driver, "READ");
  try { const res = await s.run(cypher, params); return res.records.map(r => r.toObject() as T); }
  finally { await s.close(); }
}
async function createEpisode(id: string) {
  const s = newSession(ctx.driver, "WRITE");
  try { await s.run(`CREATE (e:Episode {id:$id, externalId:$ext, sessionId:$sessionId, seq:0, role:'user', text:'hello', occurredAt:datetime($at), precision:'second', tz:'UTC', source:'chat', createdAt:datetime($at)})`, { id, ext: `ext-${id}`, sessionId: `sess-${id}`, at: "2026-11-16T09:00:00.000Z" }); }
  finally { await s.close(); }
}
async function seedStatement(id: string) {
  await createEpisode(`ep-${id}`);
  const s = newSession(ctx.driver, "WRITE");
  try {
    await s.executeWrite(async (tx) => {
      await statements.insert(tx as any, {
        statement: { id, subjectId: "ent:acme", predicate: "supports", objectKind: "literal", objectValue: id, polarity: "positive", modality: "asserted", assertedBy: "user", epistemicStatus: "user_asserted", confidence: 0.9, validFrom: null, validTo: null, timePrecision: "unknown", validity: "open_ended", recordedAt: "2026-11-16T09:00:00.000Z" },
        evidence: [{ id: `ev:${id}`, kind: "episode_span", episodeId: `ep-${id}`, messageExternalId: `ext-ep-${id}`, spanStart: 0, spanEnd: 5, quote: "hello" }],
        entities: [{ id: "ent:acme", type: "product", canonicalName: "Acme", aliases: [], status: "active", createdAt: "2026-11-16T09:00:00.000Z", updatedAt: "2026-11-16T09:00:00.000Z" }],
      } as any);
    });
  } finally { await s.close(); }
}
async function markAvailable(id: string) {
  const s = newSession(ctx.driver, "WRITE");
  try {
    await s.executeWrite(async (tx) => {
      await statements.updateEmbedding(tx as any, id, { status: "available", model: "model-a", dimensions: 2, embedding: [0.1, 0.2], provider: "local", modelRevision: "__none__", normalization: "none", inputConstructionVersion: "statement-v1" });
    });
  } finally { await s.close(); }
}

test("D5.1/D5.4 bounded batch + resumable cursor (interruption between calls)", async () => {
  await seedStatement("st-a"); await seedStatement("st-b"); await seedStatement("st-c");

  const r1 = await rebuildVectorIndexes({ driver: ctx.driver, statements: statements as any, ledger: ledger as any, config, ...target, maxInspected: 2, maxRepairs: 10, pageSize: 2 });
  assert.equal(r1.scanned, 2);
  assert.equal(r1.repaired, 2);
  assert.equal(r1.done, false);
  assert.equal(r1.nextAfterId, "st-b");

  // Simulated interruption: process "stops" here; resume with cursor.
  const r2 = await rebuildVectorIndexes({ driver: ctx.driver, statements: statements as any, ledger: ledger as any, config, ...target, afterId: r1.nextAfterId ?? undefined, maxInspected: 2, maxRepairs: 10, pageSize: 2 });
  assert.equal(r2.scanned, 1);
  assert.equal(r2.repaired, 1);
  assert.equal(r2.done, true);
  assert.equal(r2.nextAfterId, "st-c");

  const jobs = await q<any>("MATCH (j:Job {kind:'embed'}) RETURN j.idempotencyKey AS k, j.status AS status ORDER BY k");
  assert.equal(jobs.length, 3);
  assert.deepEqual(jobs.map((j:any)=>j.status), ["pending","pending","pending"]);
});

test("D5.2 repeated pass is idempotent (no duplicate jobs, no downgrade of compatible embedding)", async () => {
  // st-a and st-c from previous test are pending/missing; st-b too. Add a compatible one.
  await seedStatement("st-ok");
  await markAvailable("st-ok");

  const beforeJobs = await q<any>("MATCH (j:Job {kind:'embed'}) RETURN count(j) AS n");
  await rebuildVectorIndexes({ driver: ctx.driver, statements: statements as any, ledger: ledger as any, config, ...target, maxInspected: 100, maxRepairs: 100, pageSize: 10 });
  const afterJobs = await q<any>("MATCH (j:Job {kind:'embed'}) RETURN count(j) AS n");
  // st-a/b/c already had jobs from D5.1; st-ok is compatible-available => no new job.
  assert.equal(Number(afterJobs[0].n), Number(beforeJobs[0].n));
  assert.equal(Number(afterJobs[0].n), 3);

  const ok = (await q<any>("MATCH (s:Statement {id:'st-ok'}) RETURN s.embeddingStatus AS status, s.embedding AS embedding"))[0];
  assert.equal(ok.status, "available");
  assert.deepEqual(ok.embedding, [0.1, 0.2]);
});

test("D5.5 reconciliation does not downgrade embedding that became compatible while scanning", async () => {
  await seedStatement("st-race");
  const realActiveAt = statements.activeAt.bind(statements);
  let paused = false;
  let release!: () => void;
  const releaseP = new Promise<void>((r) => (release = r));
  (statements as any).activeAt = async (filter: any) => {
    const res = await realActiveAt(filter);
    if (!paused && res.some((s: any) => s.id === "st-race")) {
      paused = true;
      await releaseP; // pause after scan returns page containing st-race
    }
    return res;
  };

  const reconP = rebuildVectorIndexes({ driver: ctx.driver, statements: statements as any, ledger: ledger as any, config, ...target, maxInspected: 100, maxRepairs: 100, pageSize: 10 });

  // While reconciliation is paused after scan, make st-race compatible-available.
  await new Promise((r) => setTimeout(r, 100));
  await markAvailable("st-race");
  release();
  const r = await reconP;
  (statements as any).activeAt = realActiveAt;

  const st = (await q<any>("MATCH (s:Statement {id:'st-race'}) RETURN s.embeddingStatus AS status, s.embedding AS embedding"))[0];
  assert.equal(st.status, "available");
  assert.deepEqual(st.embedding, [0.1, 0.2]);
  // If it repaired, it should not have downgraded; repaired count may be 0 or 1 depending on race, but state must be safe.
  assert.ok(r.scanned >= 1);
});

test("D5.6 persisted-state audit: no duplicate embed jobs per work key and compatible embeddings intact", async () => {
  const jobs = await q<any>("MATCH (j:Job {kind:'embed'}) RETURN j.idempotencyKey AS k, collect(j.status) AS statuses, count(j) AS n ORDER BY k");
  for (const row of jobs) {
    assert.equal(Number(row.n), 1, `duplicate job for key ${row.k}`);
  }
  const ok = (await q<any>("MATCH (s:Statement {id:'st-ok'}) RETURN s.embeddingStatus AS status, s.embedding AS embedding"))[0];
  assert.equal(ok.status, "available");
  assert.deepEqual(ok.embedding, [0.1, 0.2]);
});
