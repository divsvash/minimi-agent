# Ops Runbook (Slice 11)

This runbook documents local/container operation, verification, backup/restore, and hardening controls. It does not claim public deployment was executed.

## Prerequisites
- Node >= 20
- Docker (for Neo4j / container runs)
- Neo4j 5.26.0-community (pinned in `docker-compose.yml`)

## Local dev
`NEO4J_PASSWORD` must be set (environment or `.env` copied from `.env.example`) — `docker-compose.yml` has no default credential and fails fast without it; the app process likewise needs it in its own environment. The `.env.example` value is a local-development placeholder only, never a deployed credential.
```bash
npm install
cp .env.example .env   # PowerShell: Copy-Item .env.example .env
npm run db:up
npm run dev
```
Probes: `GET /live` = liveness (process up, always 200 `{ok:true}`). `GET /health` and `GET /ready` = readiness: 200 `{ok:true, deadLetters, banner}` only when the Neo4j-backed deadJobs query succeeds; on database failure they return 503 `{ok:false, deadLetters:null, banner:"database_unavailable"}` (unknown ≠ 0). Use `/live` for restart probes and `/health` or `/ready` for traffic readiness. Migrations run on startup (`npm run db:migrate` is also idempotent).

## Verification commands
```bash
npx tsc --noEmit
npm run build
npm run test:unit
npm run eval
npx tsx src/eval/run.ts --report docs/eval-results.md --holdout-dir eval/holdout --holdout-lock eval/holdout.lock.json --check-thresholds
```
Integration tests are destructive to the target Neo4j DB (except `:SchemaVersion`) and must run only against a disposable DB:
```bash
npm run test:integration
```

## Invariant check (read-only)
```bash
npm run memory:check
# or: npx tsx src/memory/memoryCheckCli.ts
```
Checks (Slice 11 / architecture): every Statement has >=1 Evidence; no `validTo < validFrom`; no orphan `MERGED_INTO` targets; episode-span evidence references existing Episode; no self-merge; SUPERSEDES targets exist. Exits non-zero on issues.

## Rebuild derived indexes / embeddings
```bash
npm run rebuild:indexes
# or: npx tsx src/memory/rebuildIndexesCli.ts
```
Requires embedding config (`EMBEDDING_PROVIDER`, model/dimensions). Bounded/idempotent: scans active statements by cursor, enqueues missing/incompatible embedding work only, preserves compatible-available embeddings. Re-run is safe (canonical work keys).

## Replay / reconciliation
```bash
npm run memory:replay
```
Replays outbox/pending work through the durable fenced ledger. Idempotent by job idempotency keys.

## Kill switch / cost budget (LLM)
- `LLM_KILL_SWITCH=1` (or `true`): halts LLM spend before provider call (`BudgetExceededError`, no provider call).
- `LLM_BUDGET_USD=<number>`: rejects calls that would exceed recorded budget.
- Default: no kill switch, no budget limit.
Implementation: `src/core/costGuard.ts` (`CostGuard` + `guardedLLMProvider`). Wire `guardedLLMProvider(...)` around any real LLM provider.

## Backup / restore (Neo4j)
Use a disposable/test target for restore drills. Do not restore over an unknown production DB.

### Backup (Docker volume)
1. Stop app writes (stop API/workers), then stop Neo4j **cleanly** (`docker compose stop neo4j` or `neo4j stop` in-container). The dump below is an offline procedure: dumping against a running DB hung >14 min in rehearsal, and a SIGKILLed (unclean) shutdown makes the dump fail until the DB is restarted once for store recovery and stopped cleanly.
2. Create a Neo4j dump (community-compatible via `neo4j-admin` in container):
```bash
docker compose stop neo4j
docker run --rm -v minimi-agent_neo4j-data:/data -v ${PWD}/backups:/backups neo4j:5.26.0-community neo4j-admin database dump neo4j --to-path=/backups
docker compose start neo4j
```
(Adjust volume name to your compose project name.)

### Restore
```bash
docker compose stop neo4j
docker run --rm -v minimi-agent_neo4j-data:/data -v ${PWD}/backups:/backups neo4j:5.26.0-community neo4j-admin database load neo4j --from-path=/backups --overwrite-destination=true
docker compose start neo4j
```
After restore: run `npm run db:migrate` (idempotent) and `npm run memory:check`.

## Deployment rehearsal (2026-12-31, clean instance)

Rehearsed against a **fresh Neo4j volume** (never the dev volume): pinned
`neo4j:5.26.0-community` + APOC via `docker run` with an env file, app image built from
`Dockerfile` (Node 24, non-root `node` user) on a dedicated network, `API_TOKEN` +
`ADMIN_API_TOKEN` set, real local providers configured (Ollama embeddings + LLM via
`host.docker.internal`). Results:

- **Migrations on clean DB:** applied at startup; 24 uniqueness constraints present
  (`SHOW CONSTRAINTS`), incl. `episode_session_seq`, `job_idempotency`, `statement_id`;
  full-text (`episode_text`) and range indexes created (vector index ensured at startup when
  embeddings configured).
- **Auth matrix:** no token → 401 on data routes; wrong token → 401; API token → 200;
  API token on admin endpoints → 401; admin token → 200. Probes `/live`, `/health`, `/ready`,
  `/` open without credentials.
- **Cold start:** ~10–19s from container start to first `/ready` 200 (measured in-container;
  host-side probes add Docker Desktop port-proxy latency and are not reliable timers here).
- **Warm latency (in-container, 20 requests each, while a real-LLM extraction job was
  cycling):** `/health` median 52ms (p95 289ms), `/search` median 75ms (p95 258ms),
  `/recall` median 932ms (p95 ~30s — degraded under concurrent provider load; treat as a
  contention observation, not a clean benchmark).
- **Functional smoke:** `POST /episodes` → 201 + job; episode immediately searchable
  (`/search`) and recallable (`/recall`). Extraction with `qwen2.5-coder:3b` did not
  complete validation (see `docs/real-provider-results.md`).
- **DB-outage recovery:** stopping Neo4j → `/live` 200, `/health`+`/ready` 503. This exposed
  a bug — the worker `runLoop` had no error handling around `runOnce`, so sustained DB
  failure crashed the process via unhandled rejection. Fixed: loop catches, counts
  `job.loop_error`, waits, retries; `index.ts` also logs loop termination defensively.
  After the fix the same process survived a 75s outage and recovered to ready after DB
  restart with no app restart. Note the 60s driver-pool acquisition timeouts during the
  outage (sweeper/scan logs): the process surviving is not the same as the API staying
  responsive — pool acquisition can block ~60s per attempt while the DB is unreachable.
- **Lease vs provider latency:** with ~60–140s LLM calls and the default 120s lease, jobs
  were reclaimed mid-call and retried (attempts counter observed at 11). Set
  `JOB_LEASE_SECONDS` above worst-case provider latency for slow providers.
- **Backup/restore:** an *online* `neo4j-admin database dump` against the running DB hung
  (>14 min, tiny DB) in this environment — use the offline procedure: clean shutdown first
  (`docker exec <neo4j> neo4j stop`, not `docker stop`, which SIGKILLs at the grace timeout
  and forces store recovery), then `neo4j-admin database dump neo4j --to-path=/backups`
  (~5s, 84 files). Restore is `neo4j-admin database load neo4j --from-path=<dir containing
  the dump> --overwrite-destination=true` into a stopped fresh volume. Verified: restored
  instance served the pre-backup episode/job counts exactly, and a fresh app container
  booted healthy against it.
- **Still not demonstrated:** any public/Aura deployment, hosted-provider behaviour, TLS/
  ingress, or production-grade latency. This rehearsal is disposable-local evidence only.
- **Sustained workload (2026-01-02, `docs/load-validation-results.md`):** 270 episodes
  ingested concurrently with zero loss (idempotent messageIds) across app replacement,
  a DB stop/start cycle, and repeated host restarts; offline backup/restore after the
  workload reproduced counts exactly. Extraction is the throughput bottleneck
  (~1 LLM-backed job/minute locally — backlog grows; size workers/lease accordingly,
  `JOB_LEASE_SECONDS` above worst-case provider latency).

## Container / Aura notes
- Local container stack: `docker-compose.yml` (Neo4j only, pinned).
- App container (minimal): see `Dockerfile`. Provide env vars (`NEO4J_URI`, `NEO4J_USER`, `NEO4J_PASSWORD`, etc.). Do not bake secrets.
- Aura: use `neo4j+s://` URI and Aura credentials; ensure APOC/full-text/vector capabilities match requirements; run migrations; run `memory:check`; do not point integration tests at Aura.
- Cold public deploy is an environment/credentials-dependent operation and was **not executed** in this workspace.

## API authentication
- General (single-tenant) auth: set `API_TOKEN`; then every endpoint except `GET /live`, `GET /health`, `GET /ready` and the data-free `GET /jobs/dead/ui` shell requires `Authorization: Bearer <API_TOKEN>` or `x-api-token: <API_TOKEN>` (401 otherwise). `/live`, `/health` and `/ready` stay open for probes; `/health`/`/ready` expose only `ok`/`deadLetters`/`banner`.
- Admin auth: destructive endpoints additionally require `ADMIN_API_TOKEN` (`Authorization: Bearer …` or `x-admin-token: …`); unset → 503. The admin token also authenticates general routes; `API_TOKEN` alone never authorizes admin actions.
- With `API_TOKEN` unset the API is **unauthenticated — trusted local network/localhost only** (startup prints a warning). Never expose an instance that way beyond a private network. TLS termination/reverse-proxy hardening is deployment infrastructure, not provided by the app.

## Dead letters
- `GET /jobs/dead` lists dead jobs (includes banner/count).
- `GET /jobs/dead/ui` minimal HTML dead-letter banner/UI (manual redrive).
- `POST /jobs/:id/redrive` redrives a dead job (idempotent/guarded by ledger semantics).
- `GET /jobs/:id` shows status and answer readability.

## Tombstone deletion (GDPR-style, minimal)
- `POST /episodes/:id/tombstone` body `{ "reason": "..." }` (admin action).
- Semantics: episode node retained as provenance envelope; raw text/quote text redacted; episode marked tombstoned; statements evidenced ONLY by that episode receive append-only `retracted` lifecycle events (no statement content rewrite); derived embeddings nulled. Idempotent.
- Not a hard-delete of the full graph history. Provenance IDs/timestamps preserved.
