import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { freshDatabase, closeDatabase, expireLease, type TestContext } from "./helpers.js";
import { newSession } from "../../src/interfaces/neo4j.js";
import { JobLedger } from "../../src/jobs/ledger.js";

let ctx: TestContext;
let ledger: JobLedger;

before(async () => {
  ctx = await freshDatabase();
  ledger = new JobLedger(ctx.driver, { leaseSeconds: 120, sweepIntervalMs: 30_000 });
});

after(async () => {
  await closeDatabase(ctx);
});

async function q<T = unknown>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
  const s = newSession(ctx.driver, "READ");
  try {
    const res = await s.run(cypher, params);
    return res.records.map((r) => r.toObject() as T);
  } finally {
    await s.close();
  }
}

test("D1.1 simultaneous claims on one pending job yield one owner and one generation increment", async () => {
  const jobId = await ledger.enqueue("embed", { n: 1 }, "d1.1:one-job");

  const results = await Promise.all([ledger.claimNext("wA"), ledger.claimNext("wB")]);
  const winners = results.filter((r) => r !== null);
  const losers = results.filter((r) => r === null);

  assert.equal(winners.length, 1, `expected exactly 1 winner, got ${JSON.stringify(results)}`);
  assert.equal(losers.length, 1);
  assert.equal(winners[0]!.id, jobId);
  assert.equal(winners[0]!.claimGeneration, 1);
  assert.equal(winners[0]!.attempts, 1);

  const rows = await q<any>("MATCH (j:Job {id:$id}) RETURN j.status AS status, j.claimGeneration AS claimGeneration, j.attempts AS attempts, j.workerId AS workerId, j.leaseUntil IS NOT NULL AS hasLease", { id: jobId });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { status: "running", claimGeneration: 1, attempts: 1, workerId: winners[0]!.workerId, hasLease: true });

  // No duplicate job nodes/ownership artifacts.
  const count = await q<any>("MATCH (j:Job {id:$id}) RETURN count(j) AS n", { id: jobId });
  assert.equal(Number(count[0].n), 1);
});

test("D1.2 multiple workers over multiple jobs produce unique ownership and consistent final state", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push(await ledger.enqueue("embed", { i }, `d1.2:${i}`));

  const claims: Array<{ worker: string; jobId: string; gen: number }> = [];
  const claimAll = async (worker: string) => {
    for (;;) {
      const job = await ledger.claimNext(worker);
      if (!job) return;
      claims.push({ worker, jobId: job.id, gen: job.claimGeneration });
    }
  };
  await Promise.all(Array.from({ length: 6 }, (_, i) => claimAll(`worker-${i}`)));

  assert.equal(claims.length, 12);
  assert.equal(new Set(claims.map((c) => c.jobId)).size, 12);
  for (const c of claims) assert.equal(c.gen, 1, "first claim should be generation 1");

  const rows = await q<any>("MATCH (j:Job) WHERE j.id IN $ids RETURN j.id AS id, j.status AS status, j.claimGeneration AS claimGeneration, j.attempts AS attempts, j.workerId AS workerId ORDER BY j.id", { ids });
  assert.equal(rows.length, 12);
  for (const row of rows) {
    assert.equal(row.status, "running");
    assert.equal(row.claimGeneration, 1);
    assert.equal(row.attempts, 1);
    assert.match(String(row.workerId), /^worker-\d$/);
  }
});

test("D1.3 expired-lease reclamation gives at most one new owner and one generation increment", async () => {
  const jobId = await ledger.enqueue("embed", { n: 3 }, "d1.3:expired");
  const first = await ledger.claimNext("owner-a");
  assert.ok(first);
  assert.equal(first!.claimGeneration, 1);
  await expireLease(ctx, jobId);

  // Concurrent reclaim attempts: each tries sweep then claim.
  const attempts = await Promise.all(
    ["b1", "b2", "b3", "b4"].map(async (worker) => {
      await ledger.sweep();
      const claimed = await ledger.claimNext(worker);
      return { worker, claimed };
    }),
  );

  const winners = attempts.filter((a) => a.claimed !== null);
  assert.equal(winners.length, 1, `expected one reclaim winner, got ${JSON.stringify(attempts.map(a => ({ w: a.worker, id: a.claimed?.id, gen: a.claimed?.claimGeneration })))}`);
  assert.equal(winners[0]!.claimed!.id, jobId);
  assert.equal(winners[0]!.claimed!.claimGeneration, 2);

  const rows = await q<any>("MATCH (j:Job {id:$id}) RETURN j.status AS status, j.claimGeneration AS claimGeneration, j.attempts AS attempts, j.workerId AS workerId", { id: jobId });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "running");
  assert.equal(rows[0].claimGeneration, 2);
  assert.equal(rows[0].attempts, 2); // original claim + reclaim claim
  assert.equal(rows[0].workerId, winners[0]!.worker);
});

test("D1.4 valid lease is not stolen by concurrent claim attempts", async () => {
  const jobId = await ledger.enqueue("embed", { n: 4 }, "d1.4:valid-lease");
  const first = await ledger.claimNext("owner-a");
  assert.ok(first);

  const before = await q<any>("MATCH (j:Job {id:$id}) RETURN j.status AS status, j.claimGeneration AS claimGeneration, j.attempts AS attempts, j.workerId AS workerId, j.leaseUntil AS leaseUntil", { id: jobId });

  // No sweep/expiry; concurrent contenders try to claim.
  const contenders = await Promise.all(["x1", "x2", "x3", "x4"].map((w) => ledger.claimNext(w)));
  assert.deepEqual(contenders, [null, null, null, null]);

  const after = await q<any>("MATCH (j:Job {id:$id}) RETURN j.status AS status, j.claimGeneration AS claimGeneration, j.attempts AS attempts, j.workerId AS workerId, j.leaseUntil AS leaseUntil", { id: jobId });
  assert.equal(after.length, 1);
  assert.equal(after[0].status, before[0].status);
  assert.equal(after[0].claimGeneration, before[0].claimGeneration);
  assert.equal(after[0].attempts, before[0].attempts);
  assert.equal(after[0].workerId, before[0].workerId);
  // leaseUntil may be same object representation; presence/owner is the key invariant.
});
