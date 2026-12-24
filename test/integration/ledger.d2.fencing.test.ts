import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { freshDatabase, closeDatabase, expireLease, type TestContext } from "./helpers.js";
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
    `MATCH (j:Job {id:$id}) RETURN j.status AS status, j.workerId AS workerId, j.claimGeneration AS claimGeneration,
     j.leaseUntil AS leaseUntil, j.attempts AS attempts, j.maxAttempts AS maxAttempts, j.lastError AS lastError`,
    { id },
  );
  return rows[0];
}

async function waitServerLeaseExpired(id: string, timeoutMs = 10_000) {
  const s = newSession(ctx.driver, "READ");
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { records } = await s.run("MATCH (j:Job {id:$id}) RETURN (j.leaseUntil < datetime()) AS expired", { id });
      if (records[0]?.get("expired") === true) return;
      if (Date.now() > deadline) throw new Error("lease did not expire server-side in time");
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    await s.close();
  }
}

test("D2.1 stale completion after reclaim is rejected and does not mutate owner state", async () => {
  const jobId = await ledger.enqueue("embed", { t: "d2.1" }, "d2.1");
  const a = (await ledger.claimNext("worker-a"))!;
  const gen1 = a.claimGeneration;
  const beforeReclaim = await jobState(jobId);

  await expireLease(ctx, jobId);
  await ledger.sweep();
  const b = (await ledger.claimNext("worker-b"))!;
  assert.equal(b.claimGeneration, gen1 + 1);

  const beforeStale = await jobState(jobId);
  const result = await ledger.complete(jobId, gen1, "worker-a");
  assert.equal(result, false, "stale completion must be rejected");
  const after = await jobState(jobId);

  assert.equal(after.status, "running");
  assert.equal(after.workerId, "worker-b");
  assert.equal(after.claimGeneration, beforeStale.claimGeneration);
  assert.equal(after.attempts, beforeStale.attempts);
  assert.equal(after.lastError, beforeStale.lastError);
  // Lease should remain worker-b's lease (not cleared/changed by stale worker).
  assert.ok(after.leaseUntil);
  assert.equal(String(after.leaseUntil), String(beforeStale.leaseUntil));
  assert.notEqual(beforeReclaim.workerId, after.workerId);
});

test("D2.2 stale failure after reclaim is rejected and does not overwrite current owner/state", async () => {
  const jobId = await ledger.enqueue("embed", { t: "d2.2" }, "d2.2", { maxAttempts: 5 });
  const a = (await ledger.claimNext("worker-a"))!;
  const gen1 = a.claimGeneration;

  await expireLease(ctx, jobId);
  await ledger.sweep();
  const b = (await ledger.claimNext("worker-b"))!;
  assert.equal(b.claimGeneration, gen1 + 1);
  const beforeStale = await jobState(jobId);

  const result = await ledger.fail(jobId, gen1, "worker-a", "stale-error-should-not-land");
  assert.equal(result, "rejected");
  const after = await jobState(jobId);

  assert.equal(after.status, "running");
  assert.equal(after.workerId, "worker-b");
  assert.equal(after.claimGeneration, beforeStale.claimGeneration);
  assert.equal(after.attempts, beforeStale.attempts);
  assert.equal(after.lastError, beforeStale.lastError);
  assert.equal(String(after.leaseUntil), String(beforeStale.leaseUntil));

  // Current owner can still fail/transition normally.
  const ownerFail = await ledger.fail(jobId, b.claimGeneration, "worker-b", "real-error");
  assert.equal(ownerFail, "requeued");
  const afterOwner = await jobState(jobId);
  assert.equal(afterOwner.status, "pending");
  assert.equal(afterOwner.lastError, "real-error");
  assert.equal(afterOwner.workerId, null);
});

test("D2.2b stale commitFencedOutput after reclaim throws and leaves no partial side effects", async () => {
  const jobId = await ledger.enqueue("embed", { t: "d2.2b" }, "d2.2b");
  const a = (await ledger.claimNext("worker-a"))!;
  const gen1 = a.claimGeneration;
  await expireLease(ctx, jobId);
  await ledger.sweep();
  const b = (await ledger.claimNext("worker-b"))!;
  const before = await jobState(jobId);

  await assert.rejects(
    () => ledger.commitFencedOutput(jobId, gen1, "worker-a", async (tx) => {
      await tx.run("CREATE (n:D2SideEffect {jobId:$jobId, marker:'stale'})", { jobId });
    }),
    (err: unknown) => err instanceof FencingError,
  );

  const after = await jobState(jobId);
  assert.equal(after.status, "running");
  assert.equal(after.workerId, "worker-b");
  assert.equal(after.claimGeneration, before.claimGeneration);
  assert.equal(after.attempts, before.attempts);
  const sideEffects = await q<any>("MATCH (n:D2SideEffect {jobId:$jobId}) RETURN count(n) AS n", { jobId });
  assert.equal(Number(sideEffects[0].n), 0, "stale fenced callback must not persist side effects");
});

test("D2.3 stale heartbeat after reclaim is rejected and owner lease remains authoritative", async () => {
  const jobId = await ledger.enqueue("embed", { t: "d2.3" }, "d2.3");
  const a = (await ledger.claimNext("worker-a"))!;
  const gen1 = a.claimGeneration;
  await expireLease(ctx, jobId);
  await ledger.sweep();
  const b = (await ledger.claimNext("worker-b"))!;
  const before = await jobState(jobId);

  const renewed = await ledger.renewLease(jobId, gen1, "worker-a");
  assert.equal(renewed, false);
  const after = await jobState(jobId);

  assert.equal(after.status, "running");
  assert.equal(after.workerId, "worker-b");
  assert.equal(after.claimGeneration, before.claimGeneration);
  assert.equal(after.attempts, before.attempts);
  assert.equal(String(after.leaseUntil), String(before.leaseUntil));
});
