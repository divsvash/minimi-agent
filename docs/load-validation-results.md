# Sustained-workload validation results

> Measured 2026-01-02 on this workstation (Docker Desktop, shared VM also running other
> stacks; Ollama local models `qwen2.5-coder:3b` + `nomic-embed-text`). Disposable stack:
> fresh Neo4j 5.26 volume + app image on a dedicated network, `JOB_LEASE_SECONDS=300`
> (raised from the rehearsal finding that 60–140s LLM calls outlive a 120s lease).
> Workload driver: `eval/loadWorkload.py` (concurrent HTTP ingest + readers, idempotent
> `messageId`s). These numbers describe behaviour **in this environment under repeated
> host restarts** — they are evidence of failure modes and recovery, not clean capacity
> benchmarks. Do not quote the latencies as expected production performance.

## What ran

- **Phase 1 — sustained ingest:** 240 templated episodes, 8 ingest threads + 2 reader
  threads (`/search`, `/health`). Interrupted twice by host restarts; completed via
  idempotent re-delivery (final count exactly 240 episodes). Client-side timeouts
  occurred during restart/degradation windows (44/240 requests in the merged run
  exceeded the 120s client timeout) **without episode loss** — every episode landed
  exactly once (idempotent messageId + count verification by Bolt query).
- **Phase 2 — app restart under backlog:** app container replaced (the original had
  gone zombie under Docker Desktop host restarts — `docker restart` refused it);
  new process ready in ~19s (in-container poll), backlog resumed via lease reclaim.
  +20 episodes ingested post-restart.
- **Phase 3 — DB outage under backlog:** clean `neo4j stop` → `/live` 200,
  `/ready` 503, app process stayed up; DB restart → same app process recovered to
  ready and accepted +10 further episodes (270 total).
- **Phase 4 — backup/restore after workload:** clean shutdown → offline dump
  (272KB, 90 files) → restore into a fresh volume → counts identical (270 episodes,
  statements consistent with dump time) → fresh app container boots healthy against
  the restored DB and search returns restored episodes.

## Numbers worth keeping (with caveats)

| Observation | Value | Caveat |
|---|---|---|
| Episodes ingested, zero loss | 270 | idempotent re-delivery verified by count |
| Ingest latency (host→container) | p50 ~74–138s in degraded windows | dominated by host restarts + proxy + DB saturation; not a clean-network figure |
| In-container `/health` median (earlier rehearsal) | 52ms | quiet system |
| Extraction throughput bound | ~1 job / 60–140s (LLM-bound) | 269 extraction jobs still pending after ~1h of workload; backlog grows whenever ingest rate exceeds LLM call rate |
| Statements extracted from workload | 7 by backup time | coder-3B model + strict validator (see real-provider results) |
| Memory (Docker stats) | app ~48–55MiB, Neo4j ~0.78–1.15GiB | of a 3.49GiB shared VM |
| Cold start to ready (in-container) | ~10–19s | migrations idempotent re-check + vector index ensure |

## Findings

1. **Extraction is the throughput bottleneck by orders of magnitude.** Ingestion is
   cheap and idempotent; a sequential LLM-backed worker at ~1 job/minute cannot keep
   up with even modest ingest rates. Capacity planning must size worker count / model
   latency / lease jointly; `JOB_LEASE_SECONDS` must exceed worst-case provider
   latency or jobs churn through reclaim cycles (bounded now by the sweeper
   dead-letter at claims > maxAttempts, but still wasteful).
2. **Recovery paths work under load:** app-process restart (lease reclaim resumes
   backlog), DB stop/start (readiness flaps, same process recovers), and offline
   backup/restore (counts identical). None required data repair.
3. **Client timeouts ≠ data loss here**, because ingest is idempotent by messageId —
   but the 44 timed-out requests in phase 1 show the API can become effectively
   unavailable (60s+ pool acquisition, §runbook) while remaining "alive". Probe
   `/ready`, not `/live`, for user-visible readiness.
4. **Token consumption in the deployed path is not instrumented** (adapter usage is
   not persisted server-side); controlled-run token/latency figures live in
   `docs/real-provider-results.md`. Hosted-provider behaviour remains untested
   (no API keys in this environment; adapter wire/error handling is covered by
   loopback stub tests in `src/interfaces/llm.test.ts`).
5. **Operational gotchas confirmed:** `neo4j-admin database dump` refuses to overwrite
   an existing archive (use a fresh directory); online dump against a running DB hung
   in this environment — always dump offline after a clean shutdown; `docker stop`
   may SIGKILL Neo4j at grace timeout under load (prefer in-container `neo4j stop`);
   `docker restart` can refuse zombie containers after Docker Desktop host restarts
   (recreate instead).
