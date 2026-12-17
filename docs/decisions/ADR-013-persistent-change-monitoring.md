# ADR-013: Persistent change monitoring with immutable outcomes

**Status:** Accepted

## Context

Slice 7/8 can compare a remembered fact against current research for a point query, but it cannot remember *what the user wants watched*, when it was last checked, which baseline each fact had, or why a revalidation could not be established. Re-running flows on demand is not monitoring: it loses cadence, lifecycle, history and per-fact freshness.

A naive scheduler would introduce the largest new risk in the system: a timer or job that appears durable but can drift out of sync with monitor state, lose work after restart, or expose a pending answer as if it had been verified. The design must preserve ADR-001/005/009/010/012: Neo4j authoritative, immutable evidence, honest verdicts, fenced durable outputs, and evaluation-first.

## Decision

### Ownership and durability

- **Monitor definition** owns cadence, timezone, subjects, attributes, dimensions, intent and source policy. It is an immutable revision snapshot.
- **Monitor state** owns `status`, `revision`, `lastExecutionAt`, `lastScheduledAt` and the canonical `nextDueAt`. In Neo4j these are stored as temporal values (`datetime(...)`), so due scans and schedule CAS comparisons use native temporal ordering/equality rather than string-vs-temporal mismatches.
- **Job ledger** owns execution state: `pending/running/completed/dead`, attempts, lease, worker and `claimGeneration`. `Job.nextRunAt` is a wake-up projection, not the source of monitor schedule truth.
- **Advancing `nextDueAt` and enqueueing the `monitor.run` job happen in one fenced transaction.** Child jobs are durable outputs and use `JobLedger.enqueueInTx(tx, ...)` (ADR-010 amendment). Schedule advancement is itself a locked compare-and-set on `(revision, expectedNextDueAt)`, so a revision that commits while a schedule job was prepared invalidates that wake-up.
- **Creating, revising or resuming an active monitor atomically enqueues its first `monitor.schedule` job** in the same store transaction that persists the lifecycle change. A monitor created after startup never waits for a restart or a timer to become observable by the scheduler.
- Lifecycle transitions persist the **complete returned monitor state** (status, revision, recalculated `nextDueAt`, facts), not just the status, so the stored state cannot disagree with the state returned to the caller. Under the Monitor-node lock, transitions compare both expected status and expected revision; revisions verify the monitor's current revision is still the revision being superseded. Concurrent stale transitions/revisions lose the compare-and-set race.
- Idempotency keys for schedule and run jobs include **monitor id, revision and execution window** — never a single global scheduler key.

### Scheduling semantics

- There is no indefinitely self-chaining global scheduler and no in-memory timer as durable state.
- A **durable due scan** (`enqueueDue`, bounded by a configurable limit) enqueues per-monitor `monitor.schedule` jobs at startup and on a recurring recovery interval; each schedule job advances one monitor and enqueues its next schedule job for the new `nextDueAt`. The timer is liveness only — the ledger is the source of truth.
- Overdue monitors produce **one recent window only**. Missed cadences and `backfillSkipped` are recorded explicitly; continuity is never implied.
- `intervalMs` schedules only: no cron parser dependency. Timezone is explicit and IANA-validated.

### Baselines and outcomes

- A monitor does not have one global baseline. Every **subject × attribute × dimensions** fact has its own baseline refs, initialization status, current refs, comparison outcome and freshness status.
- Initial states: `not_initialized`, `baseline_established`, `initialized`.
- The first accepted observation establishes a baseline; it is never reported as `changed` or `verified_unchanged`.
- Revalidation reuses `ResearchService.prepare`/commit and the ADR-009 verdict ladder. No second comparison engine exists.
- A queued run is valid only for an active monitor at the expected revision. Status/revision are rechecked immediately before research, before each fact's provider work, and again inside the fenced commit (`isRunnableInTx`). In Neo4j the recheck takes a Monitor-node write lock with the active/revision condition; revisions and transitions take the same lock before changing state, so a pause/cancel/revision that wins the race prevents stale research outputs and MonitorRun writes.
- A `MonitorRun` immutable outcome records monitor id/revision, window, baseline/current evidence, comparison, classification, confidence tier, conflicts, coverage/truncation, overdue accounting, timestamps and failure info. Coverage distinguishes attempted checks (research.prepare was actually called), precheck failures (processing stopped at entity/baseline resolution), successful research checks, evidence-established checks and unattempted checks (budget exhausted); a failed extraction/provider attempt is attempted, never silently unattempted.
- Confidence is discrete: `established | uncertain | unknown`. No manufactured probability.
- Distinct non-change outcomes are preserved: `not_initialized`, `baseline_established`, `verified_unchanged`, `no_change_found`, `formatting_or_source_change`, `run_failed`. Source changes without fact changes and dimension/normalization mismatches are never collapsed into "unchanged."

### Revisions

Definition changes are append-only revisions with a declared kind:

- `schedule_policy` — cadence/policy/intent change; baselines inherited.
- `scope` — subjects/attributes/dimensions change; retained facts inherit only if baseline lineage and policy are unchanged; new/changed facts reinitialize.
- `baseline_lineage` — explicit baseline refs change; only affected facts reinitialize.

A revision never erases prior definitions or run history.

### Failures

- Retryable failures remain job-ledger state (`pending → running → pending/dead`), produce no Observation and no successful MonitorRun.
- Terminal failures are written as `classification: "run_failed"` via `JobHandler.onTerminalFailure`, inside the same fenced transaction that dead-letters the job (ADR-010 amendment). They are inspectable through monitoring history.
- A failure never creates evidence and never implies revalidation succeeded.

### Freshness and reasoning

- Freshness is scoped: `GET /freshness` answers "which claim, for which subject/attribute, under which source policy, based on what evidence?" It does not claim the whole memory is fresh.
- `/chat` injects only question-relevant monitor outcomes into synthesis via a narrow `FlowContext.monitor` seam. Unrelated monitors are never injected.
- External changes never rewrite historical `:Statement`, `:Observation`, `:Answer` or decision records.

### Evaluation

Slice 9 golden cases cover baseline establishment, first-run semantics, verified unchanged, confirmed change, stale/insufficient evidence, source conflict, dimension mismatch, duplicate execution, retry, fencing, pause/resume/cancel, restart recovery, preserved historical truth, multiple subjects/attributes, partial coverage and no false verified-unchanged. Metrics: false change, false verified-unchanged (safety), evidence completeness, monitor idempotency, schedule lateness, revalidation success, coverage truncation and scripted research cost. Fake-provider cases prove plumbing, not semantic research quality.

## Rejected alternatives

- **Global self-chaining scheduler job** — unclear ownership and recovery; rejected in favour of per-monitor jobs + durable due scan.
- **One baseline per monitor** — one well-sourced subject would falsely initialize an entire shortlist; rejected.
- **Mutable definitions** — destroys prior meaning and history; rejected in favour of typed immutable revisions.
- **Numeric confidence scores** — manufactured precision; rejected in favour of discrete certainty tiers.
- **In-memory cron/timers as durable state** — lose work on restart; rejected.
- **Second comparison/verdict engine** — divergence from ADR-009; rejected.
- **Notification integrations or UI** — out of Slice 9 scope; durable outcomes are exposed through existing APIs/retrieval flows.

## Consequences

- New contracts: `MonitorDefinition`, `MonitorState`, `MonitorEvent`, `MonitorRun`, `MonitorFreshness`, `MonitorEvidenceInput`.
- New port: `MonitorStore<TX>` with `withTransaction(work)` for lifecycle writes (create/revise/transition); job-driven writes still use the worker's fenced transaction. Migration `0009_monitoring` adds constraints/indexes on `:Monitor`, `:MonitorRevision`, `:MonitorEvent`, `:MonitorRun`.
- New job kinds: `monitor.schedule`, `monitor.run`; same `JobWorker`, same `JobLedger`, same research subsystem.
- `JobLedger.enqueueInTx` and optional terminal-failure hooks are additive amendments to ADR-010.
- New endpoints: monitor lifecycle/history/changes and scoped `/freshness`.
- Slice 9 is offline-verified with scripted research outcomes; `test/integration/monitoring.test.ts` specifies the real-Neo4j pause/commit race (prepared run, competing pause transaction, fenced commit) but is written and type-checked only — it has not been run. Real providers remain pending explicit approval.
