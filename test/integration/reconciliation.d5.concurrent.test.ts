import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { freshDatabase, closeDatabase, wipeData, type TestContext } from "./helpers.js";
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

test("D5.3 two concurrent reconciliation invocations converge without duplicate authoritative jobs", async () => {
  for (const id of ["st-c1", "st-c2", "st-c3", "st-c4", "st-ok"]) await seedStatement(id);
  await markAvailable("st-ok");

  // Deterministic overlap: pause both invocations after they have each fetched their first page.
  const realActiveAt = statements.activeAt.bind(statements);
  let calls = 0;
  let release!: () => void;
  const releaseP = new Promise<void>((r) => (release = r));
  let arrived = 0;
  (statements as any).activeAt = async (filter: any) => {
    const res = await realActiveAt(filter);
    calls += 1;
    if (calls <= 2) {
      arrived += 1;
      if (arrived === 2) release();
      await releaseP;
    }
    return res;
  };

  const input = { driver: ctx.driver, statements: statements as any, ledger: ledger as any, config, ...target, maxInspected: 100, maxRepairs: 100, pageSize: 10 };
  const [r1, r2] = await Promise.all([rebuildVectorIndexes(input), rebuildVectorIndexes(input)]);
  (statements as any).activeAt = realActiveAt;

  // Both completed.
  assert.ok(r1.scanned >= 1);
  assert.ok(r2.scanned >= 1);

  // Convergence: exactly one embed job per canonical work key.
  const jobs = await q<any>("MATCH (j:Job {kind:'embed'}) RETURN j.idempotencyKey AS k, count(j) AS n, collect(j.status) AS statuses");
  for (const row of jobs) {
    assert.equal(Number(row.n), 1, `duplicate job for key ${row.k}`);
  }
  // Only missing/incompatible statements (4) should have jobs; st-ok compatible => no job.
  assert.equal(jobs.length, 4);

  // Compatible embedding untouched.
  const ok = (await q<any>("MATCH (s:Statement {id:'st-ok'}) RETURN s.embeddingStatus AS status, s.embedding AS embedding"))[0];
  assert.equal(ok.status, "available");
  assert.deepEqual(ok.embedding, [0.1, 0.2]);

  // No unexpected job statuses from reconciliation itself.
  const bad = await q<any>("MATCH (j:Job {kind:'embed'}) WHERE NOT j.status IN ['pending','running','completed','dead'] RETURN count(j) AS n");
  assert.equal(Number(bad[0].n), 0);
});

