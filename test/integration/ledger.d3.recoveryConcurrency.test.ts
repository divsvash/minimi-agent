import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { freshDatabase, closeDatabase, type TestContext } from "./helpers.js";
import { newSession } from "../../src/interfaces/neo4j.js";
import { JobLedger } from "../../src/jobs/ledger.js";
import { FencingError } from "../../src/core/errors.js";

let ctx: TestContext;
let ledger: JobLedger;

before(async () => {
  ctx = await freshDatabase();
  ledger = new JobLedger(ctx.driver, { leaseSeconds: 120, sweepIntervalMs: 30_000 });
});

after(async () => {
  await closeDatabase(ctx);
});

async function q<T = any>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
  const s = newSession(ctx.driver, "READ");
  try {
    const res = await s.run(cypher, params);
    return res.records.map((r) => r.toObject() as T);
  } finally {
    await s.close();
  }
}

async function jobState(id: string) {
  const rows = await q<any>(
    `MATCH (j:Job {id:$id}) RETURN j.id AS id, j.status AS status, j.workerId AS workerId, j.claimGeneration AS claimGeneration,
     j.leaseUntil AS leaseUntil, j.attempts AS attempts, j.maxAttempts AS maxAttempts, j.lastError AS lastError,
     j.nextRunAt AS nextRunAt, j.idempotencyKey AS idempotencyKey`,
    { id },
  );
  return rows[0];
}

async function makeDeadJob(key: string, opts?: { maxAttempts?: number; kind?: string; payload?: unknown }) {
  const maxAttempts = opts?.maxAttempts ?? 2;
  const jobId = await ledger.enqueue(opts?.kind ?? "embed", opts?.payload ?? { key }, key, { maxAttempts });
  let lastClaim: any;
  for (let i = 0; i < maxAttempts; i++) {
    const claimed = await ledger.claimNext("setup-worker");
    assert.ok(claimed, `setup claim ${i + 1} should return job ${jobId}`);
    assert.equal(claimed!.id, jobId);
    lastClaim = claimed;
    const res = await ledger.fail(jobId, claimed!.claimGeneration, "setup-worker", `fail-${i + 1}`);
    if (i < maxAttempts - 1) {
      assert.equal(res, "requeued");
      // Clear real backoff so next setup claim is immediately eligible.
      const s = newSession(ctx.driver, "WRITE");
      try {
        await s.run("MATCH (j:Job {id:$id}) SET j.nextRunAt = datetime() - duration({seconds:5})", { id: jobId });
      } finally {
        await s.close();
      }
    } else {
      assert.equal(res, "dead");
    }
  }
  const st = await jobState(jobId);
  assert.equal(st.status, "dead");
  return { jobId, lastClaim, state: st };
}

test("D3.1 concurrent manual redrive converges to one clean pending job (generation preserved)", async () => {
  const { jobId, state: dead } = await makeDeadJob("d3.1:dead", { maxAttempts: 2 });
  assert.equal(dead.attempts, 2);
  assert.equal(dead.lastError, "fail-2");
  assert.equal(dead.workerId, null);

  const results = await Promise.allSettled(Array.from({ length: 5 }, () => ledger.redrive(jobId)));
  // All calls should succeed (idempotent dead->pending match/update) or be harmless; no corruption.
  const rejected = results.filter((r) => r.status === "rejected");
  assert.deepEqual(rejected, [], `redrive calls should not fail: ${JSON.stringify(rejected)}`);

  const after = await jobState(jobId);
  assert.equal(after.status, "pending");
  assert.equal(after.attempts, 0);
  assert.equal(after.workerId, null);
  assert.equal(after.leaseUntil, null);
  assert.equal(after.lastError, null);
  assert.equal(after.claimGeneration, dead.claimGeneration, "redrive must preserve monotonic claimGeneration");
  assert.ok(after.nextRunAt, "nextRunAt should be set");

  const count = await q<any>("MATCH (j:Job {id:$id}) RETURN count(j) AS n", { id: jobId });
  assert.equal(Number(count[0].n), 1);

  // Job is actually claimable.
  const claimed = await ledger.claimNext("post-redrive-worker");
  assert.ok(claimed);
  assert.equal(claimed!.id, jobId);
  assert.equal(claimed!.claimGeneration, dead.claimGeneration + 1);
  assert.equal(claimed!.attempts, 1); // reset to 0 then claim incremented
});

test("D3.2 manual redrive vs enqueue revival (same key) converge without duplicates", async () => {
  const key = "d3.2:same-key";
  const { jobId, state: dead } = await makeDeadJob(key, { maxAttempts: 2 });

  const [redriveRes, enqueueRes] = await Promise.allSettled([
    ledger.redrive(jobId),
    ledger.enqueue("embed", { key, revived: true }, key, { maxAttempts: 2 }),
  ]);
  assert.equal(redriveRes.status, "fulfilled");
  assert.equal(enqueueRes.status, "fulfilled");
  if (enqueueRes.status === "fulfilled") {
    assert.equal(enqueueRes.value, jobId, "enqueue must return same authoritative job id for same key");
  }

  const rows = await q<any>("MATCH (j:Job {idempotencyKey:$key}) RETURN j.id AS id, j.status AS status, j.attempts AS attempts, j.workerId AS workerId, j.leaseUntil AS leaseUntil, j.lastError AS lastError, j.claimGeneration AS claimGeneration", { key });
  assert.equal(rows.length, 1, "no duplicate Job node for same idempotency key");
  const row = rows[0];
  assert.equal(row.id, jobId);
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 0);
  assert.equal(row.workerId, null);
  assert.equal(row.leaseUntil, null);
  assert.equal(row.lastError, null);
  assert.equal(row.claimGeneration, dead.claimGeneration, "generation must never decrease");

  // Claim works once.
  const c1 = await ledger.claimNext("d3.2-worker");
  assert.ok(c1);
  assert.equal(c1!.id, jobId);
  assert.equal(c1!.claimGeneration, dead.claimGeneration + 1);
  const c2 = await ledger.claimNext("d3.2-worker2");
  assert.equal(c2, null, "no second claimable copy");
});

test("D3.3 recovery vs claim: no claim while dead; at most one winner after recovery", async () => {
  const key = "d3.3:race";
  const { jobId, state: dead } = await makeDeadJob(key, { maxAttempts: 1 });
  assert.equal(dead.status, "dead");

  // Race redrive against multiple claim attempts.
  const workers = ["c1", "c2", "c3", "c4"];
  const ops = await Promise.all(workers.map(async (w) => {
    // Interleave some redrives and claims.
    if (w === "c1") {
      await ledger.redrive(jobId);
      return { type: "redrive" as const, worker: w, result: null };
    }
    const claimed = await ledger.claimNext(w);
    return { type: "claim" as const, worker: w, result: claimed };
  }));

  const claimWins = ops.filter((o) => o.type === "claim" && o.result !== null);
  // At most one worker can own it.
  assert.ok(claimWins.length <= 1, `expected <=1 claim winner, got ${JSON.stringify(claimWins)}`);

  const after = await jobState(jobId);
  if (claimWins.length === 1) {
    const win = claimWins[0] as any;
    assert.equal(after.status, "running");
    assert.equal(after.workerId, win.worker);
    assert.equal(after.claimGeneration, dead.claimGeneration + 1);
    assert.equal(after.attempts, 1, "one successful claim only");
    assert.equal(win.result.claimGeneration, after.claimGeneration);
    assert.equal(win.result.workerId ?? win.worker, after.workerId); // WorkerJob has no workerId; DB is authoritative
  } else {
    // No one claimed before/after redrive in this timing; job should be pending (redriven) not dead.
    assert.equal(after.status, "pending");
    assert.equal(after.attempts, 0);
    assert.equal(after.workerId, null);
    const claimed = await ledger.claimNext("late-claimer");
    assert.ok(claimed);
    assert.equal(claimed!.claimGeneration, dead.claimGeneration + 1);
  }

  // Never dead-and-owned.
  const bad = await q<any>("MATCH (j:Job {id:$id}) WHERE j.status='dead' AND j.workerId IS NOT NULL RETURN count(j) AS n", { id: jobId });
  assert.equal(Number(bad[0].n), 0);
});

test("D3.4a recovery happened but no new claim yet: old generation rejected by fencing", async () => {
  const { jobId, lastClaim } = await makeDeadJob("d3.4a", { maxAttempts: 1 });
  const oldGen = lastClaim.claimGeneration;
  const oldWorker = "setup-worker";

  await ledger.redrive(jobId);
  const revived = await jobState(jobId);
  assert.equal(revived.status, "pending");
  assert.equal(revived.claimGeneration, oldGen); // preserved

  // Old worker tries protected ops against now-pending job (no new claim yet).
  await assert.rejects(
    () => ledger.commitFencedOutput(jobId, oldGen, oldWorker, async (tx) => {
      await tx.run("CREATE (n:D3SideEffect {jobId:$jobId, marker:'stale-a'})", { jobId });
    }),
    (err: unknown) => err instanceof FencingError,
  );
  assert.equal(await ledger.complete(jobId, oldGen, oldWorker), false);
  assert.equal(await ledger.fail(jobId, oldGen, oldWorker, "stale-fail"), "rejected");
  assert.equal(await ledger.renewLease(jobId, oldGen, oldWorker), false);

  const side = await q<any>("MATCH (n:D3SideEffect {jobId:$jobId}) RETURN count(n) AS n", { jobId });
  assert.equal(Number(side[0].n), 0);
  const after = await jobState(jobId);
  assert.equal(after.status, "pending"); // recovery state preserved
  assert.equal(after.attempts, 0);
  assert.equal(after.lastError, null);

  // Cleanup: claim and complete so leftover pending job doesn't interfere with later tests.
  const cleanup = await ledger.claimNext("cleanup-worker");
  assert.ok(cleanup);
  assert.equal(cleanup!.id, jobId);
  assert.equal(await ledger.complete(jobId, cleanup!.claimGeneration, "cleanup-worker"), true);
});

test("D3.4b old worker rejected after recovery and newer-generation claim", async () => {
  const { jobId, lastClaim } = await makeDeadJob("d3.4b", { maxAttempts: 1 });
  const oldGen = lastClaim.claimGeneration;
  const oldWorker = "setup-worker";

  await ledger.redrive(jobId);
  const newClaim = await ledger.claimNext("new-worker");
  assert.ok(newClaim);
  assert.equal(newClaim!.claimGeneration, oldGen + 1);
  const beforeStale = await jobState(jobId);

  await assert.rejects(
    () => ledger.commitFencedOutput(jobId, oldGen, oldWorker, async (tx) => {
      await tx.run("CREATE (n:D3SideEffect {jobId:$jobId, marker:'stale-b'})", { jobId });
    }),
    (err: unknown) => err instanceof FencingError,
  );
  assert.equal(await ledger.complete(jobId, oldGen, oldWorker), false);
  assert.equal(await ledger.fail(jobId, oldGen, oldWorker, "stale-fail"), "rejected");
  assert.equal(await ledger.renewLease(jobId, oldGen, oldWorker), false);

  const side = await q<any>("MATCH (n:D3SideEffect {jobId:$jobId}) RETURN count(n) AS n", { jobId });
  assert.equal(Number(side[0].n), 0);
  const after = await jobState(jobId);
  assert.equal(after.status, "running");
  assert.equal(after.workerId, "new-worker");
  assert.equal(after.claimGeneration, beforeStale.claimGeneration);
  assert.equal(after.attempts, beforeStale.attempts);
  assert.equal(after.lastError, beforeStale.lastError);
});
