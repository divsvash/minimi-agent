import type { Driver, Record as Neo4jRecord, Session } from "neo4j-driver";
import { newSession } from "../interfaces/neo4j.js";
import { FencingError } from "../core/errors.js";
import { ids } from "../core/ids.js";

export type JobStatus = "pending" | "running" | "completed" | "dead";

export interface Job {
  id: string;
  kind: string;
  idempotencyKey: string;
  payloadJson: string;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  claimGeneration: number;
  workerId: string | null;
  leaseUntil: Date | null;
  nextRunAt: Date | null;
  lastError: string | null;
  createdAt?: Date;
}

export interface EnqueueOptions {
  maxAttempts?: number;
  nextRunAt?: Date;
}

export interface LedgerConfig {
  leaseSeconds: number;
  sweepIntervalMs: number;
}

/** Test-only instrumentation hook — undefined in production. */
export interface LedgerTestHooks {
  /** Called inside the fenced transaction AFTER the fence passes, BEFORE any write. */
  afterFenceCheck?: () => Promise<void>;
  /** Called inside sweep() AFTER the expired-job scan completes, BEFORE the per-job
   *  lock+recheck transactions are attempted. Lets tests coordinate on exactly the
   *  point where the sweeper contends on a Job lock. */
  afterSweepScan?: () => Promise<void> | void;
}

const DEFAULTS: LedgerConfig = { leaseSeconds: 120, sweepIntervalMs: 30_000 };

function toJob(r: Neo4jRecord): Job {
  const j = r.get("j").properties;
  const asDate = (v: unknown): Date | null =>
    v == null ? null : new Date(String(v));
  return {
    id: j.id,
    kind: j.kind,
    idempotencyKey: j.idempotencyKey,
    payloadJson: j.payloadJson,
    status: j.status,
    attempts: j.attempts,
    maxAttempts: j.maxAttempts,
    claimGeneration: j.claimGeneration ?? 0,
    workerId: j.workerId ?? null,
    leaseUntil: asDate(j.leaseUntil),
    nextRunAt: asDate(j.nextRunAt),
    lastError: j.lastError ?? null,
    createdAt: asDate(j.createdAt) ?? undefined,
  };
}

/**
 * Neo4j-backed job ledger (ADR-010).
 *
 * Claiming (single write transaction, one worker wins):
 *   1. read one pending candidate  2. write-lock the node  3. re-check eligibility
 *   4. claim + claimGeneration++ committed atomically.
 * Completion and ALL durable outputs require status='running' AND claimGeneration AND
 * leaseUntil > now() — evaluated at fence time, inside the transaction that holds the
 * job's write lock. Ownership is SERIALIZED, not wall-clock-revoked: a transaction that
 * passes the fence and holds the lock owns the operation until COMMIT — if the lease
 * expires while it is open, its writes still commit. Expiry only makes the job eligible
 * for reclaim; the reclaimer queues behind the lock, so fenced holder and sweeper can
 * never both win. See ADR-010.
 * External/multi-step effects use generation-scoped provisional output + fenced promotion.
 */
export class JobLedger {
  constructor(
    private readonly driver: Driver,
    private readonly cfg: LedgerConfig = DEFAULTS,
    private readonly testHooks?: LedgerTestHooks,
  ) {}

  /** Idempotent enqueue (unique idempotencyKey; MERGE ON CREATE). Returns the job id. */
  async enqueue(
    kind: string,
    payload: unknown,
    idempotencyKey: string,
    opts: EnqueueOptions = {},
  ): Promise<string> {
    const session = newSession(this.driver, "WRITE");
    try {
      return await session.executeWrite((tx) => this.enqueueInTx(tx, kind, payload, idempotencyKey, opts));
    } finally {
      await session.close();
    }
  }

  /** Enqueue a child job inside the caller's fenced transaction (ADR-010). */
  async enqueueInTx(
    tx: import("neo4j-driver").ManagedTransaction,
    kind: string,
    payload: unknown,
    idempotencyKey: string,
    opts: EnqueueOptions = {},
  ): Promise<string> {
    // Default nextRunAt is backdated a few seconds: a new job must be eligible
    // immediately even if the Neo4j host clock drifts backwards briefly.
    // ON MATCH is conditional: only dead jobs are revived automatically.
    // Pending/running/completed are left untouched (no duplicate active work,
    // no unnecessary completed-job revival). Revive resets attempts/error/lease/
    // worker/nextRunAt so an exhausted dead job is claimable again; claimGeneration
    // is preserved (monotonic) and the next claim increments it, invalidating any
    // previous worker generation.
    const { records } = await tx.run(
      `MERGE (j:Job {idempotencyKey: $key})
       ON CREATE SET j.id = $id, j.kind = $kind, j.payloadJson = $payload,
                     j.status = 'pending', j.attempts = 0,
                     j.maxAttempts = $maxAttempts, j.claimGeneration = 0,
                     j.nextRunAt = coalesce(datetime($nextRunAt), datetime() - duration({seconds: 5})),
                     j.createdAt = datetime()
       ON MATCH SET j.status = CASE WHEN j.status = 'dead' THEN 'pending' ELSE j.status END,
                    j.attempts = CASE WHEN j.status = 'dead' THEN 0 ELSE j.attempts END,
                    j.workerId = CASE WHEN j.status = 'dead' THEN null ELSE j.workerId END,
                    j.leaseUntil = CASE WHEN j.status = 'dead' THEN null ELSE j.leaseUntil END,
                    j.lastError = CASE WHEN j.status = 'dead' THEN null ELSE j.lastError END,
                    j.nextRunAt = CASE WHEN j.status = 'dead'
                      THEN coalesce(datetime($nextRunAt), datetime() - duration({seconds: 5}))
                      ELSE j.nextRunAt END
       RETURN j.id AS id`,
      {
        key: idempotencyKey,
        id: ids.uuid(),
        kind,
        payload: JSON.stringify(payload),
        maxAttempts: opts.maxAttempts ?? 5,
        nextRunAt: opts.nextRunAt?.toISOString() ?? null,
      },
    );
    return records[0]!.get("id");
  }

  /** Claim the next eligible job. Returns null when the queue is empty. */
  async claimNext(workerId: string): Promise<Job | null> {
    const tried = new Set<string>();
    // Each round either claims a job or retires one already-claimed candidate, so
    // the loop terminates. maxRounds is only a backstop against pathological
    // enqueue/claim churn — 16 was far too small and starved claimers under load.
    const maxRounds = 10_000;
    for (let round = 0; round < maxRounds; round++) {
      const session = newSession(this.driver, "WRITE");
      try {
        type ClaimResult =
          | { ok: true; job: Job }
          | { ok: false; candidateId: string }
          | null;
        const result: ClaimResult = await session.executeWrite(async (tx) => {
          const cand = await tx.run(
            `MATCH (j:Job) WHERE j.status = 'pending' AND j.nextRunAt <= datetime()
               AND NOT j.id IN $tried
             RETURN j.id AS id ORDER BY j.nextRunAt ASC LIMIT 1`,
            { tried: [...tried] },
          );
          const candidateId: string | undefined = cand.records[0]?.get("id");
          if (!candidateId) return null; // queue empty for us

          // 2. acquire the write lock on this node
          await tx.run(`MATCH (j:Job {id: $id}) SET j._lock = $workerId`, {
            id: candidateId,
            workerId,
          });

          // 3. re-check eligibility AFTER the lock — the correctness hinge
          const re = await tx.run(
            `MATCH (j:Job {id: $id})
             WHERE j.status = 'pending' AND j.nextRunAt <= datetime()
             RETURN j.id AS id`,
            { id: candidateId },
          );
          if (re.records.length === 0) {
            await tx.run(
              `MATCH (j:Job {id: $id}) REMOVE j._lock`,
              { id: candidateId },
            );
            return { ok: false, candidateId } as const;
          }

          // 4. claim — same transaction, generation fence
          const claimed = await tx.run(
            `MATCH (j:Job {id: $id})
             SET j.status = 'running', j.workerId = $workerId,
                 j.leaseUntil = datetime() + duration({seconds: $leaseSeconds}),
                 j.attempts = j.attempts + 1,
                 j.claimGeneration = coalesce(j.claimGeneration, 0) + 1
             REMOVE j._lock
             RETURN j`,
            { id: candidateId, workerId, leaseSeconds: this.cfg.leaseSeconds },
          );
          return { ok: true, job: toJob(claimed.records[0]!) } as const;
        });

        if (result === null) return null;
        if (result.ok) return result.job;
        tried.add(result.candidateId); // lost the race — try another candidate
      } finally {
        await session.close();
      }
    }
    return null;
  }

  /**
   * Acquire the Job write lock and re-validate ownership INSIDE the same
   * transaction (ADR-010). A concurrent sweeper/reclaimer cannot interpose
   * between our check and our writes: we hold the node's write lock from
   * before the re-check until COMMIT. If the lease expires while this
   * transaction is open, our writes still commit — the reclaimer waits on
   * the lock and re-validates afterwards (serialized ownership, ADR-010).
   * Throws FencingError on loss.
   */
  private async lockAndFence(
    tx: import("neo4j-driver").ManagedTransaction,
    jobId: string,
    claimGeneration: number,
    workerId: string,
    requireLease = true,
  ): Promise<{ attempts: number; maxAttempts: number }> {
    // 1. write-lock the node — serializes against ALL other writers of this job
    await tx.run(`MATCH (j:Job {id: $id}) SET j._lock = $workerId`, {
      id: jobId,
      workerId,
    });
    // 2. re-check after acquiring the lock — eligibility may have changed
    const fence = await tx.run(
      `MATCH (j:Job {id: $id})
       WHERE j.status = 'running' AND j.claimGeneration = $gen
         ${requireLease ? "AND j.leaseUntil > datetime()" : ""}
       RETURN j.attempts AS attempts, j.maxAttempts AS maxAttempts`,
      { id: jobId, gen: claimGeneration },
    );
    if (fence.records.length === 0) {
      await tx.run(`MATCH (j:Job {id: $id}) REMOVE j._lock`, { id: jobId });
      throw new FencingError();
    }
    return {
      attempts: fence.records[0]!.get("attempts") as number,
      maxAttempts: fence.records[0]!.get("maxAttempts") as number,
    };
  }

  /** Remove the transient lock artifact at the end of a fenced transaction. */
  private async unlock(tx: import("neo4j-driver").ManagedTransaction, jobId: string): Promise<void> {
    await tx.run(`MATCH (j:Job {id: $id}) REMOVE j._lock`, { id: jobId });
  }

  /** Heartbeat: extend the lease while working. Succeeds only for the current owner. */
  async renewLease(jobId: string, claimGeneration: number, workerId: string): Promise<boolean> {
    const session = newSession(this.driver, "WRITE");
    try {
      return await session.executeWrite(async (tx) => {
        try {
          await this.lockAndFence(tx, jobId, claimGeneration, workerId);
        } catch (err) {
          if (err instanceof FencingError) return false;
          throw err; // infrastructure failures must not masquerade as stale-owner rejection
        }
        await this.testHooks?.afterFenceCheck?.();
        await tx.run(
          `MATCH (j:Job {id: $id}) SET j.leaseUntil = datetime() + duration({seconds: $leaseSeconds})`,
          { id: jobId, leaseSeconds: this.cfg.leaseSeconds },
        );
        await this.unlock(tx, jobId);
        return true;
      });
    } finally {
      await session.close();
    }
  }

  /**
   * Commit a durable output inside the same fenced transaction as its validation.
   * `write` receives the open transaction; throwing aborts without side effects.
   * Throws FencingError when the job is no longer owned by this generation/lease.
   */
  async commitFencedOutput<T>(
    jobId: string,
    claimGeneration: number,
    workerId: string,
    write: (tx: import("neo4j-driver").ManagedTransaction) => Promise<T>,
  ): Promise<T> {
    const session = newSession(this.driver, "WRITE");
    try {
      return await session.executeWrite(async (tx) => {
        await this.lockAndFence(tx, jobId, claimGeneration, workerId);
        await this.testHooks?.afterFenceCheck?.();
        try {
          return await write(tx);
        } finally {
          await this.unlock(tx, jobId);
        }
      });
    } finally {
      await session.close();
    }
  }

  /**
   * Provisional outputs (invisible until fenced promotion):
   * inside `commitFencedOutput`, the handler creates nodes labeled ONLY `:Provisional`
   * with `_targetLabels: ['SomeLabel']` and props incl. jobId + claimGeneration.
   * They are invisible to any query matching (:SomeLabel). `complete()` promotes them
   * via apoc.create.addLabels in the same fenced transaction — after promotion they match,
   * before it they do not. `sweep()` reaps provisionals whose owning job is no longer
   * running under the same generation.
   */
  /** Fenced completion; promotes provisional outputs of THIS generation. */
  async complete(
    jobId: string,
    claimGeneration: number,
    workerId: string,
  ): Promise<boolean> {
    const session = newSession(this.driver, "WRITE");
    try {
      return await session.executeWrite(async (tx) => {
        try {
          await this.lockAndFence(tx, jobId, claimGeneration, workerId);
        } catch (err) {
          if (err instanceof FencingError) return false; // fence lost — stale or reclaimed worker
          throw err;
        }
        await this.testHooks?.afterFenceCheck?.();
        await tx.run(
          `MATCH (j:Job {id: $id})
           SET j.status = 'completed', j.completedAt = datetime(), j.lastError = null`,
          { id: jobId },
        );
        // promote provisional outputs of this generation — visible only now
        await tx.run(
          `MATCH (p:Provisional {jobId: $id, claimGeneration: $gen})
           WITH p CALL apoc.create.addLabels(p, p._targetLabels) YIELD node
           REMOVE node:Provisional REMOVE node._targetLabels`,
          { id: jobId, gen: claimGeneration },
        );
        await this.unlock(tx, jobId);
        return true;
      });
    } finally {
      await session.close();
    }
  }

  /** Fenced failure: requeue with exponential backoff, or dead-letter at maxAttempts. */
  async fail(
    jobId: string,
    claimGeneration: number,
    workerId: string,
    error: string,
    onDead?: (tx: import("neo4j-driver").ManagedTransaction) => Promise<void>,
  ): Promise<"requeued" | "dead" | "rejected"> {
    const session = newSession(this.driver, "WRITE");
    try {
      return await session.executeWrite(async (tx) => {
        let fence: { attempts: number; maxAttempts: number };
        try {
          fence = await this.lockAndFence(tx, jobId, claimGeneration, workerId);
        } catch (err) {
          if (err instanceof FencingError) return "rejected";
          throw err;
        }
        await this.testHooks?.afterFenceCheck?.();
        const { attempts, maxAttempts } = fence;
        if (attempts >= maxAttempts) {
          // Terminal failures are durable monitoring history, written under the
          // same fence and transaction that dead-letters the job.
          if (onDead) await onDead(tx);
          await tx.run(
            `MATCH (j:Job {id: $id}) SET j.status='dead', j.lastError=$err, j.workerId=null, j.leaseUntil=null`,
            { id: jobId, err: error.slice(0, 2000) },
          );
          await tx.run(
            `MATCH (p:Provisional {jobId: $id, claimGeneration: $gen}) DETACH DELETE p`,
            { id: jobId, gen: claimGeneration },
          );
          await this.unlock(tx, jobId);
          return "dead";
        }
        const backoffMinutes = Math.min(2 ** attempts, 60);
        await tx.run(
          `MATCH (j:Job {id: $id})
           SET j.status='pending', j.lastError=$err, j.workerId=null, j.leaseUntil=null,
               j.nextRunAt = datetime() + duration({minutes: $backoff})`,
          { id: jobId, err: error.slice(0, 2000), backoff: backoffMinutes },
        );
        await this.unlock(tx, jobId);
        return "requeued";
      });
    } finally {
      await session.close();
    }
  }

  /** Sweeper: requeue expired running jobs (lock+recheck each — a concurrent
   *  re-claim between our read and our write must not be clobbered);
   *  reap invisible provisional debris. Expired jobs whose claims already
   *  exceed maxAttempts dead-letter instead of requeueing: attempts only
   *  increment on claim, so without this a job that always outlives its lease
   *  (or always crashes its worker) would retry forever. The bound is
   *  `attempts > maxAttempts`, not `>=`: a lease-expired claim never received
   *  a failure verdict (fail() is what dead-letters at attempts >= max), so
   *  the in-flight final claim still gets its reclaim — fencing takeover
   *  depends on it. Worst case is maxAttempts + 1 claims, then dead. */
  async sweep(): Promise<{ requeued: number; provisionalsReaped: number }> {
    const read = newSession(this.driver, "READ");
    let expiredIds: string[] = [];
    try {
      const { records } = await read.run(
        `MATCH (j:Job) WHERE (j.status = 'running' AND j.leaseUntil < datetime())
           OR (j.status = 'pending' AND j.attempts > j.maxAttempts AND j.nextRunAt <= datetime())
         RETURN j.id AS id`,
      );
      expiredIds = records.map((r) => r.get("id") as string);
    } finally {
      await read.close();
    }
    let requeued = 0;
    await this.testHooks?.afterSweepScan?.(); // test barrier: scan done, about to contend on locks
    for (const id of expiredIds) {
      const s = newSession(this.driver, "WRITE");
      try {
        const did = await s.executeWrite(async (tx) => {
          // lock first, then re-check — the reclaimer of record keeps or requeues
          await tx.run(`MATCH (j:Job {id: $id}) SET j._lock = 'sweeper'`, { id });
          const recheck = await tx.run(
            `MATCH (j:Job {id: $id})
             RETURN j.status AS status, j.attempts AS attempts, j.maxAttempts AS maxAttempts,
                    (j.leaseUntil < datetime()) AS expired`,
            { id },
          );
          const row = recheck.records[0];
          const status = row?.get("status") as string | undefined;
          const attempts = (row?.get("attempts") as number | undefined) ?? 0;
          const maxAttempts = (row?.get("maxAttempts") as number | undefined) ?? 0;
          const expired = row?.get("expired") as boolean | undefined;
          const reclaimable = status === "running" && expired === true;
          const exhaustedPending = status === "pending" && attempts > maxAttempts;
          if (!reclaimable && !exhaustedPending) {
            await tx.run(`MATCH (j:Job {id: $id}) REMOVE j._lock`, { id });
            return false;
          }
          if (attempts > maxAttempts) {
            const lastError = reclaimable
              ? "lease expired after final attempt (dead-lettered by sweeper)"
              : "attempts exhausted (dead-lettered by sweeper)";
            await tx.run(
              `MATCH (j:Job {id: $id})
               SET j.status='dead', j.workerId=null, j.leaseUntil=null,
                   j.lastError=$lastError
               REMOVE j._lock`,
              { id, lastError },
            );
            return false; // dead-lettered, not requeued
          }
          await tx.run(
            `MATCH (j:Job {id: $id})
             SET j.status='pending', j.workerId=null, j.leaseUntil=null,
                 j.nextRunAt=datetime() - duration({seconds: 5}), j.lastError='lease expired (reclaimed by sweeper)'
             REMOVE j._lock`,
            { id },
          );
          return true;
        });
        if (did) requeued += 1;
      } finally {
        await s.close();
      }
    }
    const s2 = newSession(this.driver, "WRITE");
    let provisionalsReaped = 0;
    try {
      const reaped = await s2.executeWrite((tx) =>
        tx.run(
          `MATCH (p:Provisional)
           WHERE NOT EXISTS {
             MATCH (j:Job {status: 'running', id: p.jobId})
             WHERE j.claimGeneration = p.claimGeneration AND j.leaseUntil > datetime()
           }
           DETACH DELETE p
           RETURN count(p) AS n`,
        ),
      );
      provisionalsReaped = reaped.records[0]?.get("n") ?? 0;
    } finally {
      await s2.close();
    }
    return { requeued, provisionalsReaped };
  }

  /** Read-only job status; used to explain that an enqueued answer is not yet durable. */
  async jobById(id: string): Promise<Job | null> {
    const session = newSession(this.driver, "READ");
    try {
      const { records } = await session.run("MATCH (j:Job {id: $id}) RETURN j", { id });
      return records[0] ? toJob(records[0]) : null;
    } finally {
      await session.close();
    }
  }

  async deadJobs(): Promise<Job[]> {
    const session = newSession(this.driver, "READ");
    try {
      const { records } = await session.run(
        `MATCH (j:Job {status: 'dead'}) RETURN j ORDER BY j.createdAt DESC`,
      );
      return records.map(toJob);
    } finally {
      await session.close();
    }
  }

  /** Manual re-drive of a dead job (explicit human/operator action).
   *  Same recovery contract as enqueue-based dead-job revive: only dead jobs,
   *  resets attempts/error/lease/worker/nextRunAt, preserves monotonic
   *  claimGeneration so any previously claimed worker remains fenced. */
  async redrive(jobId: string): Promise<void> {
    const session = newSession(this.driver, "WRITE");
    try {
      await session.run(
        `MATCH (j:Job {id: $id, status: 'dead'})
         SET j.status='pending', j.attempts=0, j.workerId=null, j.leaseUntil=null,
             j.nextRunAt=datetime() - duration({seconds: 5}), j.lastError=null`,
        { id: jobId },
      );
    } finally {
      await session.close();
    }
  }
}
