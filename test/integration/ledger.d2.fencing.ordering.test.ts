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

test("D2.4A lock-first serialization: A's fenced mutation commits; B's reclaim serializes behind lock", async () => {
  // Short lease so it can expire naturally while A holds lock.
  let sweepScanComplete!: () => void;
  const sweepScanDone = new Promise<void>((r) => (sweepScanComplete = r));
  const shortLedger = new JobLedger(ctx.driver, { leaseSeconds: 1, sweepIntervalMs: 30_000 }, {
    afterSweepScan: () => sweepScanComplete(),
  });

  const jobId = await ledger.enqueue("embed", { t: "d2.4a" }, "d2.4a");
  const a = (await shortLedger.claimNext("worker-a"))!;
  const gen1 = a.claimGeneration;

  let releaseA!: () => void;
  let fencePassed!: () => void;
  const fencePassedPromise = new Promise<void>((r) => (fencePassed = r));
  const releaseAPromise = new Promise<void>((r) => (releaseA = r));

  const gatedLedger = new JobLedger(ctx.driver, { leaseSeconds: 1, sweepIntervalMs: 30_000 }, {
    afterFenceCheck: async () => {
      fencePassed();
      await releaseAPromise;
    },
  });

  const aWrite = gatedLedger.commitFencedOutput(jobId, gen1, "worker-a", async (tx) => {
    await tx.run("CREATE (n:D2SideEffect {jobId:$jobId, marker:'a-committed', gen:$gen})", { jobId, gen: gen1 });
  });

  await fencePassedPromise; // A holds lock and has passed fence

  await waitServerLeaseExpired(jobId);

  const sweepPromise = shortLedger.sweep();
  await sweepScanDone; // sweep scanned and is about to contend on lock
  const early = await Promise.race([
    sweepPromise.then(() => "done" as const),
    new Promise<"pending">((r) => setTimeout(() => r("pending"), 300)),
  ]);
  assert.equal(early, "pending", "reclaim/sweep must serialize behind A's lock");

  releaseA();
  await aWrite; // A's protected transaction commits (serialized ownership)
  const sweepResult = await sweepPromise;
  assert.equal(sweepResult.requeued, 1);

  const sideEffects = await q<any>("MATCH (n:D2SideEffect {jobId:$jobId, marker:'a-committed'}) RETURN count(n) AS n", { jobId });
  assert.equal(Number(sideEffects[0].n), 1, "A's protected mutation must persist exactly once");

  const after = await jobState(jobId);
  // After A committed (job still running state from A's fenced tx context) and sweep requeued expired job, job should be pending.
  assert.equal(after.status, "pending");
  assert.equal(after.workerId, null);
  assert.equal(after.claimGeneration, gen1);
  assert.equal(after.lastError, "lease expired (reclaimed by sweeper)");
});

test("D2.4B reclaim-first: B reclaims before A protected mutation; A is rejected on every mutation path", async () => {
  // commitFencedOutput
  {
    const jobId = await ledger.enqueue("embed", { t: "d2.4b-commit" }, "d2.4b-commit");
    const a = (await ledger.claimNext("worker-a"))!;
    await expireLease(ctx, jobId);
    await ledger.sweep();
    const b = (await ledger.claimNext("worker-b"))!;
    await assert.rejects(
      () => ledger.commitFencedOutput(jobId, a.claimGeneration, "worker-a", async (tx) => {
        await tx.run("CREATE (n:D2SideEffect {jobId:$jobId, marker:'stale-b'})", { jobId });
      }),
      (err: unknown) => err instanceof FencingError,
    );
    const side = await q<any>("MATCH (n:D2SideEffect {jobId:$jobId}) RETURN count(n) AS n", { jobId });
    assert.equal(Number(side[0].n), 0);
    const st = await jobState(jobId);
    assert.equal(st.workerId, "worker-b");
    assert.equal(st.claimGeneration, b.claimGeneration);
  }

  // complete
  {
    const jobId = await ledger.enqueue("embed", { t: "d2.4b-complete" }, "d2.4b-complete");
    const a = (await ledger.claimNext("worker-a"))!;
    await expireLease(ctx, jobId);
    await ledger.sweep();
    const b = (await ledger.claimNext("worker-b"))!;
    assert.equal(await ledger.complete(jobId, a.claimGeneration, "worker-a"), false);
    const st = await jobState(jobId);
    assert.equal(st.status, "running");
    assert.equal(st.workerId, "worker-b");
    assert.equal(st.claimGeneration, b.claimGeneration);
  }

  // fail
  {
    const jobId = await ledger.enqueue("embed", { t: "d2.4b-fail" }, "d2.4b-fail", { maxAttempts: 5 });
    const a = (await ledger.claimNext("worker-a"))!;
    await expireLease(ctx, jobId);
    await ledger.sweep();
    const b = (await ledger.claimNext("worker-b"))!;
    const before = await jobState(jobId); // includes sweeper lastError
    assert.equal(await ledger.fail(jobId, a.claimGeneration, "worker-a", "stale"), "rejected");
    const st = await jobState(jobId);
    assert.equal(st.status, "running");
    assert.equal(st.workerId, "worker-b");
    assert.equal(st.claimGeneration, b.claimGeneration);
    assert.equal(st.lastError, before.lastError); // stale fail must not overwrite
    assert.notEqual(st.lastError, "stale");
  }

  // renewLease
  {
    const jobId = await ledger.enqueue("embed", { t: "d2.4b-renew" }, "d2.4b-renew");
    const a = (await ledger.claimNext("worker-a"))!;
    await expireLease(ctx, jobId);
    await ledger.sweep();
    const b = (await ledger.claimNext("worker-b"))!;
    const before = await jobState(jobId);
    assert.equal(await ledger.renewLease(jobId, a.claimGeneration, "worker-a"), false);
    const st = await jobState(jobId);
    assert.equal(st.workerId, "worker-b");
    assert.equal(st.claimGeneration, b.claimGeneration);
    assert.equal(String(st.leaseUntil), String(before.leaseUntil));
  }
});
