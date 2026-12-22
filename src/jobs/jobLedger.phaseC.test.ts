import { test } from "node:test";
import assert from "node:assert/strict";
import { FencingError } from "../core/errors.js";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { JobWorker } from "./worker.js";

const fixedNow = () => new Date("2026-11-01T00:00:00.000Z");

test("dead same-key enqueue revives job and resets attempts/lease/error for reclaim", async () => {
  const ledger = new InMemoryJobLedger(fixedNow, 120_000, 0);
  const id = ledger.enqueue("embed", { a: 1 }, "k1", { maxAttempts: 1 });
  const claimed = (await ledger.claimNext("w1"))!;
  assert.equal(claimed.id, id);
  // Exhaust attempts => dead.
  const outcome = await ledger.fail(id, claimed.claimGeneration, "w1", "boom");
  assert.equal(outcome, "dead");
  const dead = ledger.job(id)!;
  assert.equal(dead.status, "dead");
  assert.equal(dead.attempts, 1);
  assert.equal(dead.lastError, "boom");

  // Same key enqueue revives.
  const revivedId = ledger.enqueue("embed", { a: 1 }, "k1", { maxAttempts: 1 });
  assert.equal(revivedId, id);
  const revived = ledger.job(id)!;
  assert.equal(revived.status, "pending");
  assert.equal(revived.attempts, 0);
  assert.equal(revived.lastError, null);
  assert.equal(revived.workerId, null);
  assert.equal(revived.leaseUntil, null);
  assert.ok((revived.nextRunAt?.getTime() ?? 0) <= fixedNow().getTime());

  // Revived job is claimable.
  const claimed2 = await ledger.claimNext("w2");
  assert.equal(claimed2?.id, id);
  assert.equal(claimed2?.claimGeneration, claimed.claimGeneration + 1);
});

test("pending/running/completed enqueue with same key is unchanged (no duplicate, no revive)", async () => {
  // Pending: unchanged.
  {
    const ledger = new InMemoryJobLedger(fixedNow, 120_000, 0);
    const pendingId = ledger.enqueue("embed", { p: 1 }, "k-pending", { maxAttempts: 3 });
    const beforePending = { ...ledger.job(pendingId)! };
    const pendingId2 = ledger.enqueue("embed", { p: 2 }, "k-pending", { maxAttempts: 9 });
    assert.equal(pendingId2, pendingId);
    const afterPending = ledger.job(pendingId)!;
    assert.equal(afterPending.status, "pending");
    assert.equal(afterPending.attempts, beforePending.attempts);
    assert.equal(afterPending.maxAttempts, beforePending.maxAttempts);
    assert.equal(ledger.jobs().length, 1);
  }

  // Running: unchanged.
  {
    const ledger = new InMemoryJobLedger(fixedNow, 120_000, 0);
    const runningId = ledger.enqueue("embed", { r: 1 }, "k-running", { maxAttempts: 3 });
    const claimed = (await ledger.claimNext("w1"))!;
    assert.equal(claimed.id, runningId);
    const beforeRunning = { ...ledger.job(runningId)! };
    const runningId2 = ledger.enqueue("embed", { r: 2 }, "k-running", { maxAttempts: 9 });
    assert.equal(runningId2, runningId);
    const afterRunning = ledger.job(runningId)!;
    assert.equal(afterRunning.status, "running");
    assert.equal(afterRunning.workerId, beforeRunning.workerId);
    assert.equal(afterRunning.claimGeneration, beforeRunning.claimGeneration);
    assert.equal(afterRunning.attempts, beforeRunning.attempts);
    assert.equal(ledger.jobs().length, 1);
  }

  // Completed: unchanged.
  {
    const ledger = new InMemoryJobLedger(fixedNow, 120_000, 0);
    const completedId = ledger.enqueue("embed", { c: 1 }, "k-completed", { maxAttempts: 3 });
    const claimedCompleted = (await ledger.claimNext("w1"))!;
    assert.equal(claimedCompleted.id, completedId);
    assert.equal(await ledger.complete(completedId, claimedCompleted.claimGeneration, "w1"), true);
    const beforeCompleted = { ...ledger.job(completedId)! };
    const completedId2 = ledger.enqueue("embed", { c: 2 }, "k-completed", { maxAttempts: 9 });
    assert.equal(completedId2, completedId);
    const afterCompleted = ledger.job(completedId)!;
    assert.equal(afterCompleted.status, "completed");
    assert.equal(afterCompleted.claimGeneration, beforeCompleted.claimGeneration);
    assert.equal(afterCompleted.attempts, beforeCompleted.attempts);
    assert.equal(ledger.jobs().length, 1);
  }
});

test("dead -> revived -> claimed -> completed (recovery path)", async () => {
  const ledger = new InMemoryJobLedger(fixedNow, 120_000, 0);
  const id = ledger.enqueue("embed", { x: 1 }, "k-recover", { maxAttempts: 1 });
  const c1 = (await ledger.claimNext("w1"))!;
  assert.equal(await ledger.fail(id, c1.claimGeneration, "w1", "transient"), "dead");

  const revivedId = ledger.enqueue("embed", { x: 1 }, "k-recover", { maxAttempts: 1 });
  assert.equal(revivedId, id);
  const c2 = (await ledger.claimNext("w2"))!;
  assert.equal(c2.id, id);
  assert.equal(c2.claimGeneration, c1.claimGeneration + 1);

  assert.equal(await ledger.complete(id, c2.claimGeneration, "w2"), true);
  assert.equal(ledger.job(id)!.status, "completed");
});

test("old worker cannot commit after dead-job revival (claim generation fencing)", async () => {
  const ledger = new InMemoryJobLedger(fixedNow, 120_000, 0);
  const id = ledger.enqueue("embed", { x: 1 }, "k-stale", { maxAttempts: 1 });
  const oldClaim = (await ledger.claimNext("w-old"))!;
  assert.equal(await ledger.fail(id, oldClaim.claimGeneration, "w-old", "dead"), "dead");

  // Revive by enqueue (same key) and let a new worker claim.
  ledger.enqueue("embed", { x: 1 }, "k-stale", { maxAttempts: 2 });
  const newClaim = (await ledger.claimNext("w-new"))!;
  assert.equal(newClaim.claimGeneration, oldClaim.claimGeneration + 1);

  // Old worker attempts fenced commit after redrive/revival+reclaim => rejected by fence.
  await assert.rejects(
    () => ledger.commitFencedOutput(id, oldClaim.claimGeneration, "w-old", async () => "bad"),
    (err: unknown) => err instanceof FencingError,
  );
  // Old worker cannot complete/fail either.
  assert.equal(await ledger.complete(id, oldClaim.claimGeneration, "w-old"), false);
  assert.equal(await ledger.fail(id, oldClaim.claimGeneration, "w-old", "late"), "rejected");

  // New owner can still complete.
  assert.equal(await ledger.complete(id, newClaim.claimGeneration, "w-new"), true);
  assert.equal(ledger.job(id)!.status, "completed");
});
test("enqueueInTx also conditionally revives dead same-key jobs", async () => {
  const ledger = new InMemoryJobLedger(fixedNow, 120_000, 0);
  const id = ledger.enqueue("embed", { x: 1 }, "k-tx", { maxAttempts: 1 });
  const c1 = (await ledger.claimNext("w1"))!;
  assert.equal(await ledger.fail(id, c1.claimGeneration, "w1", "dead"), "dead");

  const revivedId = await ledger.enqueueInTx({}, "embed", { x: 1 }, "k-tx", { maxAttempts: 1 });
  assert.equal(revivedId, id);
  assert.equal(ledger.job(id)!.status, "pending");
  assert.equal(ledger.job(id)!.attempts, 0);
});
